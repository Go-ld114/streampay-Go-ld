import { describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { createHmac } from "node:crypto";
import Database from "better-sqlite3";

import {
  ProductionStatusNotifier,
  productionStatusNotifierFromEnv,
  type StatusFetchLike,
} from "./notifier.js";
import { StatusService } from "./service.js";

const NOW = Date.parse("2026-02-01T10:00:00.000Z");

describe("production status notifier", () => {
  it("sends email through the configured HTTP API and throws when unconfigured", async () => {
    const unconfigured = new ProductionStatusNotifier({ fetchImpl: async () => new Response("ok") });
    await assert.rejects(
      unconfigured.sendEmail({
        to: "ops@example.com",
        subject: "subject",
        text: "message",
        updateId: "upd-1",
        deliveryId: "ntf-1",
      }),
      /not configured/,
    );

    const calls: { url: string; init: RequestInit }[] = [];
    let status = 200;
    const notifier = new ProductionStatusNotifier({
      emailApiUrl: "https://mail.example.test/emails",
      emailApiKey: "mail-key",
      emailFrom: "StreamPay Status <status@example.test>",
      fetchImpl: async (url, init) => {
        calls.push({ url, init: init ?? {} });
        return new Response("{}", { status });
      },
    });
    await notifier.sendEmail({
      to: "ops@example.com",
      subject: "[StreamPay status] RPC incident: investigating",
      text: "We are looking into it",
      updateId: "upd-1",
      deliveryId: "ntf-1",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://mail.example.test/emails");
    assert.equal((calls[0].init.headers as Record<string, string>).authorization, "Bearer mail-key");
    const body = JSON.parse(String(calls[0].init.body)) as {
      from: string;
      to: string[];
      subject: string;
      text: string;
    };
    assert.equal(body.from, "StreamPay Status <status@example.test>");
    assert.deepEqual(body.to, ["ops@example.com"]);
    assert.match(body.subject, /RPC incident/);
    assert.match(body.text, /looking into it/);
    assert.match(body.text, /upd-1/);

    status = 422;
    await assert.rejects(
      notifier.sendEmail({
        to: "ops@example.com",
        subject: "s",
        text: "t",
        updateId: "upd-2",
        deliveryId: "ntf-2",
      }),
      /HTTP 422/,
    );
  });

  it("validates webhook URLs with SSRF protection, signs headers and fails on non-2xx", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let status = 204;
    let validateResult: { safe: boolean; reason?: string } = { safe: true };
    const notifier = new ProductionStatusNotifier({
      fetchImpl: async (url, init) => {
        calls.push({ url, init: init ?? {} });
        return new Response(null, { status });
      },
      validateWebhookUrl: async () => validateResult,
    });
    const body = JSON.stringify({ type: "incident_update", updateId: "upd-9", status: "resolved" });
    const signature = `sha256=${createHmac("sha256", "hook-secret").update(body).digest("hex")}`;
    const headers = {
      "content-type": "application/json",
      "x-streampay-signature": signature,
      "x-streampay-update-id": "upd-9",
      "x-streampay-delivery-id": "ntf-9",
    };
    await notifier.sendWebhook({ url: "https://hooks.example.test/status", body, headers });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://hooks.example.test/status");
    assert.equal(calls[0].init.body, body);
    assert.deepEqual(calls[0].init.headers, { ...headers, "user-agent": "StreamPay-Status/1.0" });

    status = 503;
    await assert.rejects(
      notifier.sendWebhook({ url: "https://hooks.example.test/status", body, headers }),
      /HTTP 503/,
    );

    validateResult = { safe: false, reason: "private address" };
    const countBefore = calls.length;
    await assert.rejects(
      notifier.sendWebhook({ url: "https://internal.example.test/status", body, headers }),
      /private address/,
    );
    assert.equal(calls.length, countBefore);
  });

  it("reads configuration from the environment", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl: StatusFetchLike = async (url, init) => {
      calls.push({ url, init: init ?? {} });
      return new Response("{}", { status: 200 });
    };
    const notifier = productionStatusNotifierFromEnv(
      {
        STATUS_EMAIL_API_KEY: "env-key",
        STATUS_EMAIL_FROM: "status@example.test",
        STATUS_EMAIL_API_URL: "https://mail.example.test/send",
      },
      fetchImpl,
    );
    await notifier.sendEmail({
      to: "user@example.test",
      subject: "s",
      text: "t",
      updateId: "upd-env",
      deliveryId: "ntf-env",
    });
    assert.equal(calls[0].url, "https://mail.example.test/send");
    assert.equal((calls[0].init.headers as Record<string, string>).authorization, "Bearer env-key");

    const fallback = productionStatusNotifierFromEnv({}, fetchImpl);
    await assert.rejects(
      fallback.sendEmail({ to: "u@example.test", subject: "s", text: "t", updateId: "u", deliveryId: "d" }),
      /not configured/,
    );
  });

  it("drains queued incident notifications in order through the production notifier after outage", async () => {
    const db = new Database(":memory:");
    let fail = true;
    const sent: string[] = [];
    const notifier = new ProductionStatusNotifier({
      emailApiUrl: "https://mail.example.test/send",
      emailApiKey: "key",
      emailFrom: "status@example.test",
      fetchImpl: async (url, init) => {
        if (fail) throw new Error("network down");
        const body = JSON.parse(String(init?.body ?? "{}")) as { text?: string; headers?: Record<string, string> };
        sent.push(`${url}:${body.headers?.["X-StreamPay-Update-Id"]}`);
        return new Response("{}", { status: 200 });
      },
    });
    const service = new StatusService(db, {
      collector: { collect: async () => [] },
      notifier,
      now: () => NOW,
      adminToken: "admin",
    });
    const sub = service.subscribe({ kind: "email", target: "ops@example.com" });
    assert.equal(service.confirmSubscription(sub.confirmToken), true);
    const headers = { authorization: "Bearer admin" };
    const opened = service.handleAdminCreateIncident(
      { title: "Outage", impact: "major", componentIds: ["api"], message: "First" },
      headers,
    );
    const incident = JSON.parse(opened.body) as { id: string; updates: { id: string }[] };
    service.handleAdminUpdateIncident(incident.id, { status: "resolved", message: "Second" }, headers);

    const duringOutage = await service.flushNotifications();
    assert.equal(duringOutage.delivered, 0);
    assert.equal(duringOutage.pending, 2);

    fail = false;
    const recovered = await service.flushNotifications();
    assert.equal(recovered.delivered, 2);
    assert.equal(recovered.pending, 0);
    assert.equal(sent.length, 2);
    assert.match(sent[0], /First|upd-/);
    assert.notEqual(sent[0], sent[1]);
    db.close();
  });
});
