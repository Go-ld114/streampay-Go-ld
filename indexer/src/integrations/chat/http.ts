import { createHmac, timingSafeEqual } from "node:crypto";
import express from "express";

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
import type { ChatPlatformClient, StreamLookup } from "./types.js";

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

function bearerAuthorized(headers: express.Request["headers"], token: string | undefined): boolean {
  if (!token) return false;
  const header = headers.authorization;
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return false;
  const a = Buffer.from(raw.trim(), "utf8");
  const b = Buffer.from(`Bearer ${token}`, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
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
export function registerChatRoutes(app: express.Express, config: ChatRoutesConfig): void {
  const now = config.now ?? Date.now;
  const rateLimiter = config.rateLimiter ?? new SlidingWindowRateLimiter(10, 60_000, now);
  const adminToken = config.adminToken;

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
        if (!bearerAuthorized(req.headers, adminToken)) {
          res.status(401).json({ error: "unauthorized" });
          return;
        }
        const body = (req.body ?? {}) as { team_id?: unknown; teamId?: unknown };
        const teamId =
          typeof body.team_id === "string"
            ? body.team_id
            : typeof body.teamId === "string"
              ? body.teamId
              : "";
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
        if (!bearerAuthorized(req.headers, adminToken)) {
          res.status(401).json({ error: "unauthorized" });
          return;
        }
        const body = (req.body ?? {}) as { guild_id?: unknown; guildId?: unknown };
        const guildId =
          typeof body.guild_id === "string"
            ? body.guild_id
            : typeof body.guildId === "string"
              ? body.guildId
              : "";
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
}
