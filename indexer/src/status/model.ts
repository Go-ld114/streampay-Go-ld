import { createHash } from "node:crypto";

export type ComponentId =
  | "indexer"
  | "api"
  | "webhook_delivery"
  | "rpc_upstream"
  | "frontend";

export const COMPONENT_IDS: ComponentId[] = [
  "indexer",
  "api",
  "webhook_delivery",
  "rpc_upstream",
  "frontend",
];

export type ComponentState = "operational" | "degraded" | "outage" | "maintenance";

export interface StatusThresholds {
  /** Indexer ledger lag above this is degraded. */
  indexerDegradedLagSeconds: number;
  /** Indexer ledger lag above this is an outage. */
  indexerOutageLagSeconds: number;
  /** Probe latency above this is degraded. */
  rpcDegradedLatencyMs: number;
  /** Probe latency above this is an outage. */
  rpcOutageLatencyMs: number;
  /** Webhook failed-delivery ratio above this is degraded. */
  webhookDegradedFailureRate: number;
  /** Webhook failed-delivery ratio above this is an outage. */
  webhookOutageFailureRate: number;
}

export const DEFAULT_THRESHOLDS: StatusThresholds = {
  indexerDegradedLagSeconds: 30,
  indexerOutageLagSeconds: 180,
  rpcDegradedLatencyMs: 1500,
  rpcOutageLatencyMs: 5000,
  webhookDegradedFailureRate: 0.05,
  webhookOutageFailureRate: 0.25,
};

/** Raw input collected from health endpoints/probes into the status service. */
export interface ComponentHealthInput {
  component: ComponentId;
  ok: boolean;
  checkedAt: string;
  ledgerLagSeconds?: number;
  lastProcessedAt?: string;
  latencyMs?: number;
  webhookFailureRate?: number;
  webhookPending?: number;
  message?: string;
}

export interface ComponentStatus {
  id: ComponentId;
  state: ComponentState;
  lastCheckedAt: string;
  message?: string;
  metrics: {
    ledgerLagSeconds?: number;
    lastProcessedAt?: string;
    latencyMs?: number;
    webhookFailureRate?: number;
    webhookPending?: number;
  };
}

export interface ProbeSample {
  component: ComponentId;
  atMs: number;
  ok: boolean;
  state?: ComponentState;
}

export interface MaintenanceWindowInput {
  startsAt: string;
  endsAt: string;
  componentIds: ComponentId[];
}

export interface UptimeSummary {
  hours24: number;
  days7: number;
  days90: number;
  samples90d: number;
  downSamples90d: number;
}

export interface PublicIncidentUpdate {
  id: string;
  incidentId: string;
  status: string;
  message: string;
  createdAt: string;
}

export interface PublicIncident {
  id: string;
  title: string;
  status: string;
  impact: "none" | "minor" | "major" | "critical";
  componentIds: ComponentId[];
  isMaintenance: boolean;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  scheduledStart?: string;
  scheduledEnd?: string;
  updates: PublicIncidentUpdate[];
}

export interface PublicStatusSnapshot {
  generatedAt: string;
  /** True when the payload is last-known data because collection failed. */
  stale: boolean;
  /** Last time collection succeeded (ISO). */
  lastSuccessfulAt: string;
  overall: ComponentState;
  components: ComponentStatus[];
  uptime: Record<ComponentId, UptimeSummary>;
  incidents: PublicIncident[];
  maintenance: PublicIncident[];
  thresholds: StatusThresholds;
  methodology: {
    downDefinition: string;
    maintenance: string;
    buckets: string;
    retentionDays: number;
  };
}

/**
 * Roll-up rule:
 * - any component outage -> outage;
 * - else any degraded -> degraded;
 * - else any maintenance (and the rest operational) -> maintenance;
 * - else operational.
 */
export function rollUpStates(states: ComponentState[]): ComponentState {
  if (states.length === 0) return "operational";
  if (states.includes("outage")) return "outage";
  if (states.includes("degraded")) return "degraded";
  if (states.includes("maintenance")) return "maintenance";
  return "operational";
}

export function isInMaintenance(
  component: ComponentId,
  nowMs: number,
  windows: MaintenanceWindowInput[],
): boolean {
  return windows.some((window) => {
    if (!window.componentIds.includes(component)) return false;
    const start = Date.parse(window.startsAt);
    const end = Date.parse(window.endsAt);
    if (Number.isNaN(start) || Number.isNaN(end)) return false;
    return nowMs >= start && nowMs < end;
  });
}

/** Derives a component state from its raw health input and thresholds. */
export function deriveComponentState(
  input: ComponentHealthInput,
  thresholds: StatusThresholds,
  nowMs: number,
  maintenance: MaintenanceWindowInput[] = [],
): ComponentState {
  if (isInMaintenance(input.component, nowMs, maintenance)) return "maintenance";
  if (!input.ok) return "outage";
  if (input.component === "indexer" && input.ledgerLagSeconds !== undefined) {
    if (input.ledgerLagSeconds >= thresholds.indexerOutageLagSeconds) return "outage";
    if (input.ledgerLagSeconds >= thresholds.indexerDegradedLagSeconds) return "degraded";
  }
  if (input.component === "rpc_upstream" && input.latencyMs !== undefined) {
    if (input.latencyMs >= thresholds.rpcOutageLatencyMs) return "outage";
    if (input.latencyMs >= thresholds.rpcDegradedLatencyMs) return "degraded";
  }
  if (input.component === "api" && input.latencyMs !== undefined) {
    if (input.latencyMs >= thresholds.rpcOutageLatencyMs) return "outage";
    if (input.latencyMs >= thresholds.rpcDegradedLatencyMs) return "degraded";
  }
  if (input.component === "webhook_delivery" && input.webhookFailureRate !== undefined) {
    if (input.webhookFailureRate >= thresholds.webhookOutageFailureRate) return "outage";
    if (input.webhookFailureRate >= thresholds.webhookDegradedFailureRate) return "degraded";
  }
  return "operational";
}

/**
 * Uptime methodology: probes are periodic samples; a sample counts as DOWN when
 * `ok === false` or its derived state is `degraded`/`outage` (the probe records
 * the derived state when available). Samples inside scheduled maintenance
 * windows are excluded from both numerator and denominator. Uptime is the
 * percentage of non-maintenance samples in the window that were up. Windows
 * are fixed UTC durations ending at `nowMs`: 24h, 7d, 90d.
 */
export function computeUptimeForComponent(
  probes: ProbeSample[],
  component: ComponentId,
  nowMs: number,
  maintenance: MaintenanceWindowInput[] = [],
): UptimeSummary {
  const windows = {
    hours24: 24 * 3600 * 1000,
    days7: 7 * 24 * 3600 * 1000,
    days90: 90 * 24 * 3600 * 1000,
  };
  const inMaintenance = (atMs: number) =>
    maintenance.some((window) => {
      if (!window.componentIds.includes(component)) return false;
      const start = Date.parse(window.startsAt);
      const end = Date.parse(window.endsAt);
      return !Number.isNaN(start) && !Number.isNaN(end) && atMs >= start && atMs < end;
    });
  const isDown = (probe: ProbeSample) =>
    !probe.ok || probe.state === "degraded" || probe.state === "outage";

  const relevant = probes
    .filter((p) => p.component === component && p.atMs <= nowMs && !inMaintenance(p.atMs))
    .sort((a, b) => a.atMs - b.atMs);

  const percentage = (spanMs: number): { pct: number; down: number; total: number } => {
    const from = nowMs - spanMs;
    const inWindow = relevant.filter((p) => p.atMs >= from);
    if (inWindow.length === 0) return { pct: 100, down: 0, total: 0 };
    const down = inWindow.filter(isDown).length;
    return {
      pct: Number((((inWindow.length - down) / inWindow.length) * 100).toFixed(3)),
      down,
      total: inWindow.length,
    };
  };

  const h24 = percentage(windows.hours24);
  const d7 = percentage(windows.days7);
  const d90 = percentage(windows.days90);
  return {
    hours24: h24.pct,
    days7: d7.pct,
    days90: d90.pct,
    samples90d: d90.total,
    downSamples90d: d90.down,
  };
}

export function computeUptimeByComponent(
  probes: ProbeSample[],
  nowMs: number,
  maintenance: MaintenanceWindowInput[] = [],
): Record<ComponentId, UptimeSummary> {
  const out = {} as Record<ComponentId, UptimeSummary>;
  for (const component of COMPONENT_IDS) {
    out[component] = computeUptimeForComponent(probes, component, nowMs, maintenance);
  }
  return out;
}

/** ETag for a status payload (content-derived, stable). */
export function statusEtag(body: string): string {
  const digest = createHash("sha256").update(body, "utf8").digest("hex").slice(0, 32);
  return `"${digest}"`;
}

export function normalizeTimestamp(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`Invalid timestamp: ${value}`);
  return new Date(ms).toISOString();
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Server-rendered, accessible status page with a no-JS fallback: current
 * component states, stale warning with timestamp, uptime, incidents and
 * maintenance are all plain HTML.
 */
export function renderStatusPageHtml(snapshot: PublicStatusSnapshot): string {
  const rows = snapshot.components
    .map(
      (component) =>
        `<tr><th scope="row">${escapeHtml(component.id)}</th><td>${escapeHtml(component.state)}</td><td>${escapeHtml(component.lastCheckedAt)}</td><td>${escapeHtml(component.message ?? "")}</td></tr>`,
    )
    .join("");
  const incidents = snapshot.incidents
    .map(
      (incident) =>
        `<li><strong>${escapeHtml(incident.title)}</strong> (${escapeHtml(incident.status)}) — ${escapeHtml(incident.updatedAt)}<ul>${incident.updates
          .map(
            (update) =>
              `<li>${escapeHtml(update.createdAt)} — ${escapeHtml(update.status)}: ${escapeHtml(update.message)}</li>`,
          )
          .join("")}</ul></li>`,
    )
    .join("");
  const maintenance = snapshot.maintenance
    .map(
      (window) =>
        `<li>${escapeHtml(window.title)}: ${escapeHtml(window.scheduledStart ?? "")} → ${escapeHtml(window.scheduledEnd ?? "")}</li>`,
    )
    .join("");
  const stale = snapshot.stale
    ? `<p role="alert">Showing last-known status from ${escapeHtml(snapshot.lastSuccessfulAt)}. Live collection is currently unavailable.</p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>StreamPay status</title></head>
<body>
<main>
<h1>StreamPay status: ${escapeHtml(snapshot.overall)}</h1>
${stale}
<p>Updated ${escapeHtml(snapshot.generatedAt)}</p>
<section aria-labelledby="components"><h2 id="components">Components</h2><table><caption>Current component states</caption><thead><tr><th scope="col">Component</th><th scope="col">State</th><th scope="col">Last checked</th><th scope="col">Detail</th></tr></thead><tbody>${rows}</tbody></table></section>
<section aria-labelledby="incidents"><h2 id="incidents">Incidents</h2><ul>${incidents || "<li>No incidents.</li>"}</ul></section>
<section aria-labelledby="maintenance"><h2 id="maintenance">Scheduled maintenance</h2><ul>${maintenance || "<li>None scheduled.</li>"}</ul></section>
</main>
</body>
</html>
`;
}
