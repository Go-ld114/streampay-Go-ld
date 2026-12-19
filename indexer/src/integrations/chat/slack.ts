import { createHmac, timingSafeEqual } from "node:crypto";

import type { ChatStore } from "./store.js";
import type { ChatPlatformClient, ChatWorkspace, StreamLookup } from "./types.js";
import { runChatCommand, type SlidingWindowRateLimiter } from "./commands.js";

export const SLACK_TIMESTAMP_WINDOW_SECONDS = 5 * 60;

export interface SlackSignatureInput {
  signingSecret: string;
  timestamp: string | undefined;
  signature: string | undefined;
  rawBody: string;
  nowSeconds?: number;
  windowSeconds?: number;
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: "missing_headers" | "bad_timestamp" | "stale_timestamp" | "bad_signature" };

export function computeSlackSignature(
  signingSecret: string,
  timestamp: string,
  rawBody: string,
): string {
  const digest = createHmac("sha256", signingSecret)
    .update(`v0:${timestamp}:${rawBody}`, "utf8")
    .digest("hex");
  return `v0=${digest}`;
}

/** Verifies Slack's `v0` signing secret + timestamp window. */
export function verifySlackSignature(input: SlackSignatureInput): VerifyResult {
  if (!input.timestamp || !input.signature) {
    return { ok: false, reason: "missing_headers" };
  }
  if (!/^\d+$/.test(input.timestamp)) {
    return { ok: false, reason: "bad_timestamp" };
  }
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const window = input.windowSeconds ?? SLACK_TIMESTAMP_WINDOW_SECONDS;
  if (Math.abs(now - Number(input.timestamp)) > window) {
    return { ok: false, reason: "stale_timestamp" };
  }
  const expected = Buffer.from(
    computeSlackSignature(input.signingSecret, input.timestamp, input.rawBody),
    "utf8",
  );
  const actual = Buffer.from(input.signature, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "bad_signature" };
  }
  return { ok: true };
}

export interface SlackSlashCommand {
  teamId: string;
  channelId: string;
  userId: string;
  command: string;
  text: string;
  triggerId: string;
}

export function parseSlackSlashCommand(rawBody: string): SlackSlashCommand {
  const params = new URLSearchParams(rawBody);
  return {
    teamId: params.get("team_id") ?? "",
    channelId: params.get("channel_id") ?? "",
    userId: params.get("user_id") ?? "",
    command: params.get("command") ?? "",
    text: params.get("text") ?? "",
    triggerId: params.get("trigger_id") ?? "",
  };
}

export interface SlackHttpRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
}

export interface SlackHttpResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface SlackInteractionDeps {
  signingSecret: string;
  store: ChatStore;
  lookup: StreamLookup;
  rateLimiter: SlidingWindowRateLimiter;
  nowSeconds?: () => number;
}

function header(
  headers: SlackHttpRequest["headers"],
  name: string,
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Signed Slack slash-command endpoint.
 *
 * Rejects unsigned/forged requests (401), stale timestamps and replayed
 * payloads (the same timestamp+signature is claimed once in the store and a
 * replay gets 409). Commands are read-only and scoped to the workspace's
 * linked addresses; per-user rate limiting returns 429.
 */
export async function handleSlackSlashCommand(
  request: SlackHttpRequest,
  deps: SlackInteractionDeps,
): Promise<SlackHttpResponse> {
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const timestamp = header(request.headers, "x-slack-request-timestamp");
  const signature = header(request.headers, "x-slack-signature");
  const verified = verifySlackSignature({
    signingSecret: deps.signingSecret,
    timestamp,
    signature,
    rawBody: request.rawBody,
    nowSeconds: nowSeconds(),
  });
  if (!verified.ok) {
    return { status: 401, body: { error: verified.reason } };
  }
  const command = parseSlackSlashCommand(request.rawBody);
  const replayKey = `slack-replay:${command.teamId}:${timestamp}:${signature}`;
  if (!deps.store.claim(replayKey)) {
    return { status: 409, body: { error: "replayed_interaction" } };
  }
  const workspace = deps.store.getWorkspaceByExternal("slack", command.teamId);
  if (!workspace || workspace.status !== "active") {
    return { status: 404, body: { error: "workspace_not_installed" } };
  }
  if (!deps.rateLimiter.allow(`slack:${workspace.id}:${command.userId}`)) {
    return {
      status: 429,
      body: { response_type: "ephemeral", text: "Rate limit reached; try again shortly." },
    };
  }
  const outcome = await runChatCommand(workspace, command.text, {
    lookup: deps.lookup,
    now: () => nowSeconds() * 1000,
  });
  return {
    status: 200,
    body: { response_type: "ephemeral", text: outcome.text },
  };
}

export interface SlackOAuthDeps {
  client: ChatPlatformClient;
  store: ChatStore;
  now?: () => number;
}

export function buildSlackInstallUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: string[];
}): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    scope: (input.scopes ?? ["commands", "chat:write", "channels:read"]).join(","),
    redirect_uri: input.redirectUri,
    state: input.state,
  });
  return `https://slack.com/oauth/v2/authorize?${params.toString()}`;
}

/** OAuth install: exchanges the code, stores the workspace credentials encrypted. */
export async function completeSlackInstall(
  input: { code: string; redirectUri: string; linkedAddresses?: string[]; network?: ChatWorkspace["network"] },
  deps: SlackOAuthDeps,
): Promise<ChatWorkspace> {
  if (!deps.client.exchangeCode) {
    throw new Error("Slack client does not implement exchangeCode");
  }
  const exchanged = await deps.client.exchangeCode({
    code: input.code,
    redirectUri: input.redirectUri,
  });
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const existing = deps.store.getWorkspaceByExternal("slack", exchanged.externalId);
  const workspace: ChatWorkspace = {
    id: existing?.id ?? `slack-${exchanged.externalId}`,
    platform: "slack",
    externalId: exchanged.externalId,
    name: exchanged.name,
    showAmounts: existing?.showAmounts ?? false,
    linkedAddresses: input.linkedAddresses ?? existing?.linkedAddresses ?? [],
    network: input.network ?? existing?.network ?? "testnet",
    status: "active",
    installedAt: existing?.installedAt ?? nowIso,
    updatedAt: nowIso,
    accessToken: exchanged.accessToken,
  };
  deps.store.upsertWorkspace(workspace);
  return workspace;
}

/**
 * Uninstall: revokes the bot token with Slack (best effort) and marks the
 * workspace revoked, clearing stored credentials and disabling its routes so
 * delivery stops immediately.
 */
export async function uninstallSlackWorkspace(
  input: { teamId: string },
  deps: SlackOAuthDeps,
): Promise<boolean> {
  const workspace = deps.store.getWorkspaceByExternal("slack", input.teamId);
  if (!workspace) return false;
  if (deps.client.revokeToken) {
    try {
      await deps.client.revokeToken(workspace);
    } catch {
      // Revocation at the platform must not keep local delivery alive.
    }
  }
  deps.store.setWorkspaceStatus(workspace.id, "revoked");
  return true;
}
