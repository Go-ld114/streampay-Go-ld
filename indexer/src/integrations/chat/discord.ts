import { createPublicKey, verify as cryptoVerify } from "node:crypto";

import type { ChatStore } from "./store.js";
import type { ChatPlatformClient, ChatWorkspace, StreamLookup } from "./types.js";
import { runChatCommand, type SlidingWindowRateLimiter } from "./commands.js";

/** DER prefix for a raw Ed25519 public key (SubjectPublicKeyInfo). */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export interface DiscordSignatureInput {
  publicKeyHex: string;
  signatureHex: string | undefined;
  timestamp: string | undefined;
  rawBody: string;
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: "missing_headers" | "bad_public_key" | "bad_signature_format" | "bad_signature" };

/** Verifies Discord's Ed25519 interaction signature over timestamp + body. */
export function verifyDiscordSignature(input: DiscordSignatureInput): VerifyResult {
  if (!input.signatureHex || !input.timestamp) {
    return { ok: false, reason: "missing_headers" };
  }
  const publicKey = Buffer.from(input.publicKeyHex, "hex");
  if (publicKey.length !== 32) {
    return { ok: false, reason: "bad_public_key" };
  }
  if (!/^[0-9a-fA-F]{128}$/.test(input.signatureHex)) {
    return { ok: false, reason: "bad_signature_format" };
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, publicKey]),
      format: "der",
      type: "spki",
    });
    const ok = cryptoVerify(
      null,
      Buffer.from(input.timestamp + input.rawBody, "utf8"),
      key,
      Buffer.from(input.signatureHex, "hex"),
    );
    return ok ? { ok: true } : { ok: false, reason: "bad_signature" };
  } catch {
    return { ok: false, reason: "bad_signature" };
  }
}

export interface DiscordHttpRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: string;
}

export interface DiscordHttpResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface DiscordInteractionDeps {
  publicKeyHex: string;
  store: ChatStore;
  lookup: StreamLookup;
  rateLimiter: SlidingWindowRateLimiter;
  nowMs?: () => number;
}

function header(headers: DiscordHttpRequest["headers"], name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

interface DiscordOption {
  name: string;
  type?: number;
  value?: string | number | boolean;
  options?: DiscordOption[];
}

interface DiscordInteractionBody {
  type?: number;
  guild_id?: string;
  channel_id?: string;
  member?: { user?: { id?: string } };
  user?: { id?: string };
  data?: { name?: string; options?: DiscordOption[] };
}

function commandTextFromOptions(options: DiscordOption[] | undefined): string {
  if (!options || options.length === 0) return "";
  const sub = options[0];
  if (sub.options && sub.options.length > 0) {
    const params = sub.options.map((o) => String(o.value ?? "")).join(" ");
    return `${sub.name ?? ""} ${params}`.trim();
  }
  if (sub.value !== undefined && sub.type !== 1) {
    // Flat options such as stream / stream_id / days.
    const stream = options.find((o) => o.name === "stream" || o.name === "stream_id")?.value;
    const days = options.find((o) => o.name === "days")?.value;
    return `${sub.name ?? sub.name} ${stream ?? days ?? ""}`.trim();
  }
  return sub.name ?? "";
}

/**
 * Signed Discord interactions endpoint.
 *
 * PING (type 1) is answered only after Ed25519 verification. Application
 * commands (type 2) are read-only, scoped to the guild's linked addresses,
 * rate-limited per user, and replayed timestamps+signatures are rejected.
 */
export async function handleDiscordInteraction(
  request: DiscordHttpRequest,
  deps: DiscordInteractionDeps,
): Promise<DiscordHttpResponse> {
  const signature = header(request.headers, "x-signature-ed25519");
  const timestamp = header(request.headers, "x-signature-timestamp");
  const verified = verifyDiscordSignature({
    publicKeyHex: deps.publicKeyHex,
    signatureHex: signature,
    timestamp,
    rawBody: request.rawBody,
  });
  if (!verified.ok) {
    return { status: 401, body: { error: verified.reason } };
  }
  const replayKey = `discord-replay:${timestamp}:${signature}`;
  if (!deps.store.claim(replayKey)) {
    return { status: 409, body: { error: "replayed_interaction" } };
  }
  let body: DiscordInteractionBody;
  try {
    body = JSON.parse(request.rawBody) as DiscordInteractionBody;
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }
  if (body.type === 1) {
    return { status: 200, body: { type: 1 } };
  }
  if (body.type !== 2) {
    return { status: 400, body: { error: "unsupported_interaction_type" } };
  }
  const externalId = body.guild_id ?? "";
  const workspace = deps.store.getWorkspaceByExternal("discord", externalId);
  if (!workspace || workspace.status !== "active") {
    return {
      status: 200,
      body: {
        type: 4,
        data: { content: "StreamPay is not installed in this server.", flags: 64 },
      },
    };
  }
  const userId = body.member?.user?.id ?? body.user?.id ?? "unknown";
  if (!deps.rateLimiter.allow(`discord:${workspace.id}:${userId}`)) {
    return {
      status: 200,
      body: {
        type: 4,
        data: { content: "Rate limit reached; try again shortly.", flags: 64 },
      },
    };
  }
  if (body.data?.name && body.data.name !== "streampay") {
    return {
      status: 200,
      body: { type: 4, data: { content: "Unknown command.", flags: 64 } },
    };
  }
  const text = commandTextFromOptions(body.data?.options);
  const outcome = await runChatCommand(workspace, text, {
    lookup: deps.lookup,
    now: () => (deps.nowMs ?? Date.now)(),
  });
  return {
    status: 200,
    body: {
      type: 4,
      // Ephemeral response: command output stays between the bot and caller.
      data: { content: outcome.text.slice(0, 1900), flags: 64 },
    },
  };
}

export interface DiscordOAuthDeps {
  client: ChatPlatformClient;
  store: ChatStore;
  now?: () => number;
}

export function buildDiscordInstallUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  guildId?: string;
  permissions?: string;
}): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    scope: "bot applications.commands",
    permissions: input.permissions ?? "2048",
    redirect_uri: input.redirectUri,
    state: input.state,
    ...(input.guildId ? { guild_id: input.guildId } : {}),
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

export async function completeDiscordInstall(
  input: {
    code: string;
    redirectUri: string;
    externalId?: string;
    linkedAddresses?: string[];
    network?: ChatWorkspace["network"];
  },
  deps: DiscordOAuthDeps,
): Promise<ChatWorkspace> {
  if (!deps.client.exchangeCode) {
    throw new Error("Discord client does not implement exchangeCode");
  }
  const exchanged = await deps.client.exchangeCode({
    code: input.code,
    redirectUri: input.redirectUri,
    externalId: input.externalId,
  });
  if (!exchanged.externalId) {
    throw new Error("Discord install requires a guild_id");
  }
  const nowIso = new Date((deps.now ?? Date.now)()).toISOString();
  const existing = deps.store.getWorkspaceByExternal("discord", exchanged.externalId);
  const workspace: ChatWorkspace = {
    id: existing?.id ?? `discord-${exchanged.externalId}`,
    platform: "discord",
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

export async function uninstallDiscordWorkspace(
  input: { guildId: string },
  deps: DiscordOAuthDeps,
): Promise<boolean> {
  const workspace = deps.store.getWorkspaceByExternal("discord", input.guildId);
  if (!workspace) return false;
  if (deps.client.revokeToken) {
    try {
      await deps.client.revokeToken(workspace);
    } catch {
      // Local revoke below still stops delivery.
    }
  }
  deps.store.setWorkspaceStatus(workspace.id, "revoked");
  return true;
}
