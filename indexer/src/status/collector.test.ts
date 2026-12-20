import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import Database from "better-sqlite3";

import { StoreStatusCollector } from "./collector.js";
import type { ComponentHealthInput } from "./model.js";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");

function eventsDb(ledgerClosedAt: string | null): Database.Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE events (id INTEGER PRIMARY KEY, ledger INTEGER, ledger_closed_at TEXT)");
  if (ledgerClosedAt) {
    db.prepare("INSERT INTO events (ledger, ledger_closed_at) VALUES (?, ?)").run(100, ledgerClosedAt);
  }
  return db;
}

function byComponent(inputs: ComponentHealthInput[]): Record<string, ComponentHealthInput> {
  return Object.fromEntries(inputs.map((i) => [i.component, i]));
}

describe("status store collector", () => {
  it("collects indexer lag, API latency, webhook health, RPC health and frontend probe", async () => {
    const closedAt = new Date(NOW - 45_000).toISOString();
    const db = eventsDb(closedAt);
    let tick = NOW;
    const collector = new StoreStatusCollector({
      db,
      outboxStats: () => ({ depth: { pending: 0, dead: 0 } }),
      listWebhookDeliveries: () => [
        { status: "delivered" },
        { status: "delivered" },
        { status: "delivered" },
        { status: "dead_letter" },
        { status: "pending" },
      ],
      rpcHealth: () => [{ healthy: true, lagSeconds: 0 }, { healthy: false, lagSeconds: 10 }],
      rpcLatencyMs: () => 210.4,
      frontendProbe: async () => ({ ok: true, latencyMs: 80 }),
      now: () => tick,
    });
    const result = byComponent(await collector.collect(NOW));
    assert.equal(result.indexer.ok, true);
    assert.equal(result.indexer.ledgerLagSeconds, 45);
    assert.equal(result.indexer.lastProcessedAt, closedAt);
    assert.equal(result.api.ok, true);
    assert.equal(result.webhook_delivery.webhookFailureRate, 0.2);
    assert.equal(result.webhook_delivery.webhookPending, 1);
    assert.equal(result.rpc_upstream.ok, true);
    assert.equal(result.rpc_upstream.latencyMs, 210);
    assert.equal(result.rpc_upstream.message, "1/2 endpoints healthy");
    assert.equal(result.frontend.ok, true);
    assert.equal(result.frontend.latencyMs, 80);
    db.close();
  });

  it("reports indexer outage when its database query fails and marks frontend failures", async () => {
    const db = new Database(":memory:"); // no events table -> query fails
    const collector = new StoreStatusCollector({
      db,
      outboxStats: () => ({ depth: { pending: 0, dead: 0 } }),
      listWebhookDeliveries: () => [],
      rpcHealth: () => [],
      frontendProbe: async () => {
        throw new Error("offline");
      },
      now: () => NOW,
    });
    const result = byComponent(await collector.collect(NOW));
    assert.equal(result.indexer.ok, false);
    assert.match(result.indexer.message ?? "", /database unavailable/);
    assert.equal(result.frontend.ok, false);
    assert.equal(result.rpc_upstream.ok, true);
    assert.match(result.rpc_upstream.message ?? "", /no RPC samples/);
    db.close();
  });

  it("probes a configured frontend URL with HTTP status semantics", async () => {
    const db = eventsDb(null);
    let status = 200;
    let tick = NOW;
    const collector = new StoreStatusCollector({
      db,
      outboxStats: () => ({ depth: { pending: 0, dead: 0 } }),
      listWebhookDeliveries: () => [],
      frontendUrl: "https://status-frontend.example.test/",
      fetchImpl: async () => new Response(null, { status }),
      now: () => {
        tick += 25;
        return tick;
      },
    });
    const ok = byComponent(await collector.collect(NOW));
    assert.equal(ok.frontend.ok, true);
    status = 503;
    const down = byComponent(await collector.collect(NOW));
    assert.equal(down.frontend.ok, false);
    assert.equal(down.frontend.message, "HTTP 503");
    db.close();
  });
});
