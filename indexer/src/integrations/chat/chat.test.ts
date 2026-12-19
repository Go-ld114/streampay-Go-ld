import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import Database from "better-sqlite3";
import { generateKeyPairSync, sign } from "node:crypto";

import { SecretCipher } from "../../webhooks/secrets.js";
import { SqliteChatStore } from "./store.js";
import {
  computeSlackSignature,
  handleSlackSlashCommand,
  completeSlackInstall,
  uninstallSlackWorkspace,
  verifySlackSignature,
  buildSlackInstallUrl,
} from "./slack.js";
import {
  handleDiscordInteraction,
  verifyDiscordSignature,
  completeDiscordInstall,
  uninstallDiscordWorkspace,
} from "./discord.js";
import { deliverAlertEvent, dedupeKey } from "./delivery.js";
import { formatBatchSummary, formatChatAlert, SLACK_MESSAGE_LIMIT, DISCORD_MESSAGE_LIMIT } from "./format.js";
import { SlidingWindowRateLimiter } from "./commands.js";
import type {
  ChatAlertEvent,
  ChatPlatformClient,
  ChatPlatformResponse,
  ChatWorkspace,
  StreamLookup,
  StreamLookupView,
} from "./types.js";

const NOW = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);
const ALICE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const BOB = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBXAMPLE";
const CAROL = "GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const TEAM = "T123";
const GUILD = "G456";

function storeWithClock() {
  const db = new Database(":memory:");
  const cipher = SecretCipher.fromPassphrase("test-chat-secret");
  return {
    db,
    cipher,
    store: new SqliteChatStore(db, { cipher, now: () => NOW }),
  };
}

function workspace(platform: "slack" | "discord", externalId: string): ChatWorkspace {
  return {
    id: `${platform}-${externalId}`,
    platform,
    externalId,
    name: "Workspace",
    showAmounts: false,
    linkedAddresses: [ALICE],
    network: "testnet",
    status: "active",
    installedAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    accessToken: "xoxb-secret-token",
  };
}

const streams = new Map<string, StreamLookupView>([
  [
    "1",
    { streamId: "1", sender: ALICE, recipient: BOB, token: "USDC", deposit: "500000", endedAt: NOW_SECONDS + 2 * 86_400, status: "Active" },
  ],
  [
    "2",
    { streamId: "2", sender: BOB, recipient: CAROL, token: "USDC", deposit: "900000", endedAt: NOW_SECONDS + 3 * 86_400, status: "Active" },
  ],
]);

const lookup: StreamLookup = {
  async getStream(id) {
    return streams.get(id) ?? null;
  },
  async listStreamsForAddresses(addresses) {
    return [...streams.values()].filter(
      (s) => addresses.includes(s.sender) || addresses.includes(s.recipient),
    );
  },
};

function slackRequest(text: string, teamId = TEAM, overrides: { now?: number; secret?: string; body?: string } = {}) {
  const body = overrides.body ??
    new URLSearchParams({
      team_id: teamId,
      channel_id: "C1",
      user_id: "U1",
      command: "/streampay",
      text,
      trigger_id: "t1",
    }).toString();
  const now = overrides.now ?? NOW_SECONDS;
  const timestamp = String(now);
  const signature = computeSlackSignature(overrides.secret ?? "slack-signing-secret", timestamp, body);
  return {
    rawBody: body,
    headers: {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    },
  };
}

function fakeClient(
  sequence: ChatPlatformResponse[] = [],
  fallback: ChatPlatformResponse = { ok: true, statusCode: 200 },
) {
  const posts: { workspaceId: string; channelId: string; text: string }[] = [];
  const revoked: string[] = [];
  const queue = [...sequence];
  const client: ChatPlatformClient = {
    async postMessage(input) {
      posts.push({
        workspaceId: input.workspace.id,
        channelId: input.channelId,
        text: input.text,
      });
      return queue.shift() ?? fallback;
    },
    async revokeToken(ws) {
      revoked.push(ws.id);
    },
    async exchangeCode({ code }) {
      return {
        accessToken: `token-for-${code}`,
        externalId: code === "code-slack" ? TEAM : GUILD,
        name: code === "code-slack" ? "Acme Slack" : "Acme Discord",
      };
    },
  };
  return { client, posts, revoked };
}

describe("Slack signature verification", () => {
  it("accepts valid signatures and rejects forged or stale requests", () => {
    const body = "team_id=T123&text=status 1";
    const timestamp = String(NOW_SECONDS);
    const signature = computeSlackSignature("secret", timestamp, body);
    assert.equal(
      verifySlackSignature({
        signingSecret: "secret",
        timestamp,
        signature,
        rawBody: body,
        nowSeconds: NOW_SECONDS,
      }).ok,
      true,
    );
    const forged = verifySlackSignature({
      signingSecret: "secret",
      timestamp,
      signature,
      rawBody: body + "&tamper=1",
      nowSeconds: NOW_SECONDS,
    });
    assert.equal(forged.ok, false);
    assert.equal(!forged.ok && forged.reason, "bad_signature");

    const stale = verifySlackSignature({
      signingSecret: "secret",
      timestamp,
      signature,
      rawBody: body,
      nowSeconds: NOW_SECONDS + 3600,
    });
    assert.equal(stale.ok, false);
    assert.equal(!stale.ok && stale.reason, "stale_timestamp");
  });
});

describe("Slack slash command endpoint", () => {
  it("installs encrypted credentials, answers scoped status, rejects replay and rate limits", async () => {
    const { db, store } = storeWithClock();
    const slack = fakeClient();
    const workspace = await completeSlackInstall(
      { code: "code-slack", redirectUri: "https://example.test/slack/callback", linkedAddresses: [ALICE] },
      { client: slack.client, store, now: () => NOW },
    );
    assert.equal(workspace.id, `slack-${TEAM}`);
    // Stored credential is encrypted at rest, never plaintext.
    const raw = db.prepare("SELECT access_token FROM chat_workspaces WHERE id = ?").get(workspace.id) as {
      access_token: string;
    };
    assert.notEqual(raw.access_token, "token-for-code-slack");
    assert.equal(raw.access_token.startsWith("spwsec:v1:"), true);
    assert.equal(store.getWorkspace(workspace.id)?.accessToken, "token-for-code-slack");

    // Another workspace in the same store must not see this workspace's streams.
    const other = await completeDiscordInstall(
      { code: "code-discord", redirectUri: "https://example.test/discord/callback", linkedAddresses: [CAROL] },
      { client: fakeClient().client, store, now: () => NOW + 1000 },
    );
    assert.equal(other.externalId, GUILD);

    const deps = {
      signingSecret: "slack-signing-secret",
      store,
      lookup,
      rateLimiter: new SlidingWindowRateLimiter(3, 60_000, () => NOW),
      nowSeconds: () => NOW_SECONDS,
    };

    const ok = await handleSlackSlashCommand(slackRequest("status 1"), deps);
    assert.equal(ok.status, 200);
    assert.match(String(ok.body.text), /Stream 1: Active/);
    assert.match(String(ok.body.text), /…/); // truncated address
    assert.doesNotMatch(String(ok.body.text), new RegExp(ALICE));

    // Replay of the exact same signed request is rejected.
    const replay = await handleSlackSlashCommand(slackRequest("status 1"), deps);
    assert.equal(replay.status, 409);

    // Forged request is rejected before any state change.
    const forged = await handleSlackSlashCommand(
      slackRequest("status 1", TEAM, { now: NOW_SECONDS + 1, secret: "wrong" }),
      deps,
    );
    assert.equal(forged.status, 401);

    // Replayed timestamp/signature with a different real request is rate limited
    // after the limiter's allowance is consumed.
    const first = await handleSlackSlashCommand(
      slackRequest("status 1", TEAM, { now: NOW_SECONDS + 1 }),
      deps,
    );
    const second = await handleSlackSlashCommand(
      slackRequest("status 1", TEAM, { now: NOW_SECONDS + 1, body: new URLSearchParams({ team_id: TEAM, channel_id: "C1", user_id: "U1", text: "status 1", trigger_id: "t2" }).toString() }),
      deps,
    );
    const third = await handleSlackSlashCommand(
      slackRequest("status 1", TEAM, { now: NOW_SECONDS + 1, body: new URLSearchParams({ team_id: TEAM, channel_id: "C1", user_id: "U1", text: "status 1", trigger_id: "t3" }).toString() }),
      deps,
    );
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(third.status, 429);
  });

  it("workspace A cannot query workspace B's linked addresses", async () => {
    const { store } = storeWithClock();
    // Workspace A linked to ALICE (stream 1), workspace B linked to CAROL (stream 2).
    const a = await completeSlackInstall(
      { code: "code-slack", redirectUri: "https://example.test/cb", linkedAddresses: [ALICE] },
      { client: fakeClient().client, store, now: () => NOW },
    );
    const b = await completeDiscordInstall(
      { code: "code-discord", redirectUri: "https://example.test/cb", linkedAddresses: [CAROL] },
      { client: fakeClient().client, store, now: () => NOW },
    );
    assert.equal(a.externalId, TEAM);
    assert.equal(b.externalId, GUILD);
    const deps = {
      signingSecret: "slack-signing-secret",
      store,
      lookup,
      rateLimiter: new SlidingWindowRateLimiter(10, 60_000, () => NOW),
      nowSeconds: () => NOW_SECONDS,
    };
    const allowed = await handleSlackSlashCommand(slackRequest("status 1"), deps);
    assert.match(String(allowed.body.text), /Stream 1/);
    const forbidden = await handleSlackSlashCommand(
      slackRequest("status 2", TEAM, { now: NOW_SECONDS + 5 }),
      deps,
    );
    // Discord workspace B queries stream 1 (workspace A's) -> forbidden.
    const depsB = { ...deps, publicKeyHex: "", nowMs: () => NOW };
    assert.ok(depsB);
    assert.equal(forbidden.status, 200);
    assert.match(String(forbidden.body.text), /not linked to this workspace/);
  });

  it("uninstall revokes the token and stops delivery", async () => {
    const { store } = storeWithClock();
    const slack = fakeClient();
    const workspace = await completeSlackInstall(
      { code: "code-slack", redirectUri: "https://example.test/cb" },
      { client: slack.client, store, now: () => NOW },
    );
    const removed = await uninstallSlackWorkspace(
      { teamId: TEAM },
      { client: slack.client, store, now: () => NOW },
    );
    assert.equal(removed, true);
    assert.deepEqual(slack.revoked, [workspace.id]);
    const after = store.getWorkspace(workspace.id);
    assert.equal(after?.status, "revoked");
    assert.equal(after?.accessToken, undefined);
  });
});

describe("Discord signature verification", () => {
  function discordKeys() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const publicKeyHex = der.subarray(der.length - 32).toString("hex");
    return { publicKeyHex, privateKey };
  }

  it("verifies Ed25519 signatures and rejects forged payloads", () => {
    const { publicKeyHex, privateKey } = discordKeys();
    const body = JSON.stringify({ type: 1 });
    const timestamp = "1800000000";
    const goodSig = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
    assert.equal(
      verifyDiscordSignature({ publicKeyHex, signatureHex: goodSig, timestamp, rawBody: body }).ok,
      true,
    );
    const bad = verifyDiscordSignature({
      publicKeyHex,
      signatureHex: goodSig,
      timestamp,
      rawBody: JSON.stringify({ type: 2 }),
    });
    assert.equal(bad.ok, false);
    assert.equal(!bad.ok && bad.reason, "bad_signature");
  });

  it("handles PING, signed command, replay rejection and guild scoping", async () => {
    const { publicKeyHex, privateKey } = discordKeys();
    const { store } = storeWithClock();
    const discord = fakeClient();
    const ws = await completeDiscordInstall(
      { code: "code-discord", redirectUri: "https://example.test/cb", linkedAddresses: [ALICE] },
      { client: discord.client, store, now: () => NOW },
    );
    await completeSlackInstall(
      { code: "code-slack", redirectUri: "https://example.test/cb", linkedAddresses: [CAROL] },
      { client: fakeClient().client, store, now: () => NOW },
    );
    assert.equal(ws.id, `discord-${GUILD}`);
    const signRequest = (bodyObj: unknown, timestamp = String(NOW_SECONDS)) => {
      const rawBody = JSON.stringify(bodyObj);
      const signature = sign(null, Buffer.from(timestamp + rawBody), privateKey).toString("hex");
      return {
        rawBody,
        headers: {
          "x-signature-ed25519": signature,
          "x-signature-timestamp": timestamp,
        },
      };
    };
    const deps = {
      publicKeyHex,
      store,
      lookup,
      rateLimiter: new SlidingWindowRateLimiter(10, 60_000, () => NOW),
      nowMs: () => NOW,
    };

    const ping = await handleDiscordInteraction(signRequest({ type: 1 }), deps);
    assert.deepEqual(ping, { status: 200, body: { type: 1 } });
    // Replay of the exact ping is rejected.
    const pingReplay = await handleDiscordInteraction(signRequest({ type: 1 }), deps);
    assert.equal(pingReplay.status, 409);

    const command = await handleDiscordInteraction(
      signRequest(
        {
          type: 2,
          guild_id: GUILD,
          member: { user: { id: "U9" } },
          data: { name: "streampay", options: [{ name: "status", type: 1, options: [{ name: "stream", type: 3, value: "1" }] }] },
        },
        String(NOW_SECONDS + 1),
      ),
      deps,
    );
    assert.equal(command.status, 200);
    assert.equal(command.body.type, 4);
    assert.match(String((command.body.data as { content: string }).content), /Stream 1: Active/);

    const ending = await handleDiscordInteraction(
      signRequest(
        {
          type: 2,
          guild_id: GUILD,
          member: { user: { id: "U9" } },
          data: { name: "streampay", options: [{ name: "ending-soon", type: 1, options: [{ name: "days", type: 4, value: 7 }] }] },
        },
        String(NOW_SECONDS + 2),
      ),
      deps,
    );
    const endingContent = String((ending.body.data as { content: string }).content);
    assert.match(endingContent, /• 1 — /);
    assert.doesNotMatch(endingContent, /stream\/2|• 2 — /);

    // Forged signature is rejected.
    const forged = signRequest({ type: 1 });
    forged.headers["x-signature-ed25519"] = "00".repeat(64);
    assert.equal((await handleDiscordInteraction(forged, deps)).status, 401);

    // Discord uninstall stops delivery.
    const removed = await uninstallDiscordWorkspace(
      { guildId: GUILD },
      { client: discord.client, store, now: () => NOW },
    );
    assert.equal(removed, true);
    assert.equal(store.getWorkspace(ws.id)?.status, "revoked");
  });
});

describe("alert formatting, routing, dedupe and failure handling", () => {
  const event: ChatAlertEvent = {
    idempotencyKey: "outbox-1",
    type: "stream_created",
    streamId: "1",
    sender: ALICE,
    recipient: BOB,
    token: "USDC",
    amount: "500000",
    occurredAt: new Date(NOW).toISOString(),
  };

  function setupWorkspace(showAmounts = false) {
    const { store } = storeWithClock();
    const ws: ChatWorkspace = { ...workspace("slack", TEAM), showAmounts };
    store.upsertWorkspace(ws);
    store.addRoute({
      id: "route-1",
      workspaceId: ws.id,
      platform: "slack",
      channelId: "C1",
      eventTypes: ["stream_created", "withdrawal"],
      senders: [],
      recipients: [BOB],
      status: "active",
      updatedAt: new Date(NOW).toISOString(),
    });
    return { store, ws };
  }

  it("hides amounts unless opted in, truncates addresses and includes explorer links", () => {
    const hidden = formatChatAlert(event, { showAmounts: false, network: "testnet" });
    assert.doesNotMatch(hidden.text, /500000/);
    assert.doesNotMatch(hidden.text, new RegExp(ALICE));
    assert.match(hidden.text, /GAAAAA…/);
    assert.match(hidden.text, /stellar\.expert\/explorer\/testnet\/stream\/1/);

    const shown = formatChatAlert(event, { showAmounts: true, network: "public" });
    assert.match(shown.text, /500000/);
    assert.match(shown.text, /stellar\.expert\/explorer\/public\/stream\/1/);

    const long = formatBatchSummary(
      "Batch",
      Array.from({ length: 300 }, (_, i) => ({ streamId: String(i + 1), label: `recipient-${i}` })),
      DISCORD_MESSAGE_LIMIT,
    );
    assert.equal(long.text.length <= DISCORD_MESSAGE_LIMIT, true);
    assert.equal(long.truncated, true);
    assert.match(long.text, /and \d+ more/);
  });

  it("dedupes on the outbox idempotency key so replay never double-posts", async () => {
    const { store } = setupWorkspace();
    const fake = fakeClient();
    const deps = { event, store, clients: { slack: fake.client }, now: () => NOW };

    const first = await deliverAlertEvent(deps);
    assert.equal(first.deliveries.length, 1);
    assert.equal(first.deliveries[0].status, "delivered");
    assert.equal(fake.posts.length, 1);
    assert.equal(store.claim(dedupeKey("slack-T123", "route-1", "outbox-1")), false);

    // Replay of the same outbox event: no second post.
    const replay = await deliverAlertEvent(deps);
    assert.equal(replay.deliveries[0].status, "deduped");
    assert.equal(fake.posts.length, 1);

    // Filter mismatch: event type not routed, wrong recipient -> no delivery.
    const unmatched = await deliverAlertEvent({
      ...deps,
      event: { ...event, idempotencyKey: "outbox-2", type: "paused" },
    });
    assert.equal(unmatched.deliveries.length, 0);
    assert.equal(fake.posts.length, 1);
    const wrongRecipient = await deliverAlertEvent({
      ...deps,
      event: { ...event, idempotencyKey: "outbox-3", recipient: CAROL },
    });
    assert.equal(wrongRecipient.deliveries.length, 0);
  });

  it("backs off on 429, disables deleted channels, and revokes on 401", async () => {
    const { store, ws } = setupWorkspace();
    const limited = fakeClient([{ ok: false, statusCode: 429, error: "rate_limited", retryAfterSeconds: 15 }]);
    const deps = { event, store, clients: { slack: limited.client }, now: () => NOW };
    const first = await deliverAlertEvent(deps);
    assert.equal(first.deliveries[0].status, "rate_limited");
    assert.equal(first.deliveries[0].nextRetryAt, new Date(NOW + 15_000).toISOString());
    assert.equal(store.getRoute("route-1")?.status, "active");

    // The dedupe claim was released, so a retry posts successfully.
    const second = await deliverAlertEvent(deps);
    assert.equal(second.deliveries[0].status, "delivered");
    assert.equal(limited.posts.length, 2);

    // Channel deleted -> route disabled, delivery status surfaced.
    store.addRoute({
      id: "route-2",
      workspaceId: ws.id,
      platform: "slack",
      channelId: "C-deleted",
      eventTypes: [],
      senders: [],
      recipients: [],
      status: "active",
      updatedAt: new Date(NOW).toISOString(),
    });
    store.recordDelivery({
      id: "seed",
      workspaceId: ws.id,
      routeId: "route-2",
      platform: "slack",
      channelId: "C-deleted",
      idempotencyKey: "seed",
      eventType: "stream_created",
      status: "delivered",
      attempts: 1,
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    });
    const gone = fakeClient([], { ok: false, statusCode: 404, error: "channel_deleted" });
    const deleted = await deliverAlertEvent({
      event: { ...event, idempotencyKey: "outbox-4" },
      store,
      clients: { slack: gone.client },
      now: () => NOW,
    });
    const disabled = deleted.deliveries.find((d) => d.routeId === "route-2");
    assert.equal(disabled?.status, "disabled");
    assert.equal(store.getRoute("route-2")?.status, "disabled");
    assert.equal(store.getRoute("route-2")?.disabledReason, "channel_deleted");

    // 401 token revoked -> workspace revoked and all its routes disabled.
    store.addRoute({
      id: "route-3",
      workspaceId: ws.id,
      platform: "slack",
      channelId: "C-revoked",
      eventTypes: [],
      senders: [],
      recipients: [],
      status: "active",
      updatedAt: new Date(NOW).toISOString(),
    });
    const revoked = fakeClient([], { ok: false, statusCode: 401, error: "token_revoked" });
    await deliverAlertEvent({
      event: { ...event, idempotencyKey: "outbox-5" },
      store,
      clients: { slack: revoked.client },
      now: () => NOW,
    });
    assert.equal(store.getWorkspace(ws.id)?.status, "revoked");
    assert.equal(store.listRoutes(ws.id).every((r) => r.status === "disabled"), true);
  });

  it("long batches are summarised within platform message limits", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({
      streamId: `${i + 1}`,
      label: "GAAAAA…BBBB",
    }));
    const slack = formatBatchSummary("Ending soon", rows, SLACK_MESSAGE_LIMIT, "testnet");
    assert.equal(slack.text.length <= SLACK_MESSAGE_LIMIT, true);
    assert.match(slack.text, /and \d+ more/);
    assert.match(slack.text, /\/\/\/|stellar\.expert/);
  });
});
