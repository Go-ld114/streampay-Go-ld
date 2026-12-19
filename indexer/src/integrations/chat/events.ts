import type Database from "better-sqlite3";

import type { DecodedEvent, EventValue, Stream } from "../../types.js";
import type { ChatAlertEvent, ChatAlertType, StreamLookup, StreamLookupView } from "./types.js";

function eventText(value: EventValue | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return String(value);
  return undefined;
}

function streamEndSeconds(endTime: string | null): number {
  if (!endTime) return 0;
  const numeric = Number(endTime);
  if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
  const parsed = Date.parse(endTime);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : 0;
}

export function streamViewFromProjection(stream: Stream): StreamLookupView {
  return {
    streamId: stream.streamId,
    sender: stream.sender ?? "",
    recipient: stream.recipient ?? "",
    token: stream.token ?? "",
    deposit: stream.deposit ?? "0",
    endedAt: streamEndSeconds(stream.endTime),
    status: stream.status,
  };
}

/**
 * Read-only stream lookup backed by the indexer projections. Slash commands
 * call this; the workspace linked-address scope is enforced by the command
 * runner, so this lookup must never widen it.
 */
export function storeChatLookup(store: {
  db: Database.Database;
  getStream(id: string): Stream | undefined;
}): StreamLookup {
  return {
    async getStream(streamId: string): Promise<StreamLookupView | null> {
      const stream = store.getStream(streamId);
      return stream ? streamViewFromProjection(stream) : null;
    },
    async listStreamsForAddresses(addresses: string[], limit: number): Promise<StreamLookupView[]> {
      const unique = [...new Set(addresses.filter((a) => a.length > 0))];
      if (unique.length === 0) return [];
      const placeholders = unique.map(() => "?").join(",");
      const capped = Math.max(1, Math.min(500, Math.floor(limit)));
      const rows = store.db
        .prepare(
          `SELECT stream_id, sender, recipient, token, deposit, end_time, status
           FROM streams
           WHERE sender IN (${placeholders}) OR recipient IN (${placeholders})
           ORDER BY CAST(end_time AS INTEGER) ASC, stream_id ASC
           LIMIT ?`,
        )
        .all(...unique, ...unique, capped) as Array<{
        stream_id: string;
        sender: string | null;
        recipient: string | null;
        token: string | null;
        deposit: string | null;
        end_time: string | null;
        status: string;
      }>;
      return rows.map((row) => ({
        streamId: row.stream_id,
        sender: row.sender ?? "",
        recipient: row.recipient ?? "",
        token: row.token ?? "",
        deposit: row.deposit ?? "0",
        endedAt: streamEndSeconds(row.end_time),
        status: row.status,
      }));
    },
  };
}

const ALERT_TYPES: Record<string, ChatAlertType> = {
  stream_created: "stream_created",
  streams_created: "stream_created",
  withdrawn: "withdrawal",
  batch_withdraw_summary: "withdrawal",
  stream_cancelled: "cancelled",
  stream_paused: "paused",
};

/**
 * Maps a decoded contract event to a chat alert. The idempotency key comes
 * from the journalled event id, so re-processing the same event can never
 * double-post. Amounts stay decimal strings (smallest units).
 */
export function chatAlertEventFromEvent(
  event: DecodedEvent,
  stream?: Stream,
): ChatAlertEvent | null {
  const type = ALERT_TYPES[event.name];
  if (!type) return null;
  const streamId = String(event.streamId ?? stream?.streamId ?? "");
  const sender = eventText(event.data["sender"]) ?? stream?.sender ?? "";
  const recipient = eventText(event.data["recipient"]) ?? stream?.recipient ?? "";
  if (!sender || !recipient) return null;
  const amount =
    type === "withdrawal"
      ? eventText(event.data["amount"]) ?? eventText(event.data["withdrawn"]) ?? eventText(event.data["total"])
      : eventText(event.data["deposit"]) ?? eventText(event.data["amount"]);
  const batchSizeRaw = Number(event.data["count"] ?? event.data["batch_size"] ?? NaN);
  return {
    idempotencyKey: `event:${event.id}`,
    type,
    streamId,
    sender,
    recipient,
    token: eventText(event.data["token"]) ?? stream?.token ?? "",
    ...(amount !== undefined ? { amount } : {}),
    ...(Number.isFinite(batchSizeRaw) && batchSizeRaw > 1 ? { batchSize: batchSizeRaw } : {}),
    occurredAt: event.ledgerClosedAt,
  };
}
