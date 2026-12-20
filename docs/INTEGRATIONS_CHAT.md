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

## HTTP routes and clients

The indexer registers the real HTTP surface from `registerChatRoutes` in
`indexer/src/integrations/chat/api.ts` (`createApp`, wired in `run()`):

- `GET /api/integrations/<platform>/install` — builds the OAuth install URL
  with an HMAC-signed, 10-minute state carrying the requested
  `linked_addresses` and `network`.
- `GET /api/integrations/<platform>/oauth/callback` — verifies the state,
  exchanges the code through the real Slack/Discord client, stores the
  workspace token encrypted, and returns workspace metadata with no token.
- `POST /api/integrations/<platform>/uninstall` — revokes the workspace and
  disables its routes.
- `POST /api/integrations/slack/interactions` — form-encoded Slack slash
  commands verified with the `v0` signature over the raw request body.
- `POST /api/integrations/discord/interactions` — Ed25519-verified Discord
  interactions (PING and application commands) over the raw JSON body.
- `GET/PATCH /api/integrations/chat/workspaces`, `GET/POST
  /api/integrations/chat/routes`, `POST
  /api/integrations/chat/routes/:id/status`, and `GET
  /api/integrations/chat/deliveries` — manage linked addresses, channel
  routing filters and inspect delivery outcomes. No response includes a
  workspace access token.

Outbound clients live in `indexer/src/integrations/chat/clients.ts`
(`createSlackClient`, `createDiscordClient`) and call `chat.postMessage` /
`auth.revoke` / `oauth.v2.access` on Slack and channel messages /
`oauth2/token` on Discord. Live alerts are delivered from the indexer's
stream-event listener (`createChatAlertListener`); the event id is the
dedupe key. Slack/Discord callbacks and interactions are public routes in the
API-key middleware because the platform signature or OAuth state is their
authentication; install, uninstall and chat management routes require
`operator:admin` when enforcement is on.

### Environment

- `SLACK_SIGNING_SECRET`, `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`,
  optional `SLACK_OAUTH_REDIRECT_URI`
- `DISCORD_PUBLIC_KEY`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`,
  optional `DISCORD_OAUTH_REDIRECT_URI`
- `CHAT_OAUTH_STATE_SECRET` (HMAC key for install state),
  `CHAT_OAUTH_BASE_URL` (public base URL; defaults to `APP_BASE_URL` or
  `http://localhost:<PORT>`)
- `WEBHOOK_SECRET_ENCRYPTION_KEY` (encrypts chat workspace tokens at rest;
  unset, `run()` uses an ephemeral process key and warns)
