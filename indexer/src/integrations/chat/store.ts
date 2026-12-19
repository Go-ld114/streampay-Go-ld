import type Database from "better-sqlite3";
import { createHash } from "node:crypto";

import { SecretCipher } from "../../webhooks/secrets.js";
import type {
  ChatAlertType,
  ChatChannelRoute,
  ChatDedupeStore,
  ChatDeliveryRecord,
  ChatPlatform,
  ChatWorkspace,
} from "./types.js";

/**
 * Durable store for chat integrations.
 *
 * Workspace credentials (Slack bot token / Discord bot token) are stored as
 * AES-256-GCM envelopes via the same `SecretCipher` the webhook store uses;
 * the AAD binds the ciphertext to `chat:<platform>:<workspaceId>`, so copying
 * a token row to another workspace fails authentication. Credentials never
 * appear in API responses or logs.
 *
 * Dedupe is an atomic insert into `chat_dedupe` keyed by the outbox
 * idempotency key + workspace + route; replaying the same outbox event can
 * never double-post.
 */
export interface ChatStore extends ChatDedupeStore {
  release?(key: string): void;
  upsertWorkspace(workspace: ChatWorkspace): void;
  getWorkspace(id: string): ChatWorkspace | null;
  getWorkspaceByExternal(platform: ChatPlatform, externalId: string): ChatWorkspace | null;
  listWorkspaces(): ChatWorkspace[];
  setWorkspaceStatus(id: string, status: ChatWorkspace["status"]): void;
  setWorkspaceAddresses(id: string, addresses: string[]): void;
  /** Updates linked addresses and/or the explicit amount-visibility opt-in. */
  setWorkspaceLinks(
    id: string,
    settings: { linkedAddresses?: string[]; showAmounts?: boolean },
  ): boolean;
  addRoute(route: ChatChannelRoute): void;
  getRoute(id: string): ChatChannelRoute | null;
  listRoutes(workspaceId?: string): ChatChannelRoute[];
  updateRouteStatus(
    id: string,
    status: ChatChannelRoute["status"],
    reason?: string,
  ): void;
  deleteRoute(id: string): boolean;
  recordDelivery(record: ChatDeliveryRecord): void;
  listDeliveries(workspaceId?: string): ChatDeliveryRecord[];
}

export interface SqliteChatStoreOptions {
  cipher: SecretCipher;
  now?: () => number;
}

function workspaceContext(platform: ChatPlatform, id: string): string {
  return `chat:${platform}:${id}`;
}

export class SqliteChatStore implements ChatStore {
  private readonly cipher: SecretCipher;
  private readonly now: () => number;

  constructor(
    private readonly db: Database.Database,
    options: SqliteChatStoreOptions,
  ) {
    this.cipher = options.cipher;
    this.now = options.now ?? Date.now;
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_workspaces (
        id TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        external_id TEXT NOT NULL,
        name TEXT NOT NULL,
        show_amounts INTEGER NOT NULL DEFAULT 0,
        linked_addresses TEXT NOT NULL DEFAULT '[]',
        network TEXT NOT NULL DEFAULT 'testnet',
        status TEXT NOT NULL DEFAULT 'active',
        access_token TEXT,
        installed_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(platform, external_id)
      );

      CREATE TABLE IF NOT EXISTS chat_routes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        event_types TEXT NOT NULL DEFAULT '[]',
        senders TEXT NOT NULL DEFAULT '[]',
        recipients TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        disabled_reason TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_dedupe (
        key TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_deliveries (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        route_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        event_type TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 1,
        status_code INTEGER,
        error TEXT,
        next_retry_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  claim(key: string): boolean {
    const result = this.db
      .prepare("INSERT OR IGNORE INTO chat_dedupe (key, created_at) VALUES (?, ?)")
      .run(key, new Date(this.now()).toISOString());
    return result.changes === 1;
  }

  release(key: string): void {
    this.db.prepare("DELETE FROM chat_dedupe WHERE key = ?").run(key);
  }

  upsertWorkspace(workspace: ChatWorkspace): void {
    const encrypted = workspace.accessToken
      ? this.cipher.encrypt(
          workspace.accessToken,
          workspaceContext(workspace.platform, workspace.id),
        )
      : null;
    this.db
      .prepare(
        `INSERT INTO chat_workspaces
          (id, platform, external_id, name, show_amounts, linked_addresses, network, status, access_token, installed_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          show_amounts = excluded.show_amounts,
          linked_addresses = excluded.linked_addresses,
          network = excluded.network,
          status = excluded.status,
          access_token = COALESCE(excluded.access_token, chat_workspaces.access_token),
          updated_at = excluded.updated_at`,
      )
      .run(
        workspace.id,
        workspace.platform,
        workspace.externalId,
        workspace.name,
        workspace.showAmounts ? 1 : 0,
        JSON.stringify(workspace.linkedAddresses),
        workspace.network,
        workspace.status,
        encrypted,
        workspace.installedAt,
        workspace.updatedAt,
      );
  }

  private rowToWorkspace(row: Record<string, unknown>): ChatWorkspace {
    const platform = row.platform as ChatPlatform;
    const id = String(row.id);
    const encrypted = row.access_token === null ? null : String(row.access_token);
    const accessToken = encrypted ? this.cipher.decrypt(encrypted, workspaceContext(platform, id)) : undefined;
    return {
      id,
      platform,
      externalId: String(row.external_id),
      name: String(row.name),
      showAmounts: Number(row.show_amounts) === 1,
      linkedAddresses: JSON.parse(String(row.linked_addresses)) as string[],
      network: row.network === "public" ? "public" : "testnet",
      status: row.status === "revoked" ? "revoked" : "active",
      installedAt: String(row.installed_at),
      updatedAt: String(row.updated_at),
      ...(accessToken ? { accessToken } : {}),
    };
  }

  getWorkspace(id: string): ChatWorkspace | null {
    const row = this.db.prepare("SELECT * FROM chat_workspaces WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToWorkspace(row) : null;
  }

  getWorkspaceByExternal(platform: ChatPlatform, externalId: string): ChatWorkspace | null {
    const row = this.db
      .prepare("SELECT * FROM chat_workspaces WHERE platform = ? AND external_id = ?")
      .get(platform, externalId) as Record<string, unknown> | undefined;
    return row ? this.rowToWorkspace(row) : null;
  }

  listWorkspaces(): ChatWorkspace[] {
    const rows = this.db.prepare("SELECT * FROM chat_workspaces ORDER BY id").all() as Record<
      string,
      unknown
    >[];
    return rows.map((row) => this.rowToWorkspace(row));
  }

  setWorkspaceStatus(id: string, status: ChatWorkspace["status"]): void {
    const now = new Date(this.now()).toISOString();
    this.db
      .prepare("UPDATE chat_workspaces SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now, id);
    if (status === "revoked") {
      this.db
        .prepare(
          "UPDATE chat_routes SET status = 'disabled', disabled_reason = 'workspace revoked', updated_at = ? WHERE workspace_id = ?",
        )
        .run(now, id);
      this.db.prepare("UPDATE chat_workspaces SET access_token = NULL WHERE id = ?").run(id);
    }
  }

  setWorkspaceAddresses(id: string, addresses: string[]): void {
    this.setWorkspaceLinks(id, { linkedAddresses: addresses });
  }

  setWorkspaceLinks(
    id: string,
    settings: { linkedAddresses?: string[]; showAmounts?: boolean },
  ): boolean {
    const existing = this.getWorkspace(id);
    if (!existing) return false;
    const linked = settings.linkedAddresses
      ? [...new Set(settings.linkedAddresses)].sort()
      : existing.linkedAddresses;
    const showAmounts = settings.showAmounts ?? existing.showAmounts;
    const result = this.db
      .prepare("UPDATE chat_workspaces SET linked_addresses = ?, show_amounts = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(linked), showAmounts ? 1 : 0, new Date(this.now()).toISOString(), id);
    return result.changes > 0;
  }

  addRoute(route: ChatChannelRoute): void {
    this.db
      .prepare(
        `INSERT INTO chat_routes
          (id, workspace_id, platform, channel_id, event_types, senders, recipients, status, disabled_reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          event_types = excluded.event_types,
          senders = excluded.senders,
          recipients = excluded.recipients,
          status = excluded.status,
          disabled_reason = excluded.disabled_reason,
          updated_at = excluded.updated_at`,
      )
      .run(
        route.id,
        route.workspaceId,
        route.platform,
        route.channelId,
        JSON.stringify(route.eventTypes),
        JSON.stringify(route.senders),
        JSON.stringify(route.recipients),
        route.status,
        route.disabledReason ?? null,
        route.updatedAt,
      );
  }

  private rowToRoute(row: Record<string, unknown>): ChatChannelRoute {
    return {
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      platform: row.platform as ChatPlatform,
      channelId: String(row.channel_id),
      eventTypes: JSON.parse(String(row.event_types)) as ChatAlertType[],
      senders: JSON.parse(String(row.senders)) as string[],
      recipients: JSON.parse(String(row.recipients)) as string[],
      status: row.status === "disabled" ? "disabled" : "active",
      ...(row.disabled_reason ? { disabledReason: String(row.disabled_reason) } : {}),
      updatedAt: String(row.updated_at),
    };
  }

  getRoute(id: string): ChatChannelRoute | null {
    const row = this.db.prepare("SELECT * FROM chat_routes WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToRoute(row) : null;
  }

  listRoutes(workspaceId?: string): ChatChannelRoute[] {
    const rows = (
      workspaceId
        ? this.db.prepare("SELECT * FROM chat_routes WHERE workspace_id = ? ORDER BY id").all(workspaceId)
        : this.db.prepare("SELECT * FROM chat_routes ORDER BY id").all()
    ) as Record<string, unknown>[];
    return rows.map((row) => this.rowToRoute(row));
  }

  updateRouteStatus(id: string, status: ChatChannelRoute["status"], reason?: string): void {
    this.db
      .prepare(
        "UPDATE chat_routes SET status = ?, disabled_reason = ?, updated_at = ? WHERE id = ?",
      )
      .run(status, reason ?? null, new Date(this.now()).toISOString(), id);
  }

  deleteRoute(id: string): boolean {
    const result = this.db.prepare("DELETE FROM chat_routes WHERE id = ?").run(id);
    return result.changes > 0;
  }

  recordDelivery(record: ChatDeliveryRecord): void {
    this.db
      .prepare(
        `INSERT INTO chat_deliveries
          (id, workspace_id, route_id, platform, channel_id, idempotency_key, event_type, status, attempts, status_code, error, next_retry_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
          status = excluded.status,
          attempts = excluded.attempts,
          status_code = excluded.status_code,
          error = excluded.error,
          next_retry_at = excluded.next_retry_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.id,
        record.workspaceId,
        record.routeId,
        record.platform,
        record.channelId,
        record.idempotencyKey,
        record.eventType,
        record.status,
        record.attempts,
        record.statusCode ?? null,
        record.error ?? null,
        record.nextRetryAt ?? null,
        record.createdAt,
        record.updatedAt,
      );
  }

  listDeliveries(workspaceId?: string): ChatDeliveryRecord[] {
    const rows = (
      workspaceId
        ? this.db
            .prepare("SELECT * FROM chat_deliveries WHERE workspace_id = ? ORDER BY created_at")
            .all(workspaceId)
        : this.db.prepare("SELECT * FROM chat_deliveries ORDER BY created_at").all()
    ) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row.id),
      workspaceId: String(row.workspace_id),
      routeId: String(row.route_id),
      platform: row.platform as ChatPlatform,
      channelId: String(row.channel_id),
      idempotencyKey: String(row.idempotency_key),
      eventType: String(row.event_type) as ChatAlertType,
      status: String(row.status) as ChatDeliveryRecord["status"],
      attempts: Number(row.attempts),
      ...(row.status_code !== null ? { statusCode: Number(row.status_code) } : {}),
      ...(row.error ? { error: String(row.error) } : {}),
      ...(row.next_retry_at ? { nextRetryAt: String(row.next_retry_at) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }
}

/** Stable id for a delivery record (not a secret). */
export function deliveryId(workspaceId: string, routeId: string, idempotencyKey: string): string {
  return createHash("sha256")
    .update(`${workspaceId}:${routeId}:${idempotencyKey}`)
    .digest("hex")
    .slice(0, 24);
}
