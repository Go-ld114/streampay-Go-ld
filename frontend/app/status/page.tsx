import type { Metadata } from "next";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "StreamPay status",
  description: "Current StreamPay service status, uptime and incident timeline.",
};

interface StatusComponent {
  id: string;
  state: string;
  lastCheckedAt: string;
  message?: string;
  metrics?: {
    ledgerLagSeconds?: number;
    lastProcessedAt?: string;
    webhookFailureRate?: number;
    webhookPending?: number;
  };
}

interface StatusIncident {
  id: string;
  title: string;
  status: string;
  impact: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
  scheduledStart?: string;
  scheduledEnd?: string;
  updates: { id: string; status: string; message: string; createdAt: string }[];
}

interface StatusSnapshot {
  generatedAt: string;
  stale: boolean;
  lastSuccessfulAt: string;
  overall: string;
  components: StatusComponent[];
  uptime: Record<string, { hours24: number; days7: number; days90: number }>;
  incidents: StatusIncident[];
  maintenance: StatusIncident[];
}

/**
 * Status page strings stay in a local dictionary because this route is a
 * server-rendered, no-JS page that must render even when client bundles or
 * message catalogs fail to load during an incident.
 */
const TEXT = {
  title: "StreamPay status",
  unavailable:
    "Status data is temporarily unavailable. We could not reach the status API; this page shows no cached state and does not claim the service is operational.",
  overallPrefix: "StreamPay status:",
  stalePrefix: "Showing last-known status from",
  staleSuffix: ". Live collection is currently unavailable.",
  updated: "Updated",
  components: "Components",
  caption: "Current component states and uptime",
  component: "Component",
  state: "State",
  detail: "Detail",
  incidents: "Incident timeline",
  noIncidents: "No incidents in the retention window.",
  impact: "Impact:",
  updatedMid: "· Updated",
  maintenance: "Scheduled maintenance",
  noMaintenance: "No maintenance scheduled.",
  ledgerLag: "ledger lag",
  lastProcessed: "last processed",
  webhookFailureRate: "webhook failure rate",
  h24: "24h",
  d7: "7d",
  d90: "90d",
} as const;

async function loadStatus(): Promise<{ snapshot: StatusSnapshot | null; error: boolean }> {
  const base = (process.env.INDEXER_URL || process.env.NEXT_PUBLIC_INDEXER_URL || "http://localhost:8787").replace(/\/$/, "");
  try {
    const response = await fetch(`${base}/api/status`, {
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!response.ok) return { snapshot: null, error: true };
    return { snapshot: (await response.json()) as StatusSnapshot, error: false };
  } catch {
    return { snapshot: null, error: true };
  }
}

export default async function StatusPage() {
  const { snapshot, error } = await loadStatus();

  if (error || !snapshot) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-10">
        <h1 className="text-2xl font-semibold">{TEXT.title}</h1>
        <p role="alert" className="mt-4">
          {TEXT.unavailable}
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-4xl px-4 py-10">
      <h1 className="text-2xl font-semibold">
        {TEXT.overallPrefix} {snapshot.overall}
      </h1>
      {snapshot.stale ? (
        <p role="alert" className="mt-3 rounded border border-amber-500 p-3">
          {TEXT.stalePrefix}{" "}
          <time dateTime={snapshot.lastSuccessfulAt}>{snapshot.lastSuccessfulAt}</time>
          {TEXT.staleSuffix}
        </p>
      ) : null}
      <p className="mt-2 text-sm opacity-80">
        {TEXT.updated} <time dateTime={snapshot.generatedAt}>{snapshot.generatedAt}</time>
      </p>

      <section aria-labelledby="components" className="mt-8">
        <h2 id="components" className="text-xl font-semibold">
          {TEXT.components}
        </h2>
        <table className="mt-3 w-full border-collapse text-left">
          <caption className="sr-only">{TEXT.caption}</caption>
          <thead>
            <tr>
              <th scope="col">{TEXT.component}</th>
              <th scope="col">{TEXT.state}</th>
              <th scope="col">{TEXT.h24}</th>
              <th scope="col">{TEXT.d7}</th>
              <th scope="col">{TEXT.d90}</th>
              <th scope="col">{TEXT.detail}</th>
            </tr>
          </thead>
          <tbody>
            {snapshot.components.map((component) => {
              const uptime = snapshot.uptime[component.id];
              const details: string[] = [];
              if (component.metrics?.ledgerLagSeconds !== undefined) {
                details.push(`${TEXT.ledgerLag} ${component.metrics.ledgerLagSeconds}s`);
              }
              if (component.metrics?.lastProcessedAt) {
                details.push(`${TEXT.lastProcessed} ${component.metrics.lastProcessedAt}`);
              }
              if (component.metrics?.webhookFailureRate !== undefined) {
                details.push(
                  `${TEXT.webhookFailureRate} ${(component.metrics.webhookFailureRate * 100).toFixed(1)}%`,
                );
              }
              if (component.message) details.push(component.message);
              return (
                <tr key={component.id}>
                  <th scope="row">{component.id}</th>
                  <td>{component.state}</td>
                  <td>{uptime ? `${uptime.hours24}%` : "—"}</td>
                  <td>{uptime ? `${uptime.days7}%` : "—"}</td>
                  <td>{uptime ? `${uptime.days90}%` : "—"}</td>
                  <td>{details.join("; ")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <section aria-labelledby="incidents" className="mt-8">
        <h2 id="incidents" className="text-xl font-semibold">
          {TEXT.incidents}
        </h2>
        {snapshot.incidents.length === 0 ? (
          <p className="mt-2">{TEXT.noIncidents}</p>
        ) : (
          <ul className="mt-2 space-y-4">
            {snapshot.incidents.map((incident) => (
              <li key={incident.id}>
                <h3 className="font-semibold">
                  {incident.title} ({incident.status})
                </h3>
                <p className="text-sm opacity-80">
                  {TEXT.impact} {incident.impact} {TEXT.updatedMid}{" "}
                  <time dateTime={incident.updatedAt}>{incident.updatedAt}</time>
                </p>
                <ol className="mt-1 list-disc pl-6">
                  {incident.updates.map((update) => (
                    <li key={update.id}>
                      <time dateTime={update.createdAt}>{update.createdAt}</time> — {update.status}: {update.message}
                    </li>
                  ))}
                </ol>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="maintenance" className="mt-8">
        <h2 id="maintenance" className="text-xl font-semibold">
          {TEXT.maintenance}
        </h2>
        {snapshot.maintenance.length === 0 ? (
          <p className="mt-2">{TEXT.noMaintenance}</p>
        ) : (
          <ul className="mt-2 list-disc pl-6">
            {snapshot.maintenance.map((window) => (
              <li key={window.id}>
                {window.title}: {window.scheduledStart} → {window.scheduledEnd}
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
