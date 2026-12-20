import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import express from "express";

import { sanitizeError } from "../../privacy.js";
import { createDiscordClient, createSlackClient } from "./clients.js";
import { SlidingWindowRateLimiter } from "./commands.js";
import {
  buildDiscordInstallUrl,
  completeDiscordInstall,
  handleDiscordInteraction,
  uninstallDiscordWorkspace,
} from "./discord.js";
import {
  buildSlackInstallUrl,
  completeSlackInstall,
  handleSlackSlashCommand,
  uninstallSlackWorkspace,
} from "./slack.js";
import type { ChatStore } from "./store.js";
import type {
  ChatAlertType,
  ChatChannelRoute,
  ChatPlatformClient,
  ChatWorkspace,
  StreamLookup,
} from "./types.js";

const ALERT_TYPES: ReadonlySet<string> = new Set([
  "stream_created",
  "withdrawal",
  "cancelled",
  "paused",
  "low_runway",
]);

const ADDRESS_PATTERN = /^[GCM][A-Z2-7]{55}$/;
const STATE_TTL_MS = 10 * 60 * 1000;

export interface ChatPlatformApiConfig {
  /** Injectable client; when absent one is built from the client credentials. */
  client?: ChatPlatformClient;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
}

export interface SlackChatApiConfig extends ChatPlatformApiConfig {
  signingSecret?: string;
}

export interface DiscordChatApiConfig extends ChatPlatformApiConfig {
  publicKeyHex?: string;
}

export interface ChatApiConfig {
  store: ChatStore;
  lookup: StreamLookup;
  /** HMAC key used to sign and verify OAuth install state. */
  stateSecret: string;
  /** Public base URL used to build default OAuth redirect URIs. */
  appBaseUrl?: string;
  /** Optional post-install redirect; otherwise the callback returns JSON. */
  installSuccessRedirect?: string;
  slack?: SlackChatApiConfig;
  discord?: DiscordChatApiConfig;
  rateLimiter?: SlidingWindowRateLimiter;
  now?: () => number;
}

interface InstallState {
  platform: "slack" | "discord";
  linkedAddresses: string[];
  network: "testnet" | "public";
  redirectUri: string;
  guildId?: string;
  nonce: string;
  iat: number;
  exp: number;
}

/** Signs OAuth state so the callback can reject forged or expired installs. */
export function signOAuthState(
  secret: string,
  payload: Omit<InstallState, "iat" | "exp"> & { iat?: number; exp?: number },
  nowMs: number = Date.now(),
): string {
  const body = Buffer.from(
    JSON.stringify({
      ...payload,
      iat: payload.iat ?? nowMs,
      exp: payload.exp ?? nowMs + STATE_TTL_MS,
    }),
    "utf8",
  ).toString("base64url");
  const signature = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

export function verifyOAuthState(
  secret: string,
  state: string,
  nowMs: number = Date.now(),
): InstallState | null {
  if (!secret) return null;
  const parts = state.split(".");
  if (parts.length !== 2) return null;
  const [body, signature] = parts;
  if (!body || !signature) return null;
  const expected = Buffer.from(
    createHmac("sha256", secret).update(body).digest("base64url"),
    "utf8",
  );
  const actual = Buffer.from(signature, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<InstallState>;
    if (
      (parsed.platform !== "slack" && parsed.platform !== "discord") ||
      !Array.isArray(parsed.linkedAddresses) ||
      !parsed.linkedAddresses.every((address) => typeof address === "string") ||
      (parsed.network !== "testnet" && parsed.network !== "public") ||
      typeof parsed.redirectUri !== "string" ||
      typeof parsed.exp !== "number"
    ) {
      return null;
    }
    if (parsed.exp < nowMs) return null;
    return parsed as InstallState;
  } catch {
    return null;
  }
}

function publicWorkspaceView(workspace: ChatWorkspace): Record<string, unknown> {
  return {
    id: workspace.id,
    platform: workspace.platform,
    external_id: workspace.externalId,
    name: workspace.name,
    show_amounts: workspace.showAmounts,
    linked_addresses: workspace.linkedAddresses,
    network: workspace.network,
    status: workspace.status,
    has_access_token: Boolean(workspace.accessToken),
    installed_at: workspace.installedAt,
    updated_at: workspace.updatedAt,
  };
}

interface RawBodyRequest extends express.Request {
  rawBody?: string;
}

function rawRequestBody(req: express.Request): string {
  if (typeof req.body === "string") return req.body;
  return (req as RawBodyRequest).rawBody ?? "";
}

function parsedAddresses(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  const values = Array.isArray(raw)
    ? raw.map(String)
    : typeof raw === "string"
      ? raw.split(",")
      : null;
  if (values === null) return null;
  const addresses = values.map((value) => value.trim()).filter(Boolean);
  if (!addresses.every((address) => ADDRESS_PATTERN.test(address))) return null;
  return [...new Set(addresses)];
}

function parsedStringList(raw: unknown): string[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every((value) => typeof value === "string" && value.trim() !== "")) {
    return null;
  }
  return raw.map((value) => value.trim());
}

function parseNetwork(raw: unknown): "testnet" | "public" | null {
  if (raw === undefined || raw === "") return "testnet";
  if (raw === "testnet" || raw === "public") return raw;
  return null;
}

/**
 * Registers the real HTTP surface for the Slack and Discord payroll alert
 * apps: OAuth install/callback, uninstall, signed interactions, and channel
 * route management. Workspace access tokens never leave this module.
 */
export function registerChatRoutes(app: express.Express, config: ChatApiConfig): void {
  const now = config.now ?? Date.now;
  const rateLimiter =
    config.rateLimiter ?? new SlidingWindowRateLimiter(10, 60_000, now);
  const slackClient: ChatPlatformClient =
    config.slack?.client ??
    createSlackClient({
      clientId: config.slack?.clientId,
      clientSecret: config.slack?.clientSecret,
    });
  const discordClient: ChatPlatformClient =
    config.discord?.client ??
    createDiscordClient({
      clientId: config.discord?.clientId,
      clientSecret: config.discord?.clientSecret,
    });

  const baseUrl = (config.appBaseUrl ?? "http://localhost:8787").replace(/\/+$/, "");

  const slackRedirect = (): string =>
    config.slack?.redirectUri ?? `${baseUrl}/api/integrations/slack/oauth/callback`;
  const discordRedirect = (): string =>
    config.discord?.redirectUri ?? `${baseUrl}/api/integrations/discord/oauth/callback`;

  // ── OAuth install: start ──────────────────────────────────────────────────
  app.get("/api/integrations/slack/install", (req, res) => {
    if (!config.stateSecret || !config.slack?.clientId) {
      return res.status(503).json({
        error: "slack chat integration is not configured: set SLACK_CLIENT_ID and CHAT_OAUTH_STATE_SECRET",
        code: "chat_not_configured",
      });
    }
    const linkedAddresses = parsedAddresses(req.query.linked_addresses);
    if (linkedAddresses === null) {
      return res.status(400).json({ error: "linked_addresses must be comma-separated Stellar addresses", code: "invalid_request" });
    }
    const network = parseNetwork(req.query.network);
    if (network === null) {
      return res.status(400).json({ error: "network must be testnet or public", code: "invalid_request" });
    }
    const state = signOAuthState(
      config.stateSecret,
      {
        platform: "slack",
        linkedAddresses,
        network,
        redirectUri: slackRedirect(),
        nonce: randomBytes(12).toString("hex"),
      },
      now(),
    );
    return res.redirect(
      302,
      buildSlackInstallUrl({
        clientId: config.slack.clientId,
        redirectUri: slackRedirect(),
        state,
      }),
    );
  });

  app.get("/api/integrations/slack/oauth/callback", async (req, res) => {
    if (!config.stateSecret || !config.slack?.clientId || !config.slack.clientSecret) {
      return res.status(503).json({
        error: "slack chat integration is not configured: set SLACK_CLIENT_ID, SLACK_CLIENT_SECRET and CHAT_OAUTH_STATE_SECRET",
        code: "chat_not_configured",
      });
    }
    if (typeof req.query.error === "string") {
      return res.status(400).json({ error: "install_denied", code: "install_denied" });
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const stateRaw = typeof req.query.state === "string" ? req.query.state : "";
    const state = verifyOAuthState(config.stateSecret, stateRaw, now());
    if (!code || !state || state.platform !== "slack") {
      return res.status(400).json({ error: "invalid or expired OAuth state", code: "invalid_state" });
    }
    try {
      const workspace = await completeSlackInstall(
        {
          code,
          redirectUri: state.redirectUri,
          linkedAddresses: state.linkedAddresses,
          network: state.network,
        },
        { client: slackClient, store: config.store, now },
      );
      if (config.installSuccessRedirect) {
        return res.redirect(302, config.installSuccessRedirect);
      }
      return res.json({ ok: true, workspace: publicWorkspaceView(workspace) });
    } catch (error) {
      return res.status(502).json({
        error: "Slack install failed",
        code: "install_failed",
        detail: sanitizeError(error),
      });
    }
  });

  app.post("/api/integrations/slack/uninstall", async (req, res) => {
    const teamId = typeof req.body?.team_id === "string" ? req.body.team_id : "";
    if (!teamId) {
      return res.status(400).json({ error: "team_id is required", code: "invalid_request" });
    }
    const removed = await uninstallSlackWorkspace(
      { teamId },
      { client: slackClient, store: config.store, now },
    );
    return removed
      ? res.json({ ok: true, revoked: true })
      : res.status(404).json({ error: "workspace not found", code: "not_found" });
  });

  // ── Discord OAuth install ─────────────────────────────────────────────────
  app.get("/api/integrations/discord/install", (req, res) => {
    if (!config.stateSecret || !config.discord?.clientId) {
      return res.status(503).json({
        error: "discord chat integration is not configured: set DISCORD_CLIENT_ID and CHAT_OAUTH_STATE_SECRET",
        code: "chat_not_configured",
      });
    }
    const linkedAddresses = parsedAddresses(req.query.linked_addresses);
    if (linkedAddresses === null) {
      return res.status(400).json({ error: "linked_addresses must be comma-separated Stellar addresses", code: "invalid_request" });
    }
    const network = parseNetwork(req.query.network);
    if (network === null) {
      return res.status(400).json({ error: "network must be testnet or public", code: "invalid_request" });
    }
    const guildId = typeof req.query.guild_id === "string" ? req.query.guild_id : undefined;
    const state = signOAuthState(
      config.stateSecret,
      {
        platform: "discord",
        linkedAddresses,
        network,
        redirectUri: discordRedirect(),
        ...(guildId ? { guildId } : {}),
        nonce: randomBytes(12).toString("hex"),
      },
      now(),
    );
    return res.redirect(
      302,
      buildDiscordInstallUrl({
        clientId: config.discord.clientId,
        redirectUri: discordRedirect(),
        state,
        ...(guildId ? { guildId } : {}),
      }),
    );
  });

  app.get("/api/integrations/discord/oauth/callback", async (req, res) => {
    if (!config.stateSecret || !config.discord?.clientId || !config.discord.clientSecret) {
      return res.status(503).json({
        error: "discord chat integration is not configured: set DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET and CHAT_OAUTH_STATE_SECRET",
        code: "chat_not_configured",
      });
    }
    if (typeof req.query.error === "string") {
      return res.status(400).json({ error: "install_denied", code: "install_denied" });
    }
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const stateRaw = typeof req.query.state === "string" ? req.query.state : "";
    const state = verifyOAuthState(config.stateSecret, stateRaw, now());
    if (!code || !state || state.platform !== "discord") {
      return res.status(400).json({ error: "invalid or expired OAuth state", code: "invalid_state" });
    }
    try {
      const workspace = await completeDiscordInstall(
        {
          code,
          redirectUri: state.redirectUri,
          linkedAddresses: state.linkedAddresses,
          network: state.network,
        },
        { client: discordClient, store: config.store, now },
      );
      if (config.installSuccessRedirect) {
        return res.redirect(302, config.installSuccessRedirect);
      }
      return res.json({ ok: true, workspace: publicWorkspaceView(workspace) });
    } catch (error) {
      return res.status(502).json({
        error: "Discord install failed",
        code: "install_failed",
        detail: sanitizeError(error),
      });
    }
  });

  app.post("/api/integrations/discord/uninstall", async (req, res) => {
    const guildId = typeof req.body?.guild_id === "string" ? req.body.guild_id : "";
    if (!guildId) {
      return res.status(400).json({ error: "guild_id is required", code: "invalid_request" });
    }
    const removed = await uninstallDiscordWorkspace(
      { guildId },
      { client: discordClient, store: config.store, now },
    );
    return removed
      ? res.json({ ok: true, revoked: true })
      : res.status(404).json({ error: "workspace not found", code: "not_found" });
  });

  // ── Signed platform interactions ──────────────────────────────────────────
  app.post(
    "/api/integrations/slack/interactions",
    express.text({ type: "application/x-www-form-urlencoded" }),
    async (req, res) => {
      if (!config.slack?.signingSecret) {
        return res.status(503).json({ error: "slack signing secret is not configured", code: "chat_not_configured" });
      }
      const result = await handleSlackSlashCommand(
        { headers: req.headers, rawBody: rawRequestBody(req) },
        {
          signingSecret: config.slack.signingSecret,
          store: config.store,
          lookup: config.lookup,
          rateLimiter,
          nowSeconds: () => Math.floor(now() / 1000),
        },
      );
      return res.status(result.status).json(result.body);
    },
  );

  app.post("/api/integrations/discord/interactions", async (req, res) => {
    if (!config.discord?.publicKeyHex) {
      return res.status(503).json({ error: "discord public key is not configured", code: "chat_not_configured" });
    }
    const result = await handleDiscordInteraction(
      { headers: req.headers, rawBody: rawRequestBody(req) },
      {
        publicKeyHex: config.discord.publicKeyHex,
        store: config.store,
        lookup: config.lookup,
        rateLimiter,
        nowMs: now,
      },
    );
    return res.status(result.status).json(result.body);
  });

  // ── Channel routing, workspace and delivery management ────────────────────
  app.get("/api/integrations/chat/workspaces", (_req, res) => {
    return res.json({ workspaces: config.store.listWorkspaces().map(publicWorkspaceView) });
  });

  app.patch("/api/integrations/chat/workspaces/:id", (req, res) => {
    const id = String(req.params.id ?? "");
    const existing = config.store.getWorkspace(id);
    if (!existing) {
      return res.status(404).json({ error: "workspace not found", code: "not_found" });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    let linkedAddresses = existing.linkedAddresses;
    if (body.linked_addresses !== undefined) {
      const parsed = parsedAddresses(body.linked_addresses);
      if (parsed === null) {
        return res.status(400).json({ error: "linked_addresses must be an array of Stellar addresses", code: "invalid_request" });
      }
      linkedAddresses = parsed;
    }
    const network = body.network === undefined ? existing.network : parseNetwork(body.network);
    if (network === null) {
      return res.status(400).json({ error: "network must be testnet or public", code: "invalid_request" });
    }
    const showAmounts =
      typeof body.show_amounts === "boolean" ? body.show_amounts : existing.showAmounts;
    const updated: ChatWorkspace = {
      ...existing,
      accessToken: undefined,
      linkedAddresses,
      network,
      showAmounts,
      updatedAt: new Date(now()).toISOString(),
    };
    config.store.upsertWorkspace(updated);
    return res.json({ workspace: publicWorkspaceView(config.store.getWorkspace(id) ?? updated) });
  });

  app.get("/api/integrations/chat/routes", (req, res) => {
    const workspaceId =
      typeof req.query.workspace_id === "string" && req.query.workspace_id !== ""
        ? req.query.workspace_id
        : undefined;
    return res.json({ routes: config.store.listRoutes(workspaceId) });
  });

  app.post("/api/integrations/chat/routes", (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const workspaceId = typeof body.workspace_id === "string" ? body.workspace_id : "";
    const channelId = typeof body.channel_id === "string" ? body.channel_id.trim() : "";
    if (!workspaceId || !channelId) {
      return res.status(400).json({ error: "workspace_id and channel_id are required", code: "invalid_request" });
    }
    const workspace = config.store.getWorkspace(workspaceId);
    if (!workspace) {
      return res.status(404).json({ error: "workspace not found", code: "not_found" });
    }
    if (workspace.status !== "active") {
      return res.status(409).json({ error: "workspace is revoked", code: "workspace_revoked" });
    }
    const eventTypesRaw = body.event_types === undefined ? [] : body.event_types;
    if (
      !Array.isArray(eventTypesRaw) ||
      !eventTypesRaw.every((value) => typeof value === "string" && ALERT_TYPES.has(value))
    ) {
      return res.status(400).json({ error: "event_types contains an unknown alert type", code: "invalid_request" });
    }
    const senders = parsedStringList(body.senders);
    const recipients = parsedStringList(body.recipients);
    if (senders === null || recipients === null) {
      return res.status(400).json({ error: "senders and recipients must be arrays of strings", code: "invalid_request" });
    }
    const status = body.status === "disabled" ? "disabled" : "active";
    const id =
      typeof body.id === "string" && body.id.trim() !== ""
        ? body.id.trim()
        : `chat-route-${randomBytes(8).toString("hex")}`;
    const route: ChatChannelRoute = {
      id,
      workspaceId,
      platform: workspace.platform,
      channelId,
      eventTypes: eventTypesRaw as ChatAlertType[],
      senders,
      recipients,
      status,
      updatedAt: new Date(now()).toISOString(),
    };
    config.store.addRoute(route);
    return res.status(201).json({ route });
  });

  app.post("/api/integrations/chat/routes/:id/status", (req, res) => {
    const id = String(req.params.id ?? "");
    const route = config.store.getRoute(id);
    if (!route) {
      return res.status(404).json({ error: "route not found", code: "not_found" });
    }
    const status = req.body?.status;
    if (status !== "active" && status !== "disabled") {
      return res.status(400).json({ error: "status must be active or disabled", code: "invalid_request" });
    }
    config.store.updateRouteStatus(
      id,
      status,
      status === "disabled" && typeof req.body?.reason === "string" ? req.body.reason : undefined,
    );
    return res.json({ route: config.store.getRoute(id) });
  });

  app.get("/api/integrations/chat/deliveries", (req, res) => {
    const workspaceId =
      typeof req.query.workspace_id === "string" && req.query.workspace_id !== ""
        ? req.query.workspace_id
        : undefined;
    return res.json({ deliveries: config.store.listDeliveries(workspaceId) });
  });
}
