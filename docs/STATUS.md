# Public status and uptime API (issue #814)

Code: `indexer/src/status/` (`model.ts`, `service.ts`, `status.test.ts`).
Status page: `frontend/app/status/page.tsx` (server-rendered, no client JS).

## Public payload

`StatusService.handleGetStatus()` serves `GET /api/status`:

- `overall`: `outage` if any component is `outage`, else `degraded` if any is
  `degraded`, else `maintenance` if any is `maintenance`, else `operational`.
- `components[]`: `id` (`indexer`, `api`, `webhook_delivery`, `rpc_upstream`,
  `frontend`), `state`, `lastCheckedAt`, optional `message`, and aggregate
  metrics (`ledgerLagSeconds`, `lastProcessedAt`, `latencyMs`,
  `webhookFailureRate`, `webhookPending`).
- `uptime[component]`: `hours24`, `days7`, `days90` plus 90-day sample counts.
- `incidents[]` and `maintenance[]`: title, status, impact, affected components,
  UTC timestamps and ordered updates. No tenant, address, email, target, or
  amount data is included (tested).
- `stale`, `generatedAt`, `lastSuccessfulAt`, `thresholds`, `methodology`.

Response headers: `ETag` (content hash; `If-None-Match` returns 304),
`Cache-Control: public, max-age=30, stale-while-revalidate=60`,
`Vary: Accept-Encoding`, `X-Content-Type-Options: nosniff`.
`handleGetStatus(request, limiter)` accepts a `RateLimiter` (default example
120 requests/60 s per client) and returns 429 with `Retry-After: 30`.

## Freshness and stale data

Snapshots are cached for `snapshotTtlMs` (15 s) and persisted in
`status_snapshot_cache`, so polls do not run expensive queries. If collection
fails after the TTL, the last-known snapshot is served with `stale: true`,
`lastSuccessfulAt` set to the last good build time, a 5 s cache, and a visible
warning on the status page. If no snapshot was ever collected, the API returns
`stale: true` and `overall: outage` with "Status collection unavailable"; it
never reports `operational` from no data.

## Thresholds

Defaults are in `DEFAULT_THRESHOLDS` and can be overridden through
`StatusService` `thresholds`:

| Setting | Default | Effect |
|---|---|---|
| `indexerDegradedLagSeconds` | 30 | indexer `degraded` at or above |
| `indexerOutageLagSeconds` | 180 | indexer `outage` at or above |
| `rpcDegradedLatencyMs` / `rpcOutageLatencyMs` | 1500 / 5000 | RPC and API latency thresholds |
| `webhookDegradedFailureRate` / `webhookOutageFailureRate` | 0.05 / 0.25 | webhook delivery failure ratio |

## Uptime methodology

Probes are periodic samples recorded in `status_probes` with component, UTC
millisecond timestamp, `ok`, and derived state. A sample is **down** when
`ok === false` or its derived state is `degraded` or `outage`. Uptime is
`(samples - down) / samples * 100`, rounded to 3 decimals. Windows are exact
trailing UTC durations ending at `generatedAt`: 24 h, 7 d, 90 d. Samples inside
a scheduled maintenance window for that component are excluded from numerator
and denominator. Maintenance windows, incident timestamps and all buckets are
stored and compared in UTC; input timestamps with offsets are normalized with
`normalizeTimestamp`.

## Incidents and maintenance (admin)

Admin handlers require `Authorization: Bearer <adminToken>` (timing-safe);
a missing/incorrect token returns 401. With no configured token, all admin
calls are rejected.

- `handleAdminCreateIncident({title, impact, componentIds, message, status?})`
- `handleAdminUpdateIncident(id, {status, message})` — `status: "resolved"`
  sets `resolvedAt`; updates are append-only and ordered.
- `handleAdminScheduleMaintenance({title, startsAt, endsAt, componentIds, message})`
  — validates `endsAt > startsAt`; the window marks affected components
  `maintenance` while active.
- Public timeline retains incidents updated within `retentionDays` (default 90);
  `pruneOlderThanRetention()` deletes older rows.

## Subscriptions and notifications

- `handleSubscribe({kind: "email" | "webhook", target})` validates the target
  (email or https URL) and returns 202 with `{id, kind, confirmed,
  status: "pending_confirmation"}`; duplicate targets return the same
  subscription and resend the confirmation. **The confirm and unsubscribe
  tokens are never in the HTTP response:** they are secrets that prove control
  of the target, so they are delivered only to the target itself (email body or
  signed webhook body). With no delivery channel configured the call returns
  503 `confirmation_unavailable` and the caller still gets no token. The route
  is rate limited per client like `GET /api/status`.
- `handleConfirmSubscription(token)` activates it once (404 if unknown or
  already confirmed). `handleUnsubscribe(token)` removes it.
- Confirmed subscribers are queued per incident update in
  `status_notification_queue` with `UNIQUE(update_id, subscription_id)`, so the
  same incident-update id is never queued twice for a subscriber.
- `flushNotifications()` sends in queue (update) order. On failure the row stays
  `pending`, its attempt counter increments, and later rows are not sent ahead
  of it; when the path recovers, the backlog drains in order. Webhook bodies are
  signed with `x-streampay-signature: sha256=<HMAC-SHA256(secret, body)>` and
  carry `x-streampay-update-id` / `x-streampay-delivery-id` for dedupe.

## Status page

`frontend/app/status/page.tsx` fetches the API server-side and renders the
overall state, stale warning, per-component state and uptime table, incident
timeline and maintenance without any client JavaScript. When the API is
unreachable it renders an honest error state instead of a cached green status.
`renderStatusPageHtml()` provides the same no-JS fallback in the indexer for
proxied deployments.

## Mounted routes and production notifier

`registerStatusRoutes` (`indexer/src/status/http.ts`) is called from
`createApp` in `indexer/src/index.ts`:

| Method and path | Purpose |
|---|---|
| `GET /api/status` | Public snapshot with `ETag`, cache headers and per-client rate limit (`STATUS_RATE_LIMIT_PER_MINUTE`, default 120/min → 429 + `Retry-After`). |
| `GET /status` | Server-rendered HTML status page (no-JS fallback with stale warning). |
| `POST /api/status/subscriptions` | Body `{ "kind": "email" \| "webhook", "target": "…" }`; rate limited, returns no tokens (see above). |
| `GET /api/status/subscriptions/confirm?token=…` | Confirms a subscription once. |
| `GET /api/status/subscriptions/unsubscribe?token=…` | Removes a subscription. |
| `POST /api/admin/status/incidents` | Admin bearer (`STATUS_ADMIN_TOKEN`); opens an incident and queues subscriber updates. |
| `POST /api/admin/status/incidents/:id/updates` | Admin bearer; appends an update / resolves. |
| `POST /api/admin/status/maintenance` | Admin bearer; schedules a maintenance window (UTC-normalized). |

`run()` builds `StoreStatusCollector` (`collector.ts`) from the indexer store:
last ledger close time and lag from `events`, API latency from a cheap `SELECT 1`,
webhook failure rate and pending count from `store.webhooks.listDeliveries`,
RPC endpoint health and observed latency from the shared RPC manager, and an
optional frontend probe when `STATUS_FRONTEND_URL` is set. It reads only
aggregate data, never tenant, address or amount columns.

`ProductionStatusNotifier` (`notifier.ts`) is the concrete `IncidentNotifier`:

- **Email** posts to a Resend-compatible HTTP API (`STATUS_EMAIL_API_URL`,
  default `https://api.resend.com/emails`) with `STATUS_EMAIL_API_KEY` (or
  `RESEND_API_KEY`) and `STATUS_EMAIL_FROM`. Without a key it throws, so queued
  rows stay pending rather than being marked delivered.
- **Webhook** validates the target with `validateWebhookUrl` (SSRF protection),
  posts the signed payload (`x-streampay-signature: sha256=<HMAC>` and
  `x-streampay-update-id`), and throws on non-2xx so the queue keeps update
  order.

`run()` flushes the notification queue every `STATUS_NOTIFY_INTERVAL_MS`
(default 30 s) and stops the timer during graceful shutdown. Confirmation and
unsubscribe links use `PUBLIC_BASE_URL` (default `http://localhost:$PORT`).
Admin incident and maintenance writes invalidate the cached status snapshot so
the public API reflects the change immediately.
