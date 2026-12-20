import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import * as http from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import Database from "better-sqlite3";

import { StreamStore } from "../../store.js";
import { SecretCipher } from "../../webhooks/secrets.js";
import { createApp } from "../../index.js";
import { registerChatRoutes, type ChatApiConfig } from "./api.js";
import { createDiscordClient, createSlackClient, type FetchLike } from "./clients.js";
import { createChatAlertListener } from "./events.js";
import { createStreamLookup } from "./lookup.js";
import { computeSlackSignature } from "./slack.js";
import { SqliteChatStore } from "./store.js";
import { SlidingWindowRateLimiter } from "./commands.js";
import type { ChatPlatformClient, ChatWorkspace, StreamLookup } from "./types.js";

const NOW = 1_800_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);
const ALICE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const BOB = "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBXAMPLE";

function fakeResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function fakeClient(platform: "slack" | "discord"): {
  client: ChatPlatformClient;
  posts: Array<{ workspaceId: string; channelId: string; text: string }>;
} {
  const posts: Array<{ workspaceId: string; channelId: string; text: string }> = [];
  const client: ChatPlatformClient = {
    async postMessage(input) {
      posts.push({ workspaceId: input.workspace.id, channelId: input.channelId, text: input.text });
      return { ok: true, statusCode: 200 };
    },
    async revokeToken() {},
    async exchangeCode({ code }) {
      return platform === "slack"
        ? { accessToken: "token-for-slack", externalId: "T123", name: "Acme Slack" }
        : { accessToken: "token-for-discord", externalId: "G456", name: "Acme Discord" };
    },
  };
  return { client, posts };
}

function request(
  baseUrl: string,
  pathname: string,
  method = "GET",
  payload?: string,
  contentType?: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string; json: any }> {
  return new Promise((resolve, reject) => {
    const url = new URL(baseUrl + pathname);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...headers,
          ...(payload === undefined
            ? {}
            : {
                ...(contentType ? { "content-type": contentType } : {}),
                "content-length": Buffer.byteLength(payload),
              }),
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => {
          let json: unknown;
          try {
            json = text.length > 0 ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function withServer(
  app: ReturnType<typeof createApp>,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("chat platform HTTP clients", () => {
  it("posts Slack messages and maps deleted channels and rate limits", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      calls.push({ url: String(input), init });
      if (String(input).includes("/chat.postMessage")) {
        return calls.length === 1
          ? fakeResponse(200, { ok: true, ts: "1" })
          : calls.length === 2
            ? fakeResponse(200, { ok: false, error: "channel_not_found" })
            : fakeResponse(200, { ok: false, error: "ratelimited", retry_after: 12 });
      }
      return fakeResponse(200, { ok: true });
    };
    const client = createSlackClient({ fetchImpl, apiBaseUrl: "https://slack.test/api" });
    const workspace: ChatWorkspace = {
      id: "slack-T123",
      platform: "slack",
      externalId: "T123",
      name: "Acme",
      showAmounts: false,
      linkedAddresses: [],
      network: "testnet",
      status: "active",
      installedAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      accessToken: "xoxb-secret",
    };
    const ok = await client.postMessage({ workspace, channelId: "C1", text: "hello" });
    assert.deepEqual(ok, { ok: true, statusCode: 200 });
    assert.equal(calls[0]?.url, "https://slack.test/api/chat.postMessage");
    assert.equal((calls[0]?.init?.headers as Record<string, string>).authorization, "Bearer xoxb-secret");
    assert.equal(calls[0]?.init?.body, JSON.stringify({ channel: "C1", text: "hello" }));

    const gone = await client.postMessage({ workspace, channelId: "C1", text: "hello" });
    assert.equal(gone.error, "channel_deleted");
    const limited = await client.postMessage({ workspace, channelId: "C1", text: "hello" });
    assert.equal(limited.error, "rate_limited");
    assert.equal(limited.retryAfterSeconds, 12);
  });

  it("posts Discord messages, maps failures and completes OAuth with a guild", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl: FetchLike = async (input, init) => {
      calls.push({ url: String(input), init });
      if (String(input).includes("/messages")) {
        return calls.length === 1
          ? fakeResponse(200, { id: "m1" })
          : calls.length === 2
            ? fakeResponse(404, { code: 10003, message: "Unknown Channel" })
            : fakeResponse(429, { retry_after: 3.5 });
      }
      if (String(input).endsWith("/oauth2/token")) {
        return fakeResponse(200, { access_token: "discord-access", guild: { id: "G456", name: "Acme Discord" } });
      }
      return fakeResponse(200, {});
    };
    const client = createDiscordClient({
      fetchImpl,
      apiBaseUrl: "https://discord.test/api/v10",
      clientId: "cid",
      clientSecret: "csecret",
    });
    const workspace: ChatWorkspace = {
      id: "discord-G456",
      platform: "discord",
      externalId: "G456",
      name: "Acme Discord",
      showAmounts: false,
      linkedAddresses: [],
      network: "testnet",
      status: "active",
      installedAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      accessToken: "bot-token",
    };
    const ok = await client.postMessage({ workspace, channelId: "123", text: "hello" });
    assert.deepEqual(ok, { ok: true, statusCode: 200 });
    assert.equal(calls[0]?.url, "https://discord.test/api/v10/channels/123/messages");
    assert.equal((calls[0]?.init?.headers as Record<string, string>).authorization, "Bot bot-token");

    const gone = await client.postMessage({ workspace, channelId: "123", text: "hello" });
    assert.equal(gone.error, "channel_deleted");
    const limited = await client.postMessage({ workspace, channelId: "123", text: "hello" });
    assert.equal(limited.error, "rate_limited");
    assert.equal(limited.retryAfterSeconds, 3.5);

    assert.ok(client.exchangeCode);
    const exchanged = await client.exchangeCode({ code: "code-discord", redirectUri: "https://example.test/cb" });
    assert.deepEqual(exchanged, { accessToken: "discord-access", externalId: "G456", name: "Acme Discord" });
  });
});

describe("chat routes wired into createApp", () => {
  function chatApp() {
    const store = new StreamStore(":memory:");
    const cipher = SecretCipher.fromPassphrase("test-chat-wiring");
    const chatStore = new SqliteChatStore(store.db, { cipher, now: () => NOW });
    const streams = new Map([
      [
        "1",
        {
          streamId: "1",
          sender: ALICE,
          recipient: BOB,
          token: "USDC",
          deposit: "500000",
          endedAt: NOW_SECONDS + 3 * 86_400,
          status: "Active",
        },
      ],
    ]);
    const lookup: StreamLookup = {
      async getStream(id) {
        return streams.get(id) ?? null;
      },
      async listStreamsForAddresses() {
        return [...streams.values()];
      },
    };
    const slack = fakeClient("slack");
    const discord = fakeClient("discord");
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const der = publicKey.export({ format: "der", type: "spki" }) as Buffer;
    const publicKeyHex = der.subarray(der.length - 32).toString("hex");
    const config: ChatApiConfig = {
      store: chatStore,
      lookup,
      stateSecret: "state-secret",
      appBaseUrl: "https://indexer.example.test",
      slack: {
        client: slack.client,
        clientId: "slack-client-id",
        clientSecret: "slack-client-secret",
        signingSecret: "slack-signing-secret",
      },
      discord: {
        client: discord.client,
        clientId: "discord-client-id",
        clientSecret: "discord-client-secret",
        publicKeyHex,
      },
      rateLimiter: new SlidingWindowRateLimiter(20, 60_000, () => NOW),
      now: () => NOW,
    };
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
      undefined,
      config,
    );
    return { app, store, chatStore, slack, discord, privateKey };
  }

  it("installs Slack through OAuth, configures a route, answers signed slash commands and never returns the token", async () => {
    const { app, chatStore, slack } = chatApp();
    await withServer(app, async (baseUrl) => {
      const install = await request(
        baseUrl,
        `/api/integrations/slack/install?linked_addresses=${ALICE}&network=testnet`,
      );
      assert.equal(install.status, 302);
      const location = new URL(String(install.headers.location));
      assert.equal(location.origin + location.pathname, "https://slack.com/oauth/v2/authorize");
      assert.equal(location.searchParams.get("client_id"), "slack-client-id");
      assert.equal(location.searchParams.get("redirect_uri"), "https://indexer.example.test/api/integrations/slack/oauth/callback");
      const state = location.searchParams.get("state");
      assert.ok(state);

      const callback = await request(
        baseUrl,
        `/api/integrations/slack/oauth/callback?code=code-slack&state=${encodeURIComponent(state!)}`,
      );
      assert.equal(callback.status, 200);
      assert.equal(callback.json.ok, true);
      assert.equal(callback.json.workspace.external_id, "T123");
      assert.equal(callback.json.workspace.linked_addresses[0], ALICE);
      assert.equal(callback.text.includes("token-for-slack"), false);
      assert.equal(chatStore.getWorkspace("slack-T123")?.accessToken, "token-for-slack");

      const created = await request(
        baseUrl,
        "/api/integrations/chat/routes",
        "POST",
        JSON.stringify({
          workspace_id: "slack-T123",
          channel_id: "C1",
          event_types: ["stream_created"],
        }),
        "application/json",
      );
      assert.equal(created.status, 201);
      assert.equal(created.json.route.platform, "slack");
      assert.equal(chatStore.listRoutes("slack-T123").length, 1);

      const body = new URLSearchParams({
        team_id: "T123",
        channel_id: "C1",
        user_id: "U1",
        command: "/streampay",
        text: "status 1",
        trigger_id: "t1",
      }).toString();
      const timestamp = String(NOW_SECONDS);
      const signature = computeSlackSignature("slack-signing-secret", timestamp, body);
      const interaction = await request(
        baseUrl,
        "/api/integrations/slack/interactions",
        "POST",
        body,
        "application/x-www-form-urlencoded",
        {
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": signature,
        },
      );
      assert.equal(interaction.status, 200);
      assert.equal(interaction.json.response_type, "ephemeral");
      assert.match(String(interaction.json.text), /Stream 1: Active/);

      const bad = await request(
        baseUrl,
        "/api/integrations/slack/interactions",
        "POST",
        body,
        "application/x-www-form-urlencoded",
        {
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": "v0=deadbeef",
        },
      );
      assert.equal(bad.status, 401);
    });
  });

  it("verifies Discord interactions against the raw JSON body", async () => {
    const { app, privateKey } = chatApp();
    const body = JSON.stringify({ type: 1 });
    const timestamp = String(NOW_SECONDS);
    const signature = sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");
    await withServer(app, async (baseUrl) => {
      const ping = await request(baseUrl, "/api/integrations/discord/interactions", "POST", body, "application/json", {
        "x-signature-ed25519": signature,
        "x-signature-timestamp": timestamp,
      });
      assert.equal(ping.status, 200);
      assert.deepEqual(ping.json, { type: 1 });
    });
  });

  it("delivers live stream events to matching chat routes using the event id as dedupe key", async () => {
    const db = new Database(":memory:");
    const store = new SqliteChatStore(db, {
      cipher: SecretCipher.fromPassphrase("test-chat-listener"),
      now: () => NOW,
    });
    const slack = fakeClient("slack");
    store.upsertWorkspace({
      id: "slack-T123",
      platform: "slack",
      externalId: "T123",
      name: "Acme",
      showAmounts: false,
      linkedAddresses: [ALICE],
      network: "testnet",
      status: "active",
      installedAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      accessToken: "xoxb-secret",
    });
    store.addRoute({
      id: "route-1",
      workspaceId: "slack-T123",
      platform: "slack",
      channelId: "C1",
      eventTypes: ["stream_created"],
      senders: [],
      recipients: [],
      status: "active",
      updatedAt: new Date(NOW).toISOString(),
    });
    const delivered = new Promise<void>((resolve) => {
      const listener = createChatAlertListener({
        store,
        clients: { slack: slack.client },
        streamStore: { getStream: () => undefined },
        now: () => NOW,
        onDelivery: (result) => {
          assert.equal(result.deliveries[0]?.status, "delivered");
          resolve();
        },
        onError: (error) => {
          throw error;
        },
      });
      listener({
        id: "ev-1",
        pagingToken: "p1",
        ledger: 100,
        ledgerClosedAt: new Date(NOW).toISOString(),
        contractId: "C1",
        name: "stream_created",
        streamId: "1",
        data: { sender: ALICE, recipient: BOB, token: "USDC", deposit: "500000" },
      });
    });
    await delivered;
    assert.equal(slack.posts.length, 1);
    assert.equal(slack.posts[0]?.channelId, "C1");
    assert.match(slack.posts[0]?.text ?? "", /Stream created/);
    assert.equal(store.listDeliveries("slack-T123")[0]?.status, "delivered");
  });
});

describe("chat route registration helpers", () => {
  it("rejects forged or expired OAuth state", async () => {
    const { signOAuthState, verifyOAuthState } = await import("./api.js");
    const state = signOAuthState(
      "secret",
      {
        platform: "slack",
        linkedAddresses: [ALICE],
        network: "testnet",
        redirectUri: "https://example.test/cb",
        nonce: "n1",
      },
      NOW,
    );
    assert.equal(verifyOAuthState("secret", state, NOW + 1000)?.platform, "slack");
    assert.equal(verifyOAuthState("wrong", state, NOW + 1000), null);
    assert.equal(verifyOAuthState("secret", `${state}x`, NOW + 1000), null);
    assert.equal(verifyOAuthState("secret", state, NOW + 20 * 60 * 1000), null);
  });

  it("exposes a read-only StreamLookup backed by the stream projection", async () => {
    const lookup = createStreamLookup({
      getStream: (id) => ({
        streamId: id,
        sender: ALICE,
        recipient: BOB,
        token: "USDC",
        deposit: "100",
        withdrawn: "0",
        startTime: "0",
        endTime: "3600",
        cancelable: true,
        status: "Active",
        lastLedger: 1,
        updatedAt: new Date(NOW).toISOString(),
      }),
      listAddress: () => [],
    });
    const view = await lookup.getStream("1");
    assert.equal(view?.endedAt, 3600);
    assert.equal(view?.deposit, "100");
  });

  it("registers routes on a plain express app", () => {
    const db = new Database(":memory:");
    const store = new SqliteChatStore(db, { cipher: SecretCipher.fromPassphrase("test-chat-register") });
    const expressApp = createApp(
      new StreamStore(":memory:"),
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
      undefined,
      {
        store,
        lookup: { getStream: async () => null, listStreamsForAddresses: async () => [] },
        stateSecret: "secret",
      },
    );
    const stack = (expressApp as unknown as { router?: { stack?: unknown[] } }).router?.stack ?? [];
    assert.ok(stack.length > 0);
    assert.ok(typeof registerChatRoutes === "function");
  });
});
