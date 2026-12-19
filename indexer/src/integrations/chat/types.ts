/**
 * Shared types for the Slack and Discord payroll alert apps (issue #812).
 *
 * These integrations sit on top of the webhook outbox: every alert event
 * carries the outbox `idempotencyKey`, so a replay of the same outbox row can
 * never double-post to a channel.
 */

export type ChatPlatform = "slack" | "discord";

export type ChatAlertType =
  | "stream_created"
  | "withdrawal"
  | "cancelled"
  | "paused"
  | "low_runway";

export interface ChatAlertEvent {
  /** Outbox idempotency key; the dedupe key for channel delivery. */
  idempotencyKey: string;
  type: ChatAlertType;
  streamId: string;
  sender: string;
  recipient: string;
  token: string;
  /** Smallest token units, decimal string. */
  amount?: string;
  /** Remaining seconds until the stream ends (low_runway). */
  runwaySeconds?: string;
  /** Optional batch count for summarised alerts. */
  batchSize?: number;
  occurredAt: string;
}

export interface ChatChannelRoute {
  id: string;
  workspaceId: string;
  platform: ChatPlatform;
  channelId: string;
  /** Empty means all alert types. */
  eventTypes: ChatAlertType[];
  /** Optional address filters: empty means any. */
  senders: string[];
  recipients: string[];
  status: "active" | "disabled";
  disabledReason?: string;
  updatedAt: string;
}

export interface ChatWorkspace {
  id: string;
  platform: ChatPlatform;
  /** Slack team_id or Discord guild_id. */
  externalId: string;
  name: string;
  /** True only when the workspace explicitly opts in to showing amounts. */
  showAmounts: boolean;
  /** Linked Stellar addresses; slash commands can only query these. */
  linkedAddresses: string[];
  /** Operating network for explorer links. */
  network: "testnet" | "public";
  status: "active" | "revoked";
  installedAt: string;
  updatedAt: string;
  /** Decrypted bot/access token, only available after store decrypt. */
  accessToken?: string;
}

export interface ChatDeliveryRecord {
  id: string;
  workspaceId: string;
  routeId: string;
  platform: ChatPlatform;
  channelId: string;
  idempotencyKey: string;
  eventType: ChatAlertType;
  status: "delivered" | "failed" | "disabled" | "deduped" | "rate_limited";
  attempts: number;
  statusCode?: number;
  error?: string;
  nextRetryAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessage {
  text: string;
  /** Platform limit applied after formatting/summarising. */
  truncated: boolean;
}

export interface ChatPlatformClient {
  postMessage(input: {
    workspace: ChatWorkspace;
    channelId: string;
    text: string;
  }): Promise<ChatPlatformResponse>;
  /** Revoke/rotate the bot token on uninstall. */
  revokeToken?(workspace: ChatWorkspace): Promise<void>;
  exchangeCode?(input: {
    code: string;
    redirectUri: string;
    /** Platform installation target, e.g. Discord guild_id from the callback. */
    externalId?: string;
  }): Promise<{ accessToken: string; externalId: string; name: string }>;
}

export interface ChatPlatformResponse {
  ok: boolean;
  statusCode?: number;
  error?: "channel_deleted" | "bot_removed" | "token_revoked" | "rate_limited" | "too_large" | "unknown";
  retryAfterSeconds?: number;
}

export interface StreamLookupView {
  streamId: string;
  sender: string;
  recipient: string;
  token: string;
  deposit: string;
  endedAt: number;
  status: string;
}

export interface StreamLookup {
  getStream(streamId: string): Promise<StreamLookupView | null>;
  listStreamsForAddresses(addresses: string[], limit: number): Promise<StreamLookupView[]>;
}

export interface ChatDedupeStore {
  /** Atomic claim: returns true the first time a key is seen, false on replay. */
  claim(key: string): boolean;
}
