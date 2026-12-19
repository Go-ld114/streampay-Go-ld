import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StreamStore } from "../../store.js";
import { SecretCipher } from "../../webhooks/secrets.js";
import { SlackClient, type FetchLike } from "./clients.js";
import { dedupeKey } from "./delivery.js";
import { SqliteChatStore } from "./store.js";
import { wireChatAlertDelivery } from "./wiring.js";
import type { DecodedEvent } from "../../types.js";
import type { ChatChannelRoute, ChatWorkspace } from "./types.js";

const ALICE = "G" + "A".repeat(55);
const BOB = "G" + "B".repeat(55);
const WORKSPACE_ID = "slack-T1";
const ROUTE_ID = "route-1";

function createdEvent(id: string, streamId: string, ledger: number): DecodedEvent {
  return {
    id,
    pagingToken: String(ledger),
    ledger,
    ledgerClosedAt: `2026-10-17T12:${String(ledger % 60).padStart(2, "0")}:00Z`,
    contractId: "C123",
    name: "stream_created",
    streamId,
    data: {
      sender: ALICE,
      recipient: BOB,
      token: "USDC",
      deposit: "500000",
      start_time: "1000",
      end_time: "2000",
      cancelable: true,
    },
  };
}

function recordingSlackClient(requests: { url: string; body: string; authorization?: string }[]): SlackClient {
  const fetchImpl: FetchLike = async (url, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({
      url: String(url),
      body: String(init?.body ?? ""),
      authorization: headers.authorization,
    });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return new SlackClient({
    clientId: "slack-client-id",
    clientSecret: "slack-client-secret",
    redirectUri: "https://indexer.example.test/api/integrations/slack/callback",
    fetchImpl,
  });
}

function seedWorkspaceAndRoute(store: SqliteChatStore): void {
  const nowIso = "2026-10-17T12:00:00.000Z";
  const workspace: ChatWorkspace = {
    id: WORKSPACE_ID,
    platform: "slack",
    externalId: "T1",
    name: "Acme Payroll",
    showAmounts: false,
    linkedAddresses: [ALICE, BOB],
    network: "testnet",
    status: "active",
    installedAt: nowIso,
    updatedAt: nowIso,
    accessToken: "xoxb-integration-token",
  };
  store.upsertWorkspace(workspace);
  const route: ChatChannelRoute = {
    id: ROUTE_ID,
    workspaceId: WORKSPACE_ID,
    platform: "slack",
    channelId: "C-alerts",
    eventTypes: ["stream_created"],
    senders: [],
    recipients: [],
    status: "active",
    updatedAt: nowIso,
  };
  store.addRoute(route);
}

describe("chat alert delivery integration (event -> store listener -> Slack client -> dedupe)", () => {
  it("delivers a stream_created event once and dedupes the same event after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "streampay-chat-alert-"));
    const dbPath = join(dir, "indexer.sqlite");
    const requests: { url: string; body: string; authorization?: string }[] = [];
    const errors: string[] = [];
    try {
      // ── Run 1: first indexer process on this database ────────────────────
      const store1 = new StreamStore(dbPath);
      const cipher = SecretCipher.fromPassphrase("chat-integration-secret");
      const chat1 = new SqliteChatStore(store1.db, { cipher });
      seedWorkspaceAndRoute(chat1);
      const wiring1 = wireChatAlertDelivery(store1, {
        chatStore: chat1,
        clients: { slack: recordingSlackClient(requests) },
        onError: (message, error) => errors.push(`${message} ${String(error)}`),
      });

      const event = createdEvent("evt-100-create", "42", 200);
      store1.ingest(event);
      await wiring1.flush();

      assert.equal(errors.length, 0, errors.join("; "));
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "https://slack.com/api/chat.postMessage");
      assert.equal(requests[0].authorization, "Bearer xoxb-integration-token");
      const posted = JSON.parse(requests[0].body) as { channel: string; text: string; mrkdwn: boolean };
      assert.equal(posted.channel, "C-alerts");
      assert.equal(posted.mrkdwn, true);
      assert.match(posted.text, /Stream created/);
      assert.match(posted.text, /stream 42/);
      assert.match(posted.text, /GAAAAA…AAAA/); // addresses truncated
      assert.equal(posted.text.includes(ALICE), false);
      assert.equal(posted.text.includes(BOB), false);
      assert.equal(posted.text.includes("500000"), false); // amounts hidden by default
      assert.match(posted.text, /Event event:evt-100-create/);

      const deliveries1 = chat1.listDeliveries(WORKSPACE_ID);
      assert.equal(deliveries1.length, 1);
      assert.equal(deliveries1[0].status, "delivered");
      assert.equal(deliveries1[0].idempotencyKey, "event:evt-100-create");
      assert.equal(deliveries1[0].channelId, "C-alerts");

      wiring1.dispose();
      store1.db.close();

      // ── Run 2: new indexer process reopening the same SQLite database ────
      const store2 = new StreamStore(dbPath);
      const chat2 = new SqliteChatStore(store2.db, { cipher });
      // Workspace credentials and routes persisted and decrypt after restart.
      assert.equal(chat2.getWorkspace(WORKSPACE_ID)?.accessToken, "xoxb-integration-token");
      assert.equal(chat2.listRoutes(WORKSPACE_ID).length, 1);
      const wiring2 = wireChatAlertDelivery(store2, {
        chatStore: chat2,
        clients: { slack: recordingSlackClient(requests) },
        onError: (message, error) => errors.push(`${message} ${String(error)}`),
      });

      // The same event is emitted again after the restart (paging-token
      // replay / outbox replay). The listener runs, but the persisted dedupe
      // claim from run 1 stops a second Slack post.
      store2.emit("event", event, store2.getStream("42"));
      await wiring2.flush();

      assert.equal(errors.length, 0, errors.join("; "));
      assert.equal(requests.length, 1, "replayed event after restart must not post again");
      assert.equal(chat2.listDeliveries(WORKSPACE_ID).length, 1, "no new delivery row for the replay");
      // The handler result for the same event reports the persisted dedupe claim.
      const replayResult = await wiring2.handleEvent(event, store2.getStream("42"));
      assert.equal(replayResult?.deliveries.length, 1);
      assert.equal(replayResult?.deliveries[0].status, "deduped");
      assert.equal(replayResult?.deliveries[0].idempotencyKey, "event:evt-100-create");
      assert.equal(replayResult?.deliveries[0].error, "already delivered");
      assert.equal(requests.length, 1);
      assert.equal(
        chat2.claim(dedupeKey(WORKSPACE_ID, ROUTE_ID, "event:evt-100-create")),
        false,
        "dedupe key must still be claimed from the first run",
      );

      // A genuinely new event in run 2 is still delivered exactly once.
      const secondEvent = createdEvent("evt-101-create", "43", 201);
      store2.ingest(secondEvent);
      await wiring2.flush();

      assert.equal(requests.length, 2);
      const secondPost = JSON.parse(requests[1].body) as { text: string };
      assert.match(secondPost.text, /stream 43/);
      const deliveries3 = chat2.listDeliveries(WORKSPACE_ID);
      assert.equal(deliveries3.length, 2);
      assert.equal(deliveries3.every((d) => d.status === "delivered"), true);
      assert.deepEqual(
        deliveries3.map((d) => d.idempotencyKey).sort(),
        ["event:evt-100-create", "event:evt-101-create"],
      );

      // Re-emitting the second event is also deduped.
      store2.emit("event", secondEvent, store2.getStream("43"));
      await wiring2.flush();
      assert.equal(requests.length, 2);
      assert.equal(chat2.listDeliveries(WORKSPACE_ID).length, 2);

      wiring2.dispose();
      store2.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores events that do not map to an alert and routes only matching filters", async () => {
    const dir = mkdtempSync(join(tmpdir(), "streampay-chat-alert-"));
    const dbPath = join(dir, "indexer.sqlite");
    const requests: { url: string; body: string }[] = [];
    const errors: string[] = [];
    try {
      const store = new StreamStore(dbPath);
      const chat = new SqliteChatStore(store.db, { cipher: SecretCipher.fromPassphrase("chat-integration-secret") });
      seedWorkspaceAndRoute(chat);
      // A second route for a different channel that only matches cancelled events.
      chat.addRoute({
        id: "route-2",
        workspaceId: WORKSPACE_ID,
        platform: "slack",
        channelId: "C-cancelled",
        eventTypes: ["cancelled"],
        senders: [],
        recipients: [],
        status: "active",
        updatedAt: "2026-10-17T12:00:00.000Z",
      });
      const wiring = wireChatAlertDelivery(store, {
        chatStore: chat,
        clients: { slack: recordingSlackClient(requests) },
        onError: (message, error) => errors.push(`${message} ${String(error)}`),
      });

      // Non-alert admin event: mapped to null, nothing posted.
      store.ingest({
        id: "evt-200-governance",
        pagingToken: "200",
        ledger: 200,
        ledgerClosedAt: "2026-10-17T12:00:00Z",
        contractId: "C123",
        name: "ownership_accepted",
        streamId: null,
        data: {},
      });
      // stream_created matches route-1 only, not route-2.
      store.ingest(createdEvent("evt-201-create", "77", 201));
      await wiring.flush();

      assert.equal(errors.length, 0, errors.join("; "));
      assert.equal(requests.length, 1);
      assert.equal((JSON.parse(requests[0].body) as { channel: string }).channel, "C-alerts");
      assert.equal(chat.listDeliveries(WORKSPACE_ID).length, 1);
      assert.equal(chat.listDeliveries(WORKSPACE_ID)[0].routeId, ROUTE_ID);

      wiring.dispose();
      store.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
