import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type Database from "better-sqlite3";

import {
  COMPONENT_IDS,
  DEFAULT_THRESHOLDS,
  computeUptimeByComponent,
  deriveComponentState,
  normalizeTimestamp,
  renderStatusPageHtml,
  rollUpStates,
  statusEtag,
  type ComponentHealthInput,
  type ComponentId,
  type ComponentState,
  type ComponentStatus,
  type MaintenanceWindowInput,
  type ProbeSample,
  type PublicIncident,
  type PublicIncidentUpdate,
  type PublicStatusSnapshot,
  type StatusThresholds,
} from "./model.js";

export interface HealthCollector {
  collect(nowMs: number): Promise<ComponentHealthInput[]>;
}

export interface IncidentNotifier {
  sendEmail(message: {
    to: string;
    subject: string;
    text: string;
    updateId: string;
    deliveryId: string;
  }): Promise<void>;
  sendWebhook(message: {
    url: string;
    body: string;
    headers: Record<string, string>;
  }): Promise<void>;
}

export interface StatusServiceDeps {
  collector: HealthCollector;
  notifier?: IncidentNotifier;
  now?: () => number;
  thresholds?: Partial<StatusThresholds>;
  snapshotTtlMs?: number;
  retentionDays?: number;
  adminToken?: string;
  /** Public origin used to build confirmation and unsubscribe links. */
  publicBaseUrl?: string;
}

export interface HttpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface IncidentInput {
  title: string;
  impact: PublicIncident["impact"];
  componentIds: ComponentId[];
  message: string;
  status?: string;
}

export class RateLimiter {
  private readonly hits = new Map<string, number[]>();
  constructor(
    private readonly limit = 120,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}
  allow(key: string): boolean {
    const current = this.now();
    const recent = (this.hits.get(key) ?? []).filter((t) => t > current - this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(current);
    this.hits.set(key, recent);
    return true;
  }
}

function newId(prefix: string): string {
  return `${prefix}-${randomBytes(9).toString("hex")}`;
}

function newToken(): string {
  return randomBytes(24).toString("hex");
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export function signWebhookPayload(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;
}

const DDL = `
CREATE TABLE IF NOT EXISTS status_probes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  component TEXT NOT NULL,
  at_ms INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_status_probes_component_at ON status_probes(component, at_ms);

CREATE TABLE IF NOT EXISTS status_incidents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  impact TEXT NOT NULL,
  component_ids TEXT NOT NULL,
  is_maintenance INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  scheduled_start TEXT,
  scheduled_end TEXT
);

CREATE TABLE IF NOT EXISTS status_incident_updates (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  incident_id TEXT NOT NULL,
  status TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS status_subscriptions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  secret TEXT,
  confirmed INTEGER NOT NULL DEFAULT 0,
  confirm_token TEXT NOT NULL UNIQUE,
  unsubscribe_token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  confirmed_at TEXT
);

CREATE TABLE IF NOT EXISTS status_notification_queue (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  update_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE(update_id, subscription_id)
);

CREATE TABLE IF NOT EXISTS status_snapshot_cache (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL,
  etag TEXT NOT NULL,
  built_at_ms INTEGER NOT NULL
);
`;

interface SnapshotCacheEntry {
  snapshot: PublicStatusSnapshot;
  body: string;
  etag: string;
  builtAtMs: number;
}

/**
 * Public status service.
 *
 * The public payload contains only component states, aggregate health
 * metrics, uptime percentages, incidents and maintenance windows. It never
 * reads or emits tenant, address or amount data.
 */
export class StatusService {
  readonly thresholds: StatusThresholds;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly retentionDays: number;
  private readonly adminToken: string | undefined;
  private cache: SnapshotCacheEntry | null = null;

  constructor(
    private readonly db: Database.Database,
    private readonly deps: StatusServiceDeps,
  ) {
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(deps.thresholds ?? {}) };
    this.now = deps.now ?? Date.now;
    this.ttlMs = deps.snapshotTtlMs ?? 15_000;
    this.retentionDays = deps.retentionDays ?? 90;
    this.adminToken = deps.adminToken;
    this.db.exec(DDL);
    const row = this.db
      .prepare("SELECT body, etag, built_at_ms FROM status_snapshot_cache WHERE id = 1")
      .get() as { body: string; etag: string; built_at_ms: number } | undefined;
    if (row) {
      try {
        this.cache = {
          snapshot: JSON.parse(row.body) as PublicStatusSnapshot,
          body: row.body,
          etag: row.etag,
          builtAtMs: row.built_at_ms,
        };
      } catch {
        this.cache = null;
      }
    }
  }

  // ---------- probes + snapshot ----------

  recordProbe(probe: ProbeSample): void {
    this.db
      .prepare("INSERT INTO status_probes (component, at_ms, ok, state) VALUES (?, ?, ?, ?)")
      .run(probe.component, probe.atMs, probe.ok ? 1 : 0, probe.state ?? (probe.ok ? "operational" : "outage"));
  }

  private readProbes(nowMs: number): ProbeSample[] {
    const from = nowMs - 90 * 24 * 3600 * 1000;
    const rows = this.db
      .prepare("SELECT component, at_ms, ok, state FROM status_probes WHERE at_ms >= ? ORDER BY at_ms ASC")
      .all(from) as { component: string; at_ms: number; ok: number; state: string }[];
    return rows.map((r) => ({
      component: r.component as ComponentId,
      atMs: r.at_ms,
      ok: r.ok === 1,
      state: r.state as ComponentState,
    }));
  }

  /** Current maintenance windows (including future/scheduled, for display/exclusion). */
  maintenanceWindows(): MaintenanceWindowInput[] {
    const rows = this.db
      .prepare(
        "SELECT component_ids, scheduled_start, scheduled_end FROM status_incidents WHERE is_maintenance = 1 AND scheduled_end IS NOT NULL AND resolved_at IS NULL",
      )
      .all() as { component_ids: string; scheduled_start: string | null; scheduled_end: string | null }[];
    return rows
      .filter((r) => r.scheduled_start && r.scheduled_end)
      .map((r) => ({
        componentIds: JSON.parse(r.component_ids) as ComponentId[],
        startsAt: r.scheduled_start as string,
        endsAt: r.scheduled_end as string,
      }));
  }

  private buildComponentStatuses(
    inputs: ComponentHealthInput[],
    maintenance: MaintenanceWindowInput[],
    nowMs: number,
  ): ComponentStatus[] {
    const byId = new Map(inputs.map((input) => [input.component, input]));
    return COMPONENT_IDS.map((component) => {
      const input: ComponentHealthInput =
        byId.get(component) ??
        { component, ok: false, checkedAt: new Date(nowMs).toISOString(), message: "No health report" };
      const state = deriveComponentState(input, this.thresholds, nowMs, maintenance);
      this.recordProbe({
        component,
        atMs: nowMs,
        ok: input.ok && state !== "outage",
        state,
      });
      const metrics: ComponentStatus["metrics"] = {};
      if (input.ledgerLagSeconds !== undefined) metrics.ledgerLagSeconds = input.ledgerLagSeconds;
      if (input.lastProcessedAt !== undefined) metrics.lastProcessedAt = input.lastProcessedAt;
      if (input.latencyMs !== undefined) metrics.latencyMs = input.latencyMs;
      if (input.webhookFailureRate !== undefined) metrics.webhookFailureRate = input.webhookFailureRate;
      if (input.webhookPending !== undefined) metrics.webhookPending = input.webhookPending;
      return {
        id: component,
        state,
        lastCheckedAt: input.checkedAt,
        ...(input.message ? { message: input.message } : {}),
        metrics,
      };
    });
  }

  private buildSnapshot(
    inputs: ComponentHealthInput[],
    nowMs: number,
  ): { snapshot: PublicStatusSnapshot; body: string } {
    const maintenance = this.maintenanceWindows();
    const components = this.buildComponentStatuses(inputs, maintenance, nowMs);
    const probes = this.readProbes(nowMs);
    // Uptime excludes only maintenance windows that were active for a sample;
    // use the recorded window list, which includes past windows still visible.
    const uptime = computeUptimeByComponent(probes, nowMs, maintenance);
    const incidents = this.publicIncidents(nowMs);
    const snapshot: PublicStatusSnapshot = {
      generatedAt: new Date(nowMs).toISOString(),
      stale: false,
      lastSuccessfulAt: new Date(nowMs).toISOString(),
      overall: rollUpStates(components.map((c) => c.state)),
      components,
      uptime,
      incidents: incidents.filter((i) => !i.isMaintenance),
      maintenance: incidents.filter((i) => i.isMaintenance),
      thresholds: this.thresholds,
      methodology: {
        downDefinition:
          "Uptime is the share of probe samples that were up. A sample is down when its probe failed or its derived state was degraded or outage. Fixed UTC windows: 24h, 7d, 90d ending at generatedAt.",
        maintenance:
          "Samples inside a scheduled maintenance window are excluded from uptime numerator and denominator.",
        buckets: "UTC epoch milliseconds; windows are exact trailing durations (24h=86400s, 7d, 90d).",
        retentionDays: this.retentionDays,
      },
    };
    const body = JSON.stringify(snapshot);
    return { snapshot, body };
  }

  /**
   * Returns the current status snapshot, cached for `snapshotTtlMs` so public
   * polling never runs expensive queries per request. When collection fails,
   * the last-known snapshot is returned with `stale: true` and its original
   * `lastSuccessfulAt` timestamp.
   */
  async getStatus(): Promise<{
    snapshot: PublicStatusSnapshot;
    body: string;
    etag: string;
    cacheControl: string;
  }> {
    const nowMs = this.now();
    if (this.cache && nowMs - this.cache.builtAtMs < this.ttlMs) {
      return {
        snapshot: this.cache.snapshot,
        body: this.cache.body,
        etag: this.cache.etag,
        cacheControl: "public, max-age=30, stale-while-revalidate=60",
      };
    }
    try {
      const inputs = await this.deps.collector.collect(nowMs);
      const { snapshot, body } = this.buildSnapshot(inputs, nowMs);
      const etag = statusEtag(body);
      this.cache = { snapshot, body, etag, builtAtMs: nowMs };
      this.db
        .prepare(
          "INSERT INTO status_snapshot_cache (id, body, etag, built_at_ms) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body, etag = excluded.etag, built_at_ms = excluded.built_at_ms",
        )
        .run(body, etag, nowMs);
      return {
        snapshot,
        body,
        etag,
        cacheControl: "public, max-age=30, stale-while-revalidate=60",
      };
    } catch {
      const last = await this.lastKnown(nowMs);
      return {
        snapshot: last.snapshot,
        body: last.body,
        etag: last.etag,
        cacheControl: "public, max-age=5, stale-while-revalidate=30",
      };
    }
  }

  private lastKnownTimestamp(fallback: string): string {
    return this.cache ? this.cache.snapshot.lastSuccessfulAt : fallback;
  }

  private async lastKnown(nowMs: number): Promise<SnapshotCacheEntry> {
    if (this.cache) {
      const snapshot: PublicStatusSnapshot = {
        ...this.cache.snapshot,
        stale: true,
        generatedAt: new Date(nowMs).toISOString(),
        lastSuccessfulAt: new Date(this.cache.builtAtMs).toISOString(),
      };
      const body = JSON.stringify(snapshot);
      return { snapshot, body, etag: statusEtag(body), builtAtMs: this.cache.builtAtMs };
    }
    // No successful snapshot yet: report honestly, never as operational.
    const nowIso = new Date(nowMs).toISOString();
    const components: ComponentStatus[] = COMPONENT_IDS.map((id) => ({
      id,
      state: "outage" as ComponentState,
      lastCheckedAt: nowIso,
      message: "Status collection unavailable",
      metrics: {},
    }));
    const probes: ProbeSample[] = [];
    const snapshot: PublicStatusSnapshot = {
      generatedAt: nowIso,
      stale: true,
      lastSuccessfulAt: this.lastKnownTimestamp(nowIso),
      overall: "outage",
      components,
      uptime: computeUptimeByComponent(probes, nowMs),
      incidents: [],
      maintenance: [],
      thresholds: this.thresholds,
      methodology: {
        downDefinition: "No successful status collection has completed yet.",
        maintenance: "Samples inside scheduled maintenance are excluded.",
        buckets: "UTC trailing 24h/7d/90d windows.",
        retentionDays: this.retentionDays,
      },
    };
    const body = JSON.stringify(snapshot);
    return { snapshot, body, etag: statusEtag(body), builtAtMs: nowMs };
  }

  // ---------- incidents ----------

  private enqueueForUpdate(update: PublicIncidentUpdate, incident: PublicIncident): void {
    const subs = this.db
      .prepare("SELECT id, kind, target, secret FROM status_subscriptions WHERE confirmed = 1")
      .all() as { id: string; kind: string; target: string; secret: string | null }[];
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO status_notification_queue (id, update_id, subscription_id, kind, target, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const payload = JSON.stringify({
      type: "incident_update",
      updateId: update.id,
      incidentId: incident.id,
      title: incident.title,
      status: update.status,
      message: update.message,
      impact: incident.impact,
      createdAt: update.createdAt,
    });
    for (const sub of subs) {
      insert.run(
        newId("ntf"),
        update.id,
        sub.id,
        sub.kind,
        sub.target,
        JSON.stringify({ payload, secret: sub.secret }),
        new Date(this.now()).toISOString(),
      );
    }
  }

  private incidentFromRow(
    row: {
      id: string;
      title: string;
      status: string;
      impact: string;
      component_ids: string;
      is_maintenance: number;
      created_at: string;
      updated_at: string;
      resolved_at: string | null;
      scheduled_start: string | null;
      scheduled_end: string | null;
    },
    updates: PublicIncidentUpdate[],
  ): PublicIncident {
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      impact: row.impact as PublicIncident["impact"],
      componentIds: JSON.parse(row.component_ids) as ComponentId[],
      isMaintenance: row.is_maintenance === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
      ...(row.scheduled_start ? { scheduledStart: row.scheduled_start } : {}),
      ...(row.scheduled_end ? { scheduledEnd: row.scheduled_end } : {}),
      updates,
    };
  }

  openIncident(input: IncidentInput): PublicIncident {
    if (!input.title.trim()) throw new Error("Incident title is required");
    if (!input.message.trim()) throw new Error("Incident message is required");
    for (const id of input.componentIds) {
      if (!COMPONENT_IDS.includes(id)) throw new Error(`Unknown component: ${id}`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const status = input.status ?? "investigating";
    const incidentId = newId("inc");
    const updateId = newId("upd");
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO status_incidents (id, title, status, impact, component_ids, is_maintenance, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)",
        )
        .run(incidentId, input.title, status, input.impact, JSON.stringify(input.componentIds), nowIso, nowIso);
      this.db
        .prepare("INSERT INTO status_incident_updates (id, incident_id, status, message, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(updateId, incidentId, status, input.message, nowIso);
    });
    tx();
    const incident = this.getIncident(incidentId)!;
    this.enqueueForUpdate(incident.updates[incident.updates.length - 1], incident);
    return incident;
  }

  addIncidentUpdate(incidentId: string, input: { status: string; message: string }): PublicIncident {
    if (!input.message.trim()) throw new Error("Update message is required");
    const existing = this.getIncident(incidentId);
    if (!existing) throw new Error(`Incident not found: ${incidentId}`);
    const nowIso = new Date(this.now()).toISOString();
    const updateId = newId("upd");
    const resolvedAt = input.status === "resolved" ? nowIso : undefined;
    const tx = this.db.transaction(() => {
      this.db
        .prepare("INSERT INTO status_incident_updates (id, incident_id, status, message, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(updateId, incidentId, input.status, input.message, nowIso);
      this.db
        .prepare("UPDATE status_incidents SET status = ?, updated_at = ?, resolved_at = COALESCE(?, resolved_at) WHERE id = ?")
        .run(input.status, nowIso, resolvedAt ?? null, incidentId);
    });
    tx();
    const incident = this.getIncident(incidentId)!;
    this.enqueueForUpdate(incident.updates[incident.updates.length - 1], incident);
    return incident;
  }

  scheduleMaintenance(input: {
    title: string;
    startsAt: string;
    endsAt: string;
    componentIds: ComponentId[];
    message: string;
  }): PublicIncident {
    if (!input.title.trim()) throw new Error("Maintenance title is required");
    const startsAt = normalizeTimestamp(input.startsAt);
    const endsAt = normalizeTimestamp(input.endsAt);
    if (Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new Error("Maintenance end must be after start");
    }
    for (const id of input.componentIds) {
      if (!COMPONENT_IDS.includes(id)) throw new Error(`Unknown component: ${id}`);
    }
    const nowIso = new Date(this.now()).toISOString();
    const incidentId = newId("mnt");
    const updateId = newId("upd");
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO status_incidents (id, title, status, impact, component_ids, is_maintenance, created_at, updated_at, scheduled_start, scheduled_end) VALUES (?, ?, 'scheduled', 'none', ?, 1, ?, ?, ?, ?)",
        )
        .run(incidentId, input.title, JSON.stringify(input.componentIds), nowIso, nowIso, startsAt, endsAt);
      this.db
        .prepare("INSERT INTO status_incident_updates (id, incident_id, status, message, created_at) VALUES (?, ?, 'scheduled', ?, ?)")
        .run(updateId, incidentId, input.message, nowIso);
    });
    tx();
    const incident = this.getIncident(incidentId)!;
    this.enqueueForUpdate(incident.updates[incident.updates.length - 1], incident);
    return incident;
  }

  getIncident(incidentId: string): PublicIncident | null {
    const row = this.db.prepare("SELECT * FROM status_incidents WHERE id = ?").get(incidentId) as
      | Parameters<StatusService["incidentFromRow"]>[0]
      | undefined;
    if (!row) return null;
    const updates = this.db
      .prepare(
        "SELECT id, incident_id, status, message, created_at FROM status_incident_updates WHERE incident_id = ? ORDER BY seq ASC",
      )
      .all(incidentId) as { id: string; incident_id: string; status: string; message: string; created_at: string }[];
    return this.incidentFromRow(
      row,
      updates.map((u) => ({
        id: u.id,
        incidentId: u.incident_id,
        status: u.status,
        message: u.message,
        createdAt: u.created_at,
      })),
    );
  }

  /** Public incident timeline within the retention window (90 days by default). */
  publicIncidents(nowMs: number = this.now()): PublicIncident[] {
    const cutoff = new Date(nowMs - this.retentionDays * 24 * 3600 * 1000).toISOString();
    const rows = this.db
      .prepare("SELECT id FROM status_incidents WHERE updated_at >= ? ORDER BY created_at ASC")
      .all(cutoff) as { id: string }[];
    return rows.map((r) => this.getIncident(r.id)!).filter(Boolean);
  }

  /** Removes incidents whose last update is older than the retention window. */
  pruneOlderThanRetention(): number {
    const cutoff = new Date(this.now() - this.retentionDays * 24 * 3600 * 1000).toISOString();
    const old = this.db.prepare("SELECT id FROM status_incidents WHERE updated_at < ?").all(cutoff) as { id: string }[];
    const delUpdates = this.db.prepare("DELETE FROM status_incident_updates WHERE incident_id = ?");
    const delIncident = this.db.prepare("DELETE FROM status_incidents WHERE id = ?");
    const tx = this.db.transaction(() => {
      for (const row of old) {
        delUpdates.run(row.id);
        delIncident.run(row.id);
      }
    });
    tx();
    return old.length;
  }

  // ---------- subscriptions ----------

  subscribe(input: { kind: "email" | "webhook"; target: string }): {
    id: string;
    kind: "email" | "webhook";
    target: string;
    confirmToken: string;
    unsubscribeToken: string;
    confirmed: boolean;
  } {
    const target = input.target.trim();
    if (input.kind === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(target)) {
      throw new Error("Invalid email address");
    }
    if (input.kind === "webhook") {
      let url: URL;
      try {
        url = new URL(target);
      } catch {
        throw new Error("Invalid webhook URL");
      }
      if (url.protocol !== "https:") throw new Error("Webhook URL must use https");
    }
    if (input.kind !== "email" && input.kind !== "webhook") {
      throw new Error("Subscription kind must be email or webhook");
    }
    const existing = this.db
      .prepare("SELECT id, kind, target, confirm_token, unsubscribe_token, confirmed FROM status_subscriptions WHERE kind = ? AND target = ?")
      .get(input.kind, target) as
      | { id: string; kind: "email" | "webhook"; target: string; confirm_token: string; unsubscribe_token: string; confirmed: number }
      | undefined;
    if (existing) {
      return {
        id: existing.id,
        kind: existing.kind,
        target: existing.target,
        confirmToken: existing.confirm_token,
        unsubscribeToken: existing.unsubscribe_token,
        confirmed: existing.confirmed === 1,
      };
    }
    const id = newId("sub");
    const confirmToken = newToken();
    const unsubscribeToken = newToken();
    const secret = input.kind === "webhook" ? newToken() : null;
    this.db
      .prepare(
        "INSERT INTO status_subscriptions (id, kind, target, secret, confirmed, confirm_token, unsubscribe_token, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)",
      )
      .run(id, input.kind, target, secret, confirmToken, unsubscribeToken, new Date(this.now()).toISOString());
    return { id, kind: input.kind, target, confirmToken, unsubscribeToken, confirmed: false };
  }

  confirmSubscription(token: string): boolean {
    const result = this.db
      .prepare("UPDATE status_subscriptions SET confirmed = 1, confirmed_at = ? WHERE confirm_token = ? AND confirmed = 0")
      .run(new Date(this.now()).toISOString(), token);
    return result.changes > 0;
  }

  unsubscribe(token: string): boolean {
    const result = this.db
      .prepare("DELETE FROM status_subscriptions WHERE unsubscribe_token = ? OR confirm_token = ?")
      .run(token, token);
    return result.changes > 0;
  }

  // ---------- notification queue ----------

  /** Pending notification rows (for observability/tests). */
  pendingNotifications(): { updateId: string; subscriptionId: string; kind: string; target: string; status: string; attempts: number }[] {
    const rows = this.db
      .prepare("SELECT update_id, subscription_id, kind, target, status, attempts FROM status_notification_queue ORDER BY seq ASC")
      .all() as { update_id: string; subscription_id: string; kind: string; target: string; status: string; attempts: number }[];
    return rows.map((r) => ({
      updateId: r.update_id,
      subscriptionId: r.subscription_id,
      kind: r.kind,
      target: r.target,
      status: r.status,
      attempts: r.attempts,
    }));
  }

  /**
   * Delivers queued incident notifications in creation (update) order. If a
   * send fails, the row stays pending with an incremented attempt count and
   * later rows are not sent ahead of it, so order is preserved across an
   * outage of the notification path. Each delivery carries the incident-update
   * id (also the webhook signature input) so subscribers can dedupe.
   */
  async flushNotifications(): Promise<{ delivered: number; pending: number }> {
    const notifier = this.deps.notifier;
    const rows = this.db
      .prepare("SELECT * FROM status_notification_queue WHERE status = 'pending' ORDER BY seq ASC")
      .all() as {
      id: string;
      update_id: string;
      subscription_id: string;
      kind: "email" | "webhook";
      target: string;
      payload: string;
      attempts: number;
    }[];
    let delivered = 0;
    let stopped = false;
    for (const row of rows) {
      if (stopped || !notifier) continue;
      const parsed = JSON.parse(row.payload) as { payload: string; secret: string | null };
      try {
        if (row.kind === "email") {
          const content = JSON.parse(parsed.payload) as Record<string, unknown>;
          await notifier.sendEmail({
            to: row.target,
            subject: `[StreamPay status] ${String(content.title ?? "Incident update")}: ${String(content.status ?? "")}`,
            text: String(content.message ?? ""),
            updateId: row.update_id,
            deliveryId: row.id,
          });
        } else {
          const body = JSON.stringify({
            type: "incident_update",
            updateId: row.update_id,
            ...JSON.parse(parsed.payload),
          });
          await notifier.sendWebhook({
            url: row.target,
            body,
            headers: {
              "content-type": "application/json",
              "x-streampay-signature": signWebhookPayload(parsed.secret ?? "", body),
              "x-streampay-update-id": row.update_id,
              "x-streampay-delivery-id": row.id,
            },
          });
        }
        this.db
          .prepare("UPDATE status_notification_queue SET status = 'delivered', delivered_at = ?, attempts = attempts + 1 WHERE id = ?")
          .run(new Date(this.now()).toISOString(), row.id);
        delivered += 1;
      } catch {
        this.db.prepare("UPDATE status_notification_queue SET attempts = attempts + 1 WHERE id = ?").run(row.id);
        // Stop at the first failure to keep update order strict.
        stopped = true;
      }
    }
    const pendingRow = this.db
      .prepare("SELECT COUNT(*) AS n FROM status_notification_queue WHERE status = 'pending'")
      .get() as { n: number };
    return { delivered, pending: pendingRow.n };
  }

  // ---------- HTTP handlers ----------

  private adminAuthorized(headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.adminToken) return false;
    const raw = headerValue(headers, "authorization") ?? "";
    const expected = `Bearer ${this.adminToken}`;
    const a = Buffer.from(raw, "utf8");
    const b = Buffer.from(expected, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async handleGetStatus(
    request: { headers?: Record<string, string | string[] | undefined> } = {},
    limiter?: RateLimiter,
  ): Promise<HttpResult> {
    const headers = request.headers ?? {};
    if (limiter) {
      const key = headerValue(headers, "x-forwarded-for")?.split(",")[0]?.trim() || "anonymous";
      if (!limiter.allow(key)) {
        return {
          status: 429,
          headers: { "content-type": "application/json; charset=utf-8", "retry-after": "30" },
          body: JSON.stringify({ error: "rate_limited" }),
        };
      }
    }
    const result = await this.getStatus();
    const baseHeaders: Record<string, string> = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": result.cacheControl,
      etag: result.etag,
      vary: "Accept-Encoding",
      "x-content-type-options": "nosniff",
    };
    const ifNoneMatch = headerValue(headers, "if-none-match");
    if (ifNoneMatch && ifNoneMatch.split(",").map((v) => v.trim().replace(/^W\//, "")).includes(result.etag)) {
      return { status: 304, headers: baseHeaders, body: "" };
    }
    return { status: 200, headers: baseHeaders, body: result.body };
  }

  async handleStatusPage(): Promise<HttpResult> {
    const result = await this.getStatus();
    return {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": result.cacheControl,
        "x-content-type-options": "nosniff",
      },
      body: renderStatusPageHtml(result.snapshot),
    };
  }

  /**
   * Confirmation and unsubscribe tokens are secrets that prove control of the
   * target. They are delivered only to the target itself (email or webhook)
   * and are never returned in the HTTP response, so an unauthenticated caller
   * cannot confirm or unsubscribe a subscription for someone else's address.
   */
  private async deliverConfirmation(sub: {
    id: string;
    kind: "email" | "webhook";
    target: string;
    confirmToken: string;
    unsubscribeToken: string;
  }): Promise<void> {
    const notifier = this.deps.notifier;
    if (!notifier) throw new Error("subscription delivery is not configured");
    const base = (this.deps.publicBaseUrl ?? "").replace(/\/$/, "");
    const confirmUrl = `${base}/api/status/subscriptions/confirm?token=${sub.confirmToken}`;
    const unsubscribeUrl = `${base}/api/status/subscriptions/unsubscribe?token=${sub.unsubscribeToken}`;
    const deliveryId = newId("ntf");
    const updateId = `subscription-confirm-${sub.id}`;
    if (sub.kind === "email") {
      await notifier.sendEmail({
        to: sub.target,
        subject: "[StreamPay status] Confirm your incident notifications",
        text: `Confirm this status subscription:\n${confirmUrl}\n\nUnsubscribe:\n${unsubscribeUrl}`,
        updateId,
        deliveryId,
      });
      return;
    }
    const row = this.db
      .prepare("SELECT secret FROM status_subscriptions WHERE id = ?")
      .get(sub.id) as { secret: string | null } | undefined;
    const body = JSON.stringify({
      type: "subscription_confirmation",
      subscriptionId: sub.id,
      confirmUrl,
      unsubscribeUrl,
    });
    await notifier.sendWebhook({
      url: sub.target,
      body,
      headers: {
        "content-type": "application/json",
        "x-streampay-signature": signWebhookPayload(row?.secret ?? "", body),
        "x-streampay-update-id": updateId,
        "x-streampay-delivery-id": deliveryId,
      },
    });
  }

  async handleSubscribe(
    body: { kind?: string; target?: string },
    request: { headers?: Record<string, string | string[] | undefined> } = {},
    limiter?: RateLimiter,
  ): Promise<HttpResult> {
    if (limiter) {
      const key = headerValue(request.headers ?? {}, "x-forwarded-for")?.split(",")[0]?.trim() || "anonymous";
      if (!limiter.allow(key)) {
        return {
          status: 429,
          headers: { "content-type": "application/json; charset=utf-8", "retry-after": "30" },
          body: JSON.stringify({ error: "rate_limited" }),
        };
      }
    }
    let sub: ReturnType<StatusService["subscribe"]>;
    try {
      sub = this.subscribe({ kind: body.kind as "email" | "webhook", target: body.target ?? "" });
    } catch (error) {
      return {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({ error: (error as Error).message }),
      };
    }
    let confirmationSent = true;
    if (!sub.confirmed) {
      try {
        await this.deliverConfirmation(sub);
      } catch {
        confirmationSent = false;
      }
    }
    return {
      status: sub.confirmed ? 200 : confirmationSent ? 202 : 503,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      body: JSON.stringify({
        id: sub.id,
        kind: sub.kind,
        confirmed: sub.confirmed,
        status: sub.confirmed ? "confirmed" : confirmationSent ? "pending_confirmation" : "confirmation_unavailable",
      }),
    };
  }

  handleConfirmSubscription(token: string | undefined): HttpResult {
    if (!token) {
      return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "missing_token" }) };
    }
    const ok = this.confirmSubscription(token);
    return {
      status: ok ? 200 : 404,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      body: ok
        ? "<!doctype html><html lang=\"en\"><body><main><h1>Subscription confirmed</h1><p>You will receive StreamPay status incident updates.</p></main></body></html>"
        : "<!doctype html><html lang=\"en\"><body><main><h1>Subscription not found</h1></main></body></html>",
    };
  }

  handleUnsubscribe(token: string | undefined): HttpResult {
    if (!token) {
      return { status: 400, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: "missing_token" }) };
    }
    const ok = this.unsubscribe(token);
    return {
      status: ok ? 200 : 404,
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      body: ok
        ? "<!doctype html><html lang=\"en\"><body><main><h1>Unsubscribed</h1><p>You will no longer receive StreamPay status updates.</p></main></body></html>"
        : "<!doctype html><html lang=\"en\"><body><main><h1>Subscription not found</h1></main></body></html>",
    };
  }

  handleAdminCreateIncident(input: IncidentInput, headers: Record<string, string | string[] | undefined>): HttpResult {
    if (!this.adminAuthorized(headers)) return this.unauthorized();
    try {
      return this.json(201, this.openIncident(input));
    } catch (error) {
      return this.json(400, { error: (error as Error).message });
    }
  }

  handleAdminUpdateIncident(
    incidentId: string,
    input: { status: string; message: string },
    headers: Record<string, string | string[] | undefined>,
  ): HttpResult {
    if (!this.adminAuthorized(headers)) return this.unauthorized();
    try {
      return this.json(200, this.addIncidentUpdate(incidentId, input));
    } catch (error) {
      return this.json(404, { error: (error as Error).message });
    }
  }

  handleAdminScheduleMaintenance(
    input: { title: string; startsAt: string; endsAt: string; componentIds: ComponentId[]; message: string },
    headers: Record<string, string | string[] | undefined>,
  ): HttpResult {
    if (!this.adminAuthorized(headers)) return this.unauthorized();
    try {
      return this.json(201, this.scheduleMaintenance(input));
    } catch (error) {
      return this.json(400, { error: (error as Error).message });
    }
  }

  private unauthorized(): HttpResult {
    return {
      status: 401,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ error: "unauthorized" }),
    };
  }

  private json(status: number, data: unknown): HttpResult {
    return {
      status,
      headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
      body: JSON.stringify(data),
    };
  }
}
