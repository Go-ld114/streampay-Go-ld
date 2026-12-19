import type Database from "better-sqlite3";

import type { ComponentHealthInput } from "./model.js";
import type { HealthCollector } from "./service.js";

export interface StatusCollectorDeps {
  db: Database.Database;
  outboxStats: () => { depth: { pending: number; dead: number } };
  listWebhookDeliveries: (limit: number) => Array<{ status: string }>;
  rpcHealth?: () => Array<{ healthy: boolean; lagSeconds: number }>;
  rpcLatencyMs?: () => number;
  frontendProbe?: () => Promise<{ ok: boolean; latencyMs?: number; message?: string }>;
  frontendUrl?: string;
  now?: () => number;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
}

/**
 * Health collector for the status service. It reads only aggregate data:
 * indexer ledger projection timestamps, webhook delivery outcomes, outbox
 * depth, RPC endpoint health, and an optional frontend HTTP probe. It never
 * reads tenant, address or amount columns.
 */
export class StoreStatusCollector implements HealthCollector {
  private readonly now: () => number;

  constructor(private readonly deps: StatusCollectorDeps) {
    this.now = deps.now ?? Date.now;
  }

  private async frontendHealth(checkedAt: string): Promise<ComponentHealthInput> {
    const url = this.deps.frontendUrl;
    if (this.deps.frontendProbe) {
      try {
        const probe = await this.deps.frontendProbe();
        return {
          component: "frontend",
          ok: probe.ok,
          checkedAt,
          ...(probe.latencyMs !== undefined ? { latencyMs: probe.latencyMs } : {}),
          ...(probe.message ? { message: probe.message } : {}),
        };
      } catch {
        return { component: "frontend", ok: false, checkedAt, message: "frontend probe failed" };
      }
    }
    if (!url) {
      return { component: "frontend", ok: true, checkedAt, message: "frontend probe not configured" };
    }
    const started = this.now();
    try {
      const response = await (this.deps.fetchImpl ?? fetch)(url, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel().catch(() => undefined);
      return {
        component: "frontend",
        ok: response.status >= 200 && response.status < 500,
        checkedAt,
        latencyMs: Math.max(0, this.now() - started),
        ...(response.status >= 500 ? { message: `HTTP ${response.status}` } : {}),
      };
    } catch {
      return { component: "frontend", ok: false, checkedAt, message: "frontend probe failed" };
    }
  }

  async collect(nowMs: number): Promise<ComponentHealthInput[]> {
    const checkedAt = new Date(nowMs).toISOString();
    const inputs: ComponentHealthInput[] = [];

    // Indexer freshness: last journalled event ledger close time and lag.
    try {
      const row = this.deps.db
        .prepare("SELECT ledger_closed_at FROM events ORDER BY ledger DESC LIMIT 1")
        .get() as { ledger_closed_at: string | null } | undefined;
      const last = row?.ledger_closed_at ?? undefined;
      const lastMs = last ? Date.parse(last) : NaN;
      const lagSeconds = Number.isFinite(lastMs) ? Math.max(0, Math.round((nowMs - lastMs) / 1000)) : 0;
      inputs.push({
        component: "indexer",
        ok: true,
        checkedAt,
        ledgerLagSeconds: lagSeconds,
        ...(last ? { lastProcessedAt: new Date(lastMs).toISOString() } : {}),
      });
    } catch {
      inputs.push({ component: "indexer", ok: false, checkedAt, message: "indexer database unavailable" });
    }

    // API health: a cheap database round trip measures responsiveness.
    try {
      const started = this.now();
      this.deps.db.prepare("SELECT 1").get();
      inputs.push({
        component: "api",
        ok: true,
        checkedAt,
        latencyMs: Math.max(0, this.now() - started),
      });
    } catch {
      inputs.push({ component: "api", ok: false, checkedAt, message: "indexer API unavailable" });
    }

    // Webhook delivery health from recent delivery outcomes (aggregate only).
    try {
      const deliveries = this.deps.listWebhookDeliveries(200);
      const failed = deliveries.filter((d) => d.status === "failed" || d.status === "dead_letter").length;
      const pending = deliveries.filter((d) => d.status === "pending").length;
      inputs.push({
        component: "webhook_delivery",
        ok: true,
        checkedAt,
        webhookFailureRate: deliveries.length > 0 ? Number((failed / deliveries.length).toFixed(4)) : 0,
        webhookPending: pending,
      });
    } catch {
      inputs.push({ component: "webhook_delivery", ok: false, checkedAt, message: "webhook delivery stats unavailable" });
    }

    // RPC upstream health from the shared RPC manager.
    try {
      const health = this.deps.rpcHealth?.() ?? [];
      const healthy = health.filter((h) => h.healthy).length;
      const latencyMs = this.deps.rpcLatencyMs ? Math.max(0, Math.round(this.deps.rpcLatencyMs())) : 0;
      inputs.push({
        component: "rpc_upstream",
        ok: health.length === 0 || healthy > 0,
        checkedAt,
        latencyMs,
        message: health.length === 0 ? "no RPC samples yet" : `${healthy}/${health.length} endpoints healthy`,
      });
    } catch {
      inputs.push({ component: "rpc_upstream", ok: false, checkedAt, message: "RPC health unavailable" });
    }

    inputs.push(await this.frontendHealth(checkedAt));
    return inputs;
  }
}
