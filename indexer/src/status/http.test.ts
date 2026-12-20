import { after, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import * as http from "node:http";
import Database from "better-sqlite3";
import express from "express";

import { registerStatusRoutes } from "./http.js";
import { StatusService, type IncidentNotifier } from "./service.js";
import type { ComponentHealthInput } from "./model.js";

const NOW = Date.parse("2026-03-01T12:00:00.000Z");

function startApp(notifier?: IncidentNotifier): Promise<{ base: string; close: () => Promise<void>; db: Database.Database }> {
  const db = new Database(":memory:");
  const service = new StatusService(db, {
    collector: {
      collect: async (nowMs: number): Promise<ComponentHealthInput[]> => [
        { component: "indexer", ok: true, checkedAt: new Date(nowMs).toISOString() },
        { component: "api", ok: true, checkedAt: new Date(nowMs).toISOString() },
        { component: "webhook_delivery", ok: true, checkedAt: new Date(nowMs).toISOString() },
        { component: "rpc_upstream", ok: true, checkedAt: new Date(nowMs).toISOString() },
        { component: "frontend", ok: true, checkedAt: new Date(nowMs).toISOString() },
      ],
    },
    notifier,
    now: () => NOW,
    adminToken: "admin-secret",
    publicBaseUrl: "https://status.example.test",
  });
  const app = express();
  app.use(express.json());
  registerStatusRoutes(app, service);
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({
        base: `http://127.0.0.1:${address.port}`,
        db,
        close: () =>
          new Promise((done) => {
            server.close(() => {
              db.close();
              done();
            });
          }),
      });
    });
  });
}

describe("status routes mounted on the app", () => {
  const closers: (() => Promise<void>)[] = [];
  after(async () => {
    for (const close of closers) await close();
  });

  it("serves the public snapshot and the status page", async () => {
    const app = await startApp();
    closers.push(app.close);
    const status = await fetch(`${app.base}/api/status`);
    assert.equal(status.status, 200);
    assert.match(String(status.headers.get("cache-control")), /public/);
    const body = (await status.json()) as { overall: string; components: { id: string }[] };
    assert.equal(body.overall, "operational");
    assert.equal(body.components.length, 5);

    const page = await fetch(`${app.base}/status`);
    assert.equal(page.status, 200);
    assert.match(String(page.headers.get("content-type")), /text\/html/);
  });

  it("never returns subscription tokens to the caller", async () => {
    const sent: { to: string; text: string }[] = [];
    const app = await startApp({
      sendEmail: async (message) => {
        sent.push({ to: message.to, text: message.text });
      },
      sendWebhook: async () => undefined,
    });
    closers.push(app.close);
    const res = await fetch(`${app.base}/api/status/subscriptions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "email", target: "ops@example.com" }),
    });
    assert.equal(res.status, 202);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, "pending_confirmation");
    assert.equal(body.confirmToken, undefined);
    assert.equal(body.unsubscribeToken, undefined);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "ops@example.com");
    assert.match(sent[0].text, /https:\/\/status\.example\.test\/api\/status\/subscriptions\/confirm\?token=/);
  });

  it("requires the admin bearer token for incident routes", async () => {
    const app = await startApp();
    closers.push(app.close);
    const denied = await fetch(`${app.base}/api/admin/status/incidents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "t", impact: "minor", componentIds: ["api"], message: "m" }),
    });
    assert.equal(denied.status, 401);
    const allowed = await fetch(`${app.base}/api/admin/status/incidents`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer admin-secret" },
      body: JSON.stringify({ title: "t", impact: "minor", componentIds: ["api"], message: "m" }),
    });
    assert.equal(allowed.status, 201);
  });
});
