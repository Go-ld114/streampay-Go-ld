import { describe, it, before, after } from "node:test";
import { strict as assert } from "node:assert";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import type { AddressInfo } from "node:net";

import { createApp } from "../../index.js";
import { StreamStore } from "../../store.js";
import { StatusService } from "../../status/service.js";
import { SqliteChatStore } from "./store.js";
import { SecretCipher } from "../../webhooks/secrets.js";
import { SlackClient, DiscordClient } from "./clients.js";
import { createOAuthState } from "./http.js";
import type { ChatPlatformClient, StreamLookup } from "./types.js";

const ALICE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const NOW_SECONDS = Math.floor(Date.now() / 1000);

function fakeFetch(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  return async (input: string, init?: RequestInit): Promise<Response> => handler(String(input), init);
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("platform clients", () => {
  it("maps Slack postMessage success and failures to delivery statuses", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    let next: Response = jsonResponse({ ok: true });
    const client = new SlackClient({
      clientId: "cid",
      clientSecret: "csecret",
      redirectUri: "https://example.test/cb",
      fetchImpl: fakeFetch((url, init) => {
        calls.push({
          url,
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ""),
        });
        return next;
      }),
    });
    const workspace = {
      id: "slack-T1",
      platform: "slack" as const,
      externalId: "T1",
      name: "Acme",
      showAmounts: false,
      linkedAddresses: [],
      network: "testnet" as const,
      status: "active" as const,
      installedAt: "",
      updatedAt: "",
      accessToken: "xoxb-token",
    };
    assert.deepEqual(await client.postMessage({ workspace, channelId: "C1", text: "hello" }), {
      ok: true,
      statusCode: 200,
    });
    assert.equal(calls[0].url, "https://slack.com/api/chat.postMessage");
    assert.equal(calls[0].headers.authorization, "Bearer xoxb-token");
    const posted = JSON.parse(calls[0].body) as { channel: string; text: string };
    assert.equal(posted.channel, "C1");
    assert.equal(posted.text, "hello");

    next = jsonResponse({ ok: false, error: "channel_not_found" });
    const gone = await client.postMessage({ workspace, channelId: "C1", text: "x" });
    assert.equal(gone.error, "channel_deleted");

    next = jsonResponse({ ok: false, error: "invalid_auth" });
    const revoked = await client.postMessage({ workspace, channelId: "C1", text: "x" });
    assert.equal(revoked.error, "token_revoked");

    next = jsonResponse({ ok: false, error: "ratelimited" }, 429, { "retry-after": "12" });
    const limited = await client.postMessage({ workspace, channelId: "C1", text: "x" });
    assert.equal(limited.error, "rate_limited");
    assert.equal(limited.retryAfterSeconds, 12);
  });

  it("exchanges Slack and Discord OAuth codes and maps Discord REST failures", async () => {
    const slack = new SlackClient({
      clientId: "cid",
      clientSecret: "csecret",
      redirectUri: "https://example.test/cb",
      fetchImpl: fakeFetch((url) => {
        assert.match(url, /oauth\.v2\.access$/);
        return jsonResponse({ ok: true, access_token: "xoxb-new", team: { id: "T9", name: "Nine" } });
      }),
    });
    assert.deepEqual(await slack.exchangeCode({ code: "c", redirectUri: "https://example.test/cb" }), {
      accessToken: "xoxb-new",
      externalId: "T9",
      name: "Nine",
    });

    let lastInit: RequestInit | undefined;
    let next: Response = jsonResponse({ id: "msg" }, 200);
    const discord = new DiscordClient({
      clientId: "did",
      clientSecret: "dsecret",
      redirectUri: "https://example.test/cb",
      fetchImpl: fakeFetch((url, init) => {
        lastInit = init;
        if (url.endsWith("/oauth2/token")) {
          assert.match(String(init?.body), /grant_type=authorization_code/);
          return jsonResponse({ access_token: "discord-token", guild: { name: "Guild" } });
        }
        return next;
      }),
    });
    const exchanged = await discord.exchangeCode({
      code: "c",
      redirectUri: "https://example.test/cb",
      externalId: "G1",
    });
    assert.deepEqual(exchanged, { accessToken: "discord-token", externalId: "G1", name: "Guild" });

    const workspace = {
      id: "discord-G1",
      platform: "discord" as const,
      externalId: "G1",
      name: "Guild",
      showAmounts: false,
      linkedAddresses: [],
      network: "testnet" as const,
      status: "active" as const,
      installedAt: "",
      updatedAt: "",
      accessToken: "discord-token",
    };
    assert.deepEqual(await discord.postMessage({ workspace, channelId: "C1", text: "hi" }), {
      ok: true,
      statusCode: 200,
    });
    assert.equal((lastInit?.headers as Record<string, string>).authorization, "Bot discord-token");

    next = jsonResponse({ retry_after: 2.5 }, 429);
    assert.equal((await discord.postMessage({ workspace, channelId: "C1", text: "x" })).error, "rate_limited");
    next = jsonResponse({ message: "Unknown Channel" }, 404);
    assert.equal((await discord.postMessage({ workspace, channelId: "C1", text: "x" })).error, "channel_deleted");
    next = jsonResponse({ message: "Missing Access" }, 403);
    assert.equal((await discord.postMessage({ workspace, channelId: "C1", text: "x" })).error, "bot_removed");
    next = jsonResponse({ message: "Unauthorized" }, 401);
    assert.equal((await discord.postMessage({ workspace, channelId: "C1", text: "x" })).error, "token_revoked");
  });
});

describe("mounted chat routes and status routes", () => {
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base = "";
  let store: StreamStore;
  let chatStore: SqliteChatStore;
  let slackClient: ChatPlatformClient;
  let discordClient: ChatPlatformClient;
  let discordPrivateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  const revoked: string[] = [];

  const lookup: StreamLookup = {
    async getStream(id) {
      if (id !== "1") return null;
      return {
        streamId: "1",
        sender: ALICE,
        recipient: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBXAMPLE",
        token: "USDC",
        deposit: "500000",
        endedAt: NOW_SECONDS + 86_400,
        status: "Active",
      };
    },
    async listStreamsForAddresses() {
      return [];
    },
  };

  before(async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    discordPrivateKey = privateKey;
    const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const publicKeyHex = der.subarray(der.length - 32).toString("hex");

    store = new StreamStore(":memory:");
    chatStore = new SqliteChatStore(store.db, { cipher: SecretCipher.fromPassphrase("routes-test-secret") });
    slackClient = {
      async postMessage() {
        return { ok: true };
      },
      async revokeToken(ws) {
        revoked.push(ws.id);
      },
      async exchangeCode({ code }) {
        return { accessToken: `token-${code}`, externalId: "T1", name: "Acme Slack" };
      },
    };
    discordClient = {
      async postMessage() {
        return { ok: true };
      },
      async exchangeCode({ code, externalId }) {
        return { accessToken: `token-${code}`, externalId: externalId ?? "", name: "Acme Discord" };
      },
    };
    const statusService = new StatusService(store.db, {
      collector: {
        collect: async (nowMs) => {
          const checkedAt = new Date(nowMs).toISOString();
          return [
            { component: "indexer", ok: true, checkedAt, ledgerLagSeconds: 2 },
            { component: "api", ok: true, checkedAt, latencyMs: 10 },
            { component: "webhook_delivery", ok: true, checkedAt, webhookFailureRate: 0 },
            { component: "rpc_upstream", ok: true, checkedAt, latencyMs: 100 },
            { component: "frontend", ok: true, checkedAt },
          ];
        },
      },
      adminToken: "status-admin",
      snapshotTtlMs: 60_000,
      now: () => Date.parse("2026-01-15T12:00:00.000Z"),
    });
    const app = createApp(
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        store: chatStore,
        lookup,
        slack: {
          client: slackClient,
          signingSecret: "slack-signing-secret",
          clientId: "slack-client-id",
          redirectUri: "https://indexer.example.test/api/integrations/slack/callback",
        },
        discord: {
          client: discordClient,
          publicKeyHex,
          clientId: "discord-client-id",
          redirectUri: "https://indexer.example.test/api/integrations/discord/callback",
        },
        adminToken: "chat-admin",
        oauthStateSecret: "oauth-state-secret",
      },
      { service: statusService },
    );
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.db.close();
  });

  it("completes Slack install/callback, verifies slash commands, and uninstalls", async () => {
    const install = await fetch(`${base}/api/integrations/slack/install?linked_addresses=${ALICE}`, {
      redirect: "manual",
    });
    assert.equal(install.status, 302);
    const location = new URL(install.headers.get("location") ?? "");
    assert.equal(location.origin, "https://slack.com");
    assert.equal(location.searchParams.get("client_id"), "slack-client-id");
    const state = location.searchParams.get("state") ?? "";
    assert.ok(state.includes("."));

    const badState = await fetch(`${base}/api/integrations/slack/callback?code=abc&state=tampered`);
    assert.equal(badState.status, 400);

    const expired = createOAuthState("oauth-state-secret", {
      platform: "slack",
      linkedAddresses: [ALICE],
      nowMs: Date.now() - 20 * 60_000,
    });
    const expiredRes = await fetch(
      `${base}/api/integrations/slack/callback?code=abc&state=${encodeURIComponent(expired)}`,
    );
    assert.equal(expiredRes.status, 400);
    assert.equal(((await expiredRes.json()) as { error: string }).error, "expired_state");

    const callback = await fetch(
      `${base}/api/integrations/slack/callback?code=abc&state=${encodeURIComponent(state)}`,
    );
    assert.equal(callback.status, 200);
    const callbackBody = (await callback.json()) as { ok: boolean; workspace: Record<string, unknown> };
    assert.equal(callbackBody.ok, true);
    assert.equal(callbackBody.workspace.id, "slack-T1");
    assert.equal(callbackBody.workspace.access_token, undefined);
    assert.deepEqual(callbackBody.workspace.linked_addresses, [ALICE]);

    const body = new URLSearchParams({
      team_id: "T1",
      channel_id: "C1",
      user_id: "U1",
      command: "/streampay",
      text: "status 1",
      trigger_id: "trig",
    }).toString();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = `v0=${createHmac("sha256", "slack-signing-secret")
      .update(`v0:${timestamp}:${body}`)
      .digest("hex")}`;
    const interaction = await fetch(`${base}/api/integrations/slack/interactions`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body,
    });
    assert.equal(interaction.status, 200);
    const reply = (await interaction.json()) as { text: string };
    assert.match(reply.text, /Stream 1: Active/);

    const forged = await fetch(`${base}/api/integrations/slack/interactions`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": "v0=deadbeef",
      },
      body,
    });
    assert.equal(forged.status, 401);

    const denied = await fetch(`${base}/api/integrations/slack/uninstall`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ team_id: "T1" }),
    });
    assert.equal(denied.status, 401);

    const uninstall = await fetch(`${base}/api/integrations/slack/uninstall`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer chat-admin" },
      body: JSON.stringify({ team_id: "T1" }),
    });
    assert.equal(uninstall.status, 200);
    assert.equal(chatStore.getWorkspaceByExternal("slack", "T1")?.status, "revoked");
    assert.equal(chatStore.getWorkspaceByExternal("slack", "T1")?.accessToken, undefined);
    assert.deepEqual(revoked, ["slack-T1"]);

    const afterUninstall = await fetch(`${base}/api/integrations/slack/interactions`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
      },
      body,
    });
    assert.equal(afterUninstall.status, 409); // exact replay rejected before workspace lookup
  });

  it("completes Discord install/callback, verifies Ed25519 interactions, and uninstalls", async () => {
    const install = await fetch(
      `${base}/api/integrations/discord/install?guild_id=G1&linked_addresses=${ALICE}`,
      { redirect: "manual" },
    );
    assert.equal(install.status, 302);
    const location = new URL(install.headers.get("location") ?? "");
    assert.equal(location.origin, "https://discord.com");
    const state = location.searchParams.get("state") ?? "";
    assert.equal(location.searchParams.get("guild_id"), "G1");

    const missingGuild = await fetch(
      `${base}/api/integrations/discord/callback?code=code1&state=${encodeURIComponent(state)}`,
    );
    assert.equal(missingGuild.status, 400);

    const callback = await fetch(
      `${base}/api/integrations/discord/callback?code=code1&guild_id=G1&state=${encodeURIComponent(state)}`,
    );
    assert.equal(callback.status, 200);
    const callbackBody = (await callback.json()) as { ok: boolean; workspace: Record<string, unknown> };
    assert.equal(callbackBody.workspace.id, "discord-G1");

    const signRequest = (body: string, timestamp = String(Math.floor(Date.now() / 1000))) => ({
      body,
      headers: {
        "content-type": "application/json",
        "x-signature-ed25519": sign(null, Buffer.from(timestamp + body), discordPrivateKey).toString("hex"),
        "x-signature-timestamp": timestamp,
      },
    });
    const ping = signRequest(JSON.stringify({ type: 1 }));
    const pingRes = await fetch(`${base}/api/integrations/discord/interactions`, {
      method: "POST",
      headers: ping.headers,
      body: ping.body,
    });
    assert.equal(pingRes.status, 200);
    assert.deepEqual(await pingRes.json(), { type: 1 });

    const replay = await fetch(`${base}/api/integrations/discord/interactions`, {
      method: "POST",
      headers: ping.headers,
      body: ping.body,
    });
    assert.equal(replay.status, 409);

    const forged = signRequest(JSON.stringify({ type: 1 }));
    forged.headers["x-signature-ed25519"] = "00".repeat(64);
    const forgedRes = await fetch(`${base}/api/integrations/discord/interactions`, {
      method: "POST",
      headers: forged.headers,
      body: forged.body,
    });
    assert.equal(forgedRes.status, 401);

    const command = signRequest(
      JSON.stringify({
        type: 2,
        guild_id: "G1",
        member: { user: { id: "U1" } },
        data: {
          name: "streampay",
          options: [
            { name: "status", type: 1, options: [{ name: "stream", type: 3, value: "1" }] },
          ],
        },
      }),
    );
    const commandRes = await fetch(`${base}/api/integrations/discord/interactions`, {
      method: "POST",
      headers: command.headers,
      body: command.body,
    });
    assert.equal(commandRes.status, 200);
    const commandBody = (await commandRes.json()) as { type: number; data: { content: string } };
    assert.equal(commandBody.type, 4);
    assert.match(commandBody.data.content, /Stream 1: Active/);

    const uninstall = await fetch(`${base}/api/integrations/discord/uninstall`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer chat-admin" },
      body: JSON.stringify({ guild_id: "G1" }),
    });
    assert.equal(uninstall.status, 200);
    assert.equal(chatStore.getWorkspaceByExternal("discord", "G1")?.status, "revoked");
  });

  it("serves status API, status page, subscriptions and admin incidents through createApp", async () => {
    const status = await fetch(`${base}/api/status`);
    assert.equal(status.status, 200);
    assert.match(status.headers.get("cache-control") ?? "", /public, max-age=30/);
    assert.ok(status.headers.get("etag"));
    const payload = (await status.json()) as { overall: string; stale: boolean };
    assert.equal(payload.stale, false);
    assert.equal(payload.overall, "operational");

    const notModified = await fetch(`${base}/api/status`, {
      headers: { "if-none-match": status.headers.get("etag") ?? "" },
    });
    assert.equal(notModified.status, 304);

    const page = await fetch(`${base}/status`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<table>/);

    const subscribe = await fetch(`${base}/api/status/subscriptions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "email", target: "ops@example.com" }),
    });
    assert.equal(subscribe.status, 202);
    const sub = (await subscribe.json()) as { confirmToken: string; unsubscribeToken: string };
    const confirm = await fetch(
      `${base}/api/status/subscriptions/confirm?token=${encodeURIComponent(sub.confirmToken)}`,
    );
    assert.equal(confirm.status, 200);

    const denied = await fetch(`${base}/api/admin/status/incidents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "x", impact: "minor", componentIds: ["api"], message: "x" }),
    });
    assert.equal(denied.status, 401);

    const opened = await fetch(`${base}/api/admin/status/incidents`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer status-admin" },
      body: JSON.stringify({
        title: "API latency",
        impact: "minor",
        componentIds: ["api"],
        message: "Investigating",
      }),
    });
    assert.equal(opened.status, 201);
    const incident = (await opened.json()) as { id: string };

    const updated = await fetch(`${base}/api/admin/status/incidents/${incident.id}/updates`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer status-admin" },
      body: JSON.stringify({ status: "resolved", message: "Fixed" }),
    });
    assert.equal(updated.status, 200);

    const maintenance = await fetch(`${base}/api/admin/status/maintenance`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer status-admin" },
      body: JSON.stringify({
        title: "Upgrade",
        startsAt: "2026-01-15T13:00:00+01:00",
        endsAt: "2026-01-15T15:00:00+01:00",
        componentIds: ["indexer"],
        message: "Window",
      }),
    });
    assert.equal(maintenance.status, 201);

    const publicStatus = await fetch(`${base}/api/status`);
    const publicPayload = (await publicStatus.json()) as {
      incidents: { title: string; updates: { status: string }[] }[];
      maintenance: { title: string }[];
    };
    assert.equal(publicPayload.incidents[0].title, "API latency");
    assert.deepEqual(publicPayload.incidents[0].updates.map((u) => u.status), ["investigating", "resolved"]);
    assert.equal(publicPayload.maintenance[0].title, "Upgrade");

    const unsubscribe = await fetch(
      `${base}/api/status/subscriptions/unsubscribe?token=${encodeURIComponent(sub.unsubscribeToken)}`,
    );
    assert.equal(unsubscribe.status, 200);
  });
});
