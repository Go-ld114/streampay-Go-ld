# Slack and Discord payroll alert apps (issue #812)

First-party chat integrations built on the webhook outbox transport
(`indexer/src/outbox/`, `indexer/src/webhooks/`). Code lives in
`indexer/src/integrations/chat/`; app manifests are
`integrations/slack/manifest.json` and `integrations/discord/commands.json`.

## Install and credentials

1. Operator opens `/api/integrations/<platform>/install` built by
   `buildSlackInstallUrl` / `buildDiscordInstallUrl` (OAuth state required).
2. Callback exchanges the code with the platform client and calls
   `completeSlackInstall` / `completeDiscordInstall`.
3. Workspace credentials (bot token) are stored AES-256-GCM encrypted via
   `SecretCipher` (`spwsec:v1:…`), with AAD `chat:<platform>:<workspaceId>`.
   Tokens are never returned by read APIs or logged.
4. Uninstall (`uninstallSlackWorkspace` / `uninstallDiscordWorkspace`) calls the
   platform revoke endpoint, marks the workspace `revoked`, clears the stored
   token and disables every route, so delivery stops immediately.

## Routing and dedupe

`chat_routes` stores per-channel `event_types`, `senders`, and `recipients`
filters (empty means any). `deliverAlertEvent` matches active routes and claims
`chat:<workspace>:<route>:<outbox idempotencyKey>` in `chat_dedupe` before
posting. A replay of the same outbox row returns a `deduped` delivery and never
double-posts. Retryable failures (429 / transport error) release the claim so the
outbox retry can post later.

## Formatting and privacy

`formatChatAlert` always truncates addresses (`GAAAAA…BBBB`) and hides amounts
unless the workspace sets `showAmounts` explicitly. Amounts are omitted, not
masked, when hidden. Explorer links use `stellar.expert` testnet/public. Long
batches are summarised (`formatBatchSummary`) with "… and N more" so nothing is
silently dropped, and every message is bounded under Slack 3500 / Discord 1900
characters.

## Signed interactions and slash commands

- Slack: `verifySlackSignature` checks the `v0` HMAC-SHA256 signature with a
  timing-safe compare and a 5-minute timestamp window. Slash commands are
  form-encoded and parsed by `parseSlackSlashCommand`.
- Discord: `verifyDiscordSignature` verifies the Ed25519 signature over
  `timestamp + rawBody` and answers PING only after verification.
- Replay: `chat_dedupe` claims `<platform>-replay:<timestamp>:<signature>`; a
  repeated signed request gets 409. Forged/unsigned requests get 401.
- Commands are read-only: `/streampay status <stream_id>` and
  `/streampay ending-soon [days]`. Every query checks the stream's sender or
  recipient against the workspace's `linked_addresses`, so workspace A can
  never read workspace B's addresses. Per-user sliding-window rate limiting
  returns 429 (Slack) or an ephemeral rate-limit reply (Discord).

## Failure handling

Platform responses are mapped to delivery status and surfaced in
`chat_deliveries`:

| Platform result | Action |
|---|---|
| `429` / `rate_limited` | status `rate_limited`, `next_retry_at` set, claim released |
| `404` / `410` / `403` / `channel_deleted` / `bot_removed` | route disabled with reason |
| `401` / `token_revoked` | workspace revoked, stored token cleared, routes disabled |
| transport error / other 5xx | status `failed`, retry suggested in 30 s |

## Mounted HTTP routes

`registerChatRoutes` (`indexer/src/integrations/chat/http.ts`) is called from
`createApp` in `indexer/src/index.ts`; `run()` enables each platform when its
credentials are present (see `indexer/.env.example`).

| Method and path | Purpose |
|---|---|
| `GET /api/integrations/slack/install` | Redirects to Slack OAuth with signed, 10-minute `state`. Optional `?linked_addresses=a,b` binds addresses at install. |
| `GET /api/integrations/slack/callback` | Verifies `state`, exchanges `code`, stores the workspace with an encrypted token. |
| `POST /api/integrations/slack/interactions` | Slack slash commands (form-encoded), verified by `v0` signature and timestamp window. |
| `POST /api/integrations/slack/uninstall` | Admin bearer (`STATUS_ADMIN_TOKEN`, same as status admin routes); revokes the token and disables delivery. Body: `{ "team_id": "T…" }`. |
| `GET /api/integrations/discord/install` | Redirects to Discord OAuth with signed `state` (optional `guild_id`, `linked_addresses`). |
| `GET /api/integrations/discord/callback` | Verifies `state`, requires `guild_id`, exchanges `code`, stores the workspace. |
| `POST /api/integrations/discord/interactions` | Discord interactions (raw JSON verified with Ed25519), PING and read-only commands. |
| `POST /api/integrations/discord/uninstall` | Admin bearer (`STATUS_ADMIN_TOKEN`); marks the workspace revoked and disables delivery. Body: `{ "guild_id": "G…" }`. |

`SlackClient` and `DiscordClient` (`clients.ts`) call the real Slack Web API
and Discord REST v10 API. Outbox events (`stream_created`, `withdrawn`,
`stream_cancelled`, `stream_paused`) are mapped to alert events in `events.ts`
with `event:<id>` as the idempotency key and delivered through
`deliverAlertEvent`; amounts stay decimal strings. Chat commands use
`storeChatLookup`, which reads only stream projections and keeps the
workspace linked-address scope enforced by `runChatCommand`.

## Workspace administration routes

All routes below require `Authorization: Bearer <STATUS_ADMIN_TOKEN>` — the
same admin token and constant-time check used by the status admin routes
(`indexer/src/admin-auth.ts`). A missing, wrong, or unconfigured token gets 401.

| Method and path | Purpose |
|---|---|
| `GET /api/integrations/chat/workspaces/:workspaceId/channels` | Lists channel routes for the workspace. |
| `POST /api/integrations/chat/workspaces/:workspaceId/channels` | Creates a channel route. Body: `{ "channelId": "C1", "eventTypes": ["stream_created"], "senders": ["G…"], "recipients": [] }` (or snake_case `channel_id` / `event_types`). Optional `id` must match `[A-Za-z0-9_-]{1,64}`. Returns 201 `{ route }`. One route per channel (`409 channel_route_exists` for a second route on the same channel). Revoked workspaces get 409 on create and update. |
| `PATCH /api/integrations/chat/workspaces/:workspaceId/channels/:routeId` | Updates `eventTypes`, `senders`, `recipients`, and/or `status` (`active`/`disabled`, optional `reason`). Route must belong to the workspace (404 otherwise). |
| `DELETE /api/integrations/chat/workspaces/:workspaceId/channels/:routeId` | Removes the channel route. |
| `GET /api/integrations/chat/workspaces/:workspaceId/linked-addresses` | Returns `{ workspace_id, linked_addresses, show_amounts }`. |
| `PUT /api/integrations/chat/workspaces/:workspaceId/linked-addresses` | Sets `linkedAddresses` (array of valid Stellar addresses, max 100, trimmed and de-duplicated/sorted) and/or `showAmounts` (boolean, explicit opt-in to show amounts in chat). Revoked workspaces get 409. |

Event types are limited to `stream_created`, `withdrawal`, `cancelled`,
`paused`, `low_runway`. Address filters and linked addresses must match
`/^[GCB][A-Z2-7]{55}$/`. Empty filter arrays mean "any".
