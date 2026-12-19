import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import express from "express";

import { bearerMatches } from "../../admin-auth.js";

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
import { SlidingWindowRateLimiter } from "./commands.js";
import type { ChatStore } from "./store.js";
import type { ChatAlertType, ChatChannelRoute, ChatPlatformClient, StreamLookup } from "./types.js";

type RawRequest = express.Request & { rawBody?: string };

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

export function createOAuthState(
  secret: string,
  input: { platform: "slack" | "discord"; linkedAddresses: string[]; nowMs?: number },
): string {
  const payload = b64url(
    JSON.stringify({
      p: input.platform,
      a: input.linkedAddresses,
      e: (input.nowMs ?? Date.now()) + OAUTH_STATE_TTL_MS,
    }),
  );
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyOAuthState(
  secret: string,
  state: string,
  platform: "slack" | "discord",
  nowMs: number = Date.now(),
): { ok: true; linkedAddresses: string[] } | { ok: false; error: string } {
  const [payload, sig] = state.split(".");
  if (!payload || !sig) return { ok: false, error: "invalid_state" };
  const expected = Buffer.from(createHmac("sha256", secret).update(payload).digest("base64url"), "utf8");
  const actual = Buffer.from(sig, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, error: "invalid_state" };
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      p?: string;
      a?: unknown;
      e?: number;
    };
    if (parsed.p !== platform) return { ok: false, error: "invalid_state" };
    if (typeof parsed.e !== "number" || parsed.e < nowMs) return { ok: false, error: "expired_state" };
    const addresses = Array.isArray(parsed.a)
      ? parsed.a.filter((a): a is string => typeof a === "string" && a.length > 0)
      : [];
    return { ok: true, linkedAddresses: addresses };
  } catch {
    return { ok: false, error: "invalid_state" };
  }
}

function parseLinkedAddresses(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return [...new Set(raw.split(",").map((a) => a.trim()).filter((a) => a.length > 0))].slice(0, 50);
}

function workspaceView(workspace: {
  id: string;
  platform: string;
  externalId: string;
  name: string;
  showAmounts: boolean;
  linkedAddresses: string[];
  network: string;
  status: string;
}): Record<string, unknown> {
  return {
    id: workspace.id,
    platform: workspace.platform,
    external_id: workspace.externalId,
    name: workspace.name,
    show_amounts: workspace.showAmounts,
    linked_addresses: workspace.linkedAddresses,
    network: workspace.network,
    status: workspace.status,
  };
}

export interface SlackRoutesConfig {
  client: ChatPlatformClient;
  signingSecret: string;
  clientId?: string;
  redirectUri?: string;
}

export interface DiscordRoutesConfig {
  client: ChatPlatformClient;
  publicKeyHex: string;
  clientId?: string;
  redirectUri?: string;
}

export interface ChatRoutesConfig {
  store: ChatStore;
  lookup: StreamLookup;
  slack?: SlackRoutesConfig;
  discord?: DiscordRoutesConfig;
  /** Same admin bearer token as the status admin routes (`STATUS_ADMIN_TOKEN`). */
  adminToken?: string;
  oauthStateSecret?: string;
  rateLimiter?: SlidingWindowRateLimiter;
  now?: () => number;
}

/**
 * Registers the Slack and Discord integration routes on the indexer app:
 *
 * - Slack: `GET /api/integrations/slack/install`, `GET /api/integrations/slack/callback`,
 *   `POST /api/integrations/slack/interactions`, `POST /api/integrations/slack/uninstall`
 * - Discord: `GET /api/integrations/discord/install`, `GET /api/integrations/discord/callback`,
 *   `POST /api/integrations/discord/interactions`, `POST /api/integrations/discord/uninstall`
 *
 * OAuth callbacks verify the signed, expiring `state` value. Uninstall routes
 * require the admin bearer token and revoke the stored token, which also
 * disables all routes for the workspace.
 */

const CHAT_ALERT_TYPES: ReadonlySet<string> = new Set([
  "stream_created",
  "withdrawal",
  "cancelled",
  "paused",
  "low_runway",
]);
const LINKED_ADDRESS_RE = /^[GCB][A-Z2-7]{55}$/;
const ROUTE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CHANNEL_ID_RE = /^[A-Za-z0-9_.:-]{1,100}$/;
const MAX_LIST_ITEMS = 100;

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** Reads a camelCase field, falling back to its snake_case alias. */
function pick(body: Record<string, unknown>, camel: string, snake: string): unknown {
  return hasOwn(body, camel) ? body[camel] : body[snake];
}

/** Request bodies must be plain JSON objects; arrays and primitives become {}. */
function asRecord(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function fail(res: express.Response, status: number, error: string): void {
  res.status(status).json({ error });
}

function parseEventTypes(raw: unknown): ParseResult<ChatAlertType[]> {
  if (!Array.isArray(raw)) return { ok: false, error: "eventTypes must be an array" };
  if (raw.length > CHAT_ALERT_TYPES.size) return { ok: false, error: "too many eventTypes" };
  const out: ChatAlertType[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !CHAT_ALERT_TYPES.has(item)) {
      return { ok: false, error: "unsupported event type" };
    }
    if (!out.includes(item as ChatAlertType)) out.push(item as ChatAlertType);
  }
  return { ok: true, value: out };
}

function parseAddresses(raw: unknown, field: string): ParseResult<string[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${field} must be an array of valid Stellar addresses` };
  }
  if (raw.length > MAX_LIST_ITEMS) {
    return { ok: false, error: `too many ${field} (max ${MAX_LIST_ITEMS})` };
  }
  const out: string[] = [];
  for (const item of raw) {
    const address = typeof item === "string" ? item.trim() : "";
    if (!LINKED_ADDRESS_RE.test(address)) {
      return { ok: false, error: `${field} contains an invalid Stellar address` };
    }
    if (!out.includes(address)) out.push(address);
  }
  return { ok: true, value: out };
}

function routeView(route: ChatChannelRoute): Record<string, unknown> {
  return {
    id: route.id,
    workspace_id: route.workspaceId,
    platform: route.platform,
    channel_id: route.channelId,
    event_types: route.eventTypes,
    senders: route.senders,
    recipients: route.recipients,
    status: route.status,
    ...(route.disabledReason ? { disabled_reason: route.disabledReason } : {}),
    updated_at: route.updatedAt,
  };
}

/**
 * Registers admin routes for chat workspace configuration:
 *
 * - `GET    /api/integrations/chat/workspaces/:workspaceId/channels`
 * - `POST   /api/integrations/chat/workspaces/:workspaceId/channels`
 * - `PATCH  /api/integrations/chat/workspaces/:workspaceId/channels/:routeId`
 * - `DELETE /api/integrations/chat/workspaces/:workspaceId/channels/:routeId`
 * - `GET    /api/integrations/chat/workspaces/:workspaceId/linked-addresses`
 * - `PUT    /api/integrations/chat/workspaces/:workspaceId/linked-addresses`
 *
 * All of them require the same admin bearer token as the status admin routes.
 */
function registerWorkspaceAdminRoutes(app: express.Express, config: ChatRoutesConfig): void {
  const router = express.Router();
  const now = config.now ?? Date.now;
  const authorize = (req: express.Request, res: express.Response): boolean => {
    if (bearerMatches(req.headers, config.adminToken)) return true;
    fail(res, 401, "unauthorized");
    return false;
  };
  const loadWorkspace = (req: express.Request, res: express.Response) => {
    const workspace = config.store.getWorkspace(String(req.params.workspaceId ?? ""));
    if (!workspace) {
      fail(res, 404, "workspace_not_found");
      return null;
    }
    return workspace;
  };
  const loadRoute = (req: express.Request, workspaceId: string, res: express.Response) => {
    const route = config.store.getRoute(String(req.params.routeId ?? ""));
    if (!route || route.workspaceId !== workspaceId) {
      fail(res, 404, "route_not_found");
      return null;
    }
    return route;
  };
  const linksView = (workspace: { id: string; linkedAddresses: string[]; showAmounts: boolean }) => ({
    workspace_id: workspace.id,
    linked_addresses: workspace.linkedAddresses,
    show_amounts: workspace.showAmounts,
  });

  router.get("/workspaces/:workspaceId/channels", (req, res) => {
    if (!authorize(req, res)) return;
    const workspace = loadWorkspace(req, res);
    if (!workspace) return;
    res.status(200).json({
      workspace_id: workspace.id,
      channels: config.store.listRoutes(workspace.id).map(routeView),
    });
  });

  router.post("/workspaces/:workspaceId/channels", (req, res) => {
    if (!authorize(req, res)) return;
    const workspace = loadWorkspace(req, res);
    if (!workspace) return;
    if (workspace.status !== "active") return fail(res, 409, "workspace_revoked");
    const body = asRecord(req.body);

    const rawChannelId = pick(body, "channelId", "channel_id");
    const channelId = typeof rawChannelId === "string" ? rawChannelId.trim() : "";
    if (!CHANNEL_ID_RE.test(channelId)) {
      return fail(res, 400, "channelId must match [A-Za-z0-9_.:-]{1,100}");
    }
    // One route per channel prevents duplicate posts for the same event.
    if (config.store.listRoutes(workspace.id).some((route) => route.channelId === channelId)) {
      return fail(res, 409, "channel_route_exists");
    }

    let id: string;
    if (hasOwn(body, "id")) {
      if (typeof body.id !== "string" || !ROUTE_ID_RE.test(body.id)) {
        return fail(res, 400, "id must match [A-Za-z0-9_-]{1,64}");
      }
      if (config.store.getRoute(body.id)) return fail(res, 409, "route_exists");
      id = body.id;
    } else {
      do {
        id = `route-${randomBytes(6).toString("hex")}`;
      } while (config.store.getRoute(id));
    }

    const rawEventTypes = pick(body, "eventTypes", "event_types");
    const eventTypes = parseEventTypes(rawEventTypes === undefined ? [] : rawEventTypes);
    if (!eventTypes.ok) return fail(res, 400, eventTypes.error);
    const senders = parseAddresses(body.senders === undefined ? [] : body.senders, "senders");
    if (!senders.ok) return fail(res, 400, senders.error);
    const recipients = parseAddresses(body.recipients === undefined ? [] : body.recipients, "recipients");
    if (!recipients.ok) return fail(res, 400, recipients.error);

    const route: ChatChannelRoute = {
      id,
      workspaceId: workspace.id,
      platform: workspace.platform,
      channelId,
      eventTypes: eventTypes.value,
      senders: senders.value,
      recipients: recipients.value,
      status: "active",
      updatedAt: new Date(now()).toISOString(),
    };
    config.store.addRoute(route);
    res.status(201).json({ route: routeView(route) });
  });

  router.patch("/workspaces/:workspaceId/channels/:routeId", (req, res) => {
    if (!authorize(req, res)) return;
    const workspace = loadWorkspace(req, res);
    if (!workspace) return;
    const route = loadRoute(req, workspace.id, res);
    if (!route) return;
    if (workspace.status !== "active") return fail(res, 409, "workspace_revoked");
    const body = asRecord(req.body);
    const rawEventTypes = pick(body, "eventTypes", "event_types");
    if (
      rawEventTypes === undefined &&
      body.senders === undefined &&
      body.recipients === undefined &&
      body.status === undefined
    ) {
      return fail(res, 400, "at least one of eventTypes, senders, recipients, status is required");
    }

    let eventTypes = route.eventTypes;
    if (rawEventTypes !== undefined) {
      const parsed = parseEventTypes(rawEventTypes);
      if (!parsed.ok) return fail(res, 400, parsed.error);
      eventTypes = parsed.value;
    }
    let senders = route.senders;
    if (body.senders !== undefined) {
      const parsed = parseAddresses(body.senders, "senders");
      if (!parsed.ok) return fail(res, 400, parsed.error);
      senders = parsed.value;
    }
    let recipients = route.recipients;
    if (body.recipients !== undefined) {
      const parsed = parseAddresses(body.recipients, "recipients");
      if (!parsed.ok) return fail(res, 400, parsed.error);
      recipients = parsed.value;
    }
    let status = route.status;
    if (body.status !== undefined) {
      if (body.status !== "active" && body.status !== "disabled") {
        return fail(res, 400, "status must be active or disabled");
      }
      status = body.status;
    }

    const updated: ChatChannelRoute = {
      ...route,
      eventTypes,
      senders,
      recipients,
      status,
      updatedAt: new Date(now()).toISOString(),
    };
    if (status === "disabled") {
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 200) : "";
      updated.disabledReason = reason || route.disabledReason || "disabled by operator";
    } else {
      delete updated.disabledReason;
    }
    config.store.addRoute(updated);
    res.status(200).json({ route: routeView(updated) });
  });

  router.delete("/workspaces/:workspaceId/channels/:routeId", (req, res) => {
    if (!authorize(req, res)) return;
    const workspace = loadWorkspace(req, res);
    if (!workspace) return;
    const route = loadRoute(req, workspace.id, res);
    if (!route) return;
    config.store.deleteRoute(route.id);
    res.status(200).json({ ok: true, removed: true });
  });

  router.get("/workspaces/:workspaceId/linked-addresses", (req, res) => {
    if (!authorize(req, res)) return;
    const workspace = loadWorkspace(req, res);
    if (!workspace) return;
    res.status(200).json(linksView(workspace));
  });

  router.put("/workspaces/:workspaceId/linked-addresses", (req, res) => {
    if (!authorize(req, res)) return;
    const workspace = loadWorkspace(req, res);
    if (!workspace) return;
    if (workspace.status !== "active") return fail(res, 409, "workspace_revoked");
    const body = asRecord(req.body);
    const hasLinked = hasOwn(body, "linkedAddresses") || hasOwn(body, "linked_addresses");
    const hasShow = hasOwn(body, "showAmounts") || hasOwn(body, "show_amounts");
    if (!hasLinked && !hasShow) return fail(res, 400, "linkedAddresses or showAmounts is required");

    const settings: { linkedAddresses?: string[]; showAmounts?: boolean } = {};
    if (hasLinked) {
      const parsed = parseAddresses(pick(body, "linkedAddresses", "linked_addresses"), "linkedAddresses");
      if (!parsed.ok) return fail(res, 400, parsed.error);
      settings.linkedAddresses = parsed.value;
    }
    if (hasShow) {
      const rawShow = pick(body, "showAmounts", "show_amounts");
      if (typeof rawShow !== "boolean") return fail(res, 400, "showAmounts must be a boolean");
      settings.showAmounts = rawShow;
    }
    config.store.setWorkspaceLinks(workspace.id, settings);
    const updated = config.store.getWorkspace(workspace.id);
    if (!updated) return fail(res, 404, "workspace_not_found");
    res.status(200).json(linksView(updated));
  });

  app.use("/api/integrations/chat", router);
}

export function registerChatRoutes(app: express.Express, config: ChatRoutesConfig): void {
  const now = config.now ?? Date.now;
  const rateLimiter = config.rateLimiter ?? new SlidingWindowRateLimiter(10, 60_000, now);

  const run = (handler: (req: express.Request, res: express.Response) => Promise<void> | void) =>
    (req: express.Request, res: express.Response): void => {
      Promise.resolve(handler(req, res)).catch(() => {
        if (!res.headersSent) res.status(500).json({ error: "internal_error" });
      });
    };

  if (config.slack) {
    const slackConfig = config.slack;
    const router = express.Router();
    const rawUrlencoded = express.urlencoded({
      extended: false,
      verify: (req, _res, buf) => {
        (req as RawRequest).rawBody = buf.toString("utf8");
      },
    });

    router.get("/install", (req, res) => {
      if (!config.oauthStateSecret || !slackConfig.clientId || !slackConfig.redirectUri) {
        res.status(503).json({ error: "slack_install_not_configured" });
        return;
      }
      const linkedAddresses = parseLinkedAddresses(req.query.linked_addresses);
      const state = createOAuthState(config.oauthStateSecret, { platform: "slack", linkedAddresses, nowMs: now() });
      const url = buildSlackInstallUrl({
        clientId: slackConfig.clientId,
        redirectUri: slackConfig.redirectUri,
        state,
      });
      res.redirect(302, url);
    });

    router.get(
      "/callback",
      run(async (req, res) => {
        if (!config.oauthStateSecret || !slackConfig.redirectUri) {
          res.status(503).json({ error: "slack_install_not_configured" });
          return;
        }
        const code = typeof req.query.code === "string" ? req.query.code : "";
        const state = typeof req.query.state === "string" ? req.query.state : "";
        if (!code) {
          res.status(400).json({ error: "missing_code" });
          return;
        }
        const verified = verifyOAuthState(config.oauthStateSecret, state, "slack", now());
        if (!verified.ok) {
          res.status(400).json({ error: verified.error });
          return;
        }
        try {
          const workspace = await completeSlackInstall(
            {
              code,
              redirectUri: slackConfig.redirectUri,
              linkedAddresses: verified.linkedAddresses,
            },
            { client: slackConfig.client, store: config.store, now },
          );
          res.status(200).json({ ok: true, workspace: workspaceView(workspace) });
        } catch {
          res.status(502).json({ error: "slack_install_failed" });
        }
      }),
    );

    router.post(
      "/interactions",
      rawUrlencoded,
      run(async (req, res) => {
        const rawBody =
          (req as RawRequest).rawBody ??
          (req.body && typeof req.body === "object"
            ? new URLSearchParams(req.body as Record<string, string>).toString()
            : "");
        const result = await handleSlackSlashCommand(
          { headers: req.headers, rawBody },
          {
            signingSecret: slackConfig.signingSecret,
            store: config.store,
            lookup: config.lookup,
            rateLimiter,
            nowSeconds: () => Math.floor(now() / 1000),
          },
        );
        res.status(result.status).json(result.body);
      }),
    );

    router.post(
      "/uninstall",
      run(async (req, res) => {
        if (!bearerMatches(req.headers, config.adminToken)) {
          res.status(401).json({ error: "unauthorized" });
          return;
        }
        const rawTeamId = pick(asRecord(req.body), "team_id", "teamId");
        const teamId = typeof rawTeamId === "string" ? rawTeamId.trim() : "";
        if (!teamId) {
          res.status(400).json({ error: "missing_team_id" });
          return;
        }
        const removed = await uninstallSlackWorkspace(
          { teamId },
          { client: slackConfig.client, store: config.store, now },
        );
        if (!removed) {
          res.status(404).json({ error: "workspace_not_found" });
          return;
        }
        res.status(200).json({ ok: true, uninstalled: true });
      }),
    );

    app.use("/api/integrations/slack", router);
  }

  if (config.discord) {
    const discordConfig = config.discord;
    const router = express.Router();
    const rawJson = express.json({
      verify: (req, _res, buf) => {
        (req as RawRequest).rawBody = buf.toString("utf8");
      },
    });

    router.get("/install", (req, res) => {
      if (!config.oauthStateSecret || !discordConfig.clientId || !discordConfig.redirectUri) {
        res.status(503).json({ error: "discord_install_not_configured" });
        return;
      }
      const linkedAddresses = parseLinkedAddresses(req.query.linked_addresses);
      const state = createOAuthState(config.oauthStateSecret, { platform: "discord", linkedAddresses, nowMs: now() });
      const url = buildDiscordInstallUrl({
        clientId: discordConfig.clientId,
        redirectUri: discordConfig.redirectUri,
        state,
        ...(typeof req.query.guild_id === "string" && req.query.guild_id !== ""
          ? { guildId: req.query.guild_id }
          : {}),
      });
      res.redirect(302, url);
    });

    router.get(
      "/callback",
      run(async (req, res) => {
        if (!config.oauthStateSecret || !discordConfig.redirectUri) {
          res.status(503).json({ error: "discord_install_not_configured" });
          return;
        }
        const code = typeof req.query.code === "string" ? req.query.code : "";
        const state = typeof req.query.state === "string" ? req.query.state : "";
        const guildId = typeof req.query.guild_id === "string" ? req.query.guild_id : "";
        if (!code) {
          res.status(400).json({ error: "missing_code" });
          return;
        }
        if (!guildId) {
          res.status(400).json({ error: "missing_guild_id" });
          return;
        }
        const verified = verifyOAuthState(config.oauthStateSecret, state, "discord", now());
        if (!verified.ok) {
          res.status(400).json({ error: verified.error });
          return;
        }
        try {
          const workspace = await completeDiscordInstall(
            {
              code,
              redirectUri: discordConfig.redirectUri,
              externalId: guildId,
              linkedAddresses: verified.linkedAddresses,
            },
            { client: discordConfig.client, store: config.store, now },
          );
          res.status(200).json({ ok: true, workspace: workspaceView(workspace) });
        } catch {
          res.status(502).json({ error: "discord_install_failed" });
        }
      }),
    );

    router.post(
      "/interactions",
      rawJson,
      run(async (req, res) => {
        const rawBody =
          (req as RawRequest).rawBody ??
          (req.body !== undefined ? JSON.stringify(req.body) : "");
        const result = await handleDiscordInteraction(
          { headers: req.headers, rawBody },
          {
            publicKeyHex: discordConfig.publicKeyHex,
            store: config.store,
            lookup: config.lookup,
            rateLimiter,
            nowMs: now,
          },
        );
        res.status(result.status).json(result.body);
      }),
    );

    router.post(
      "/uninstall",
      run(async (req, res) => {
        if (!bearerMatches(req.headers, config.adminToken)) {
          res.status(401).json({ error: "unauthorized" });
          return;
        }
        const rawGuildId = pick(asRecord(req.body), "guild_id", "guildId");
        const guildId = typeof rawGuildId === "string" ? rawGuildId.trim() : "";
        if (!guildId) {
          res.status(400).json({ error: "missing_guild_id" });
          return;
        }
        const removed = await uninstallDiscordWorkspace(
          { guildId },
          { client: discordConfig.client, store: config.store, now },
        );
        if (!removed) {
          res.status(404).json({ error: "workspace_not_found" });
          return;
        }
        res.status(200).json({ ok: true, uninstalled: true });
      }),
    );

    app.use("/api/integrations/discord", router);
  }

  registerWorkspaceAdminRoutes(app, config);
}
