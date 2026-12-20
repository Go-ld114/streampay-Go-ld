import type { DecodedEvent, EventValue, Stream } from "../../types.js";
import { deliverAlertEvent, type DeliverAlertResult } from "./delivery.js";
import type { ChatStore } from "./store.js";
import type {
  ChatAlertEvent,
  ChatAlertType,
  ChatPlatform,
  ChatPlatformClient,
} from "./types.js";

function valueString(value: EventValue | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return String(value);
  }
  return undefined;
}

/** Maps a decoded chain event to the chat alert shape, or null if not alertable. */
export function mapDecodedEventToChatAlert(
  event: DecodedEvent,
  stream: Stream | undefined,
  nowMs: number = Date.now(),
): ChatAlertEvent | null {
  if (!event.streamId) return null;
  const name = event.name.toLowerCase();
  let type: ChatAlertType;
  let amount: string | undefined;
  let runwaySeconds: string | undefined;

  switch (name) {
    case "stream_created":
    case "created":
    case "create":
      type = "stream_created";
      amount = valueString(event.data.deposit) ?? stream?.deposit ?? undefined;
      break;
    case "withdrawn":
    case "withdrawal":
      type = "withdrawal";
      amount = valueString(event.data.amount) ?? (stream ? stream.withdrawn : undefined);
      break;
    case "stream_cancelled":
    case "cancelled":
    case "canceled":
    case "cancel":
      type = "cancelled";
      amount = valueString(event.data.recipient_amount) ?? stream?.recipient_amount ?? undefined;
      break;
    case "stream_paused":
    case "paused":
    case "pause":
      type = "paused";
      break;
    case "stream_ending_soon":
    case "ending_soon":
    case "ending-soon":
      type = "low_runway";
      if (stream) {
        const endSeconds = Number(stream.endTime ?? 0);
        runwaySeconds = String(Math.max(0, endSeconds - Math.floor(nowMs / 1000)));
      } else if (valueString(event.data.runway_seconds) !== undefined) {
        runwaySeconds = valueString(event.data.runway_seconds);
      }
      break;
    default:
      return null;
  }

  const sender = stream?.sender ?? valueString(event.data.sender) ?? "";
  const recipient = stream?.recipient ?? valueString(event.data.recipient) ?? "";
  const token = stream?.token ?? valueString(event.data.token) ?? "";
  if (!sender || !recipient || !token) return null;

  return {
    idempotencyKey: event.id,
    type,
    streamId: event.streamId,
    sender,
    recipient,
    token,
    ...(amount !== undefined ? { amount } : {}),
    ...(runwaySeconds !== undefined ? { runwaySeconds } : {}),
    occurredAt: event.ledgerClosedAt || new Date(nowMs).toISOString(),
  };
}

export interface ChatAlertListenerDeps {
  store: ChatStore;
  clients: Partial<Record<ChatPlatform, ChatPlatformClient>>;
  streamStore: { getStream(id: string): Stream | undefined };
  now?: () => number;
  onDelivery?: (result: DeliverAlertResult) => void;
  onError?: (error: unknown) => void;
}

/**
 * StreamStore `event` listener that delivers chat alerts for live indexed
 * stream events. Delivery runs asynchronously and is keyed by the event id
 * (the outbox idempotency key), so replays never double-post.
 */
export function createChatAlertListener(
  deps: ChatAlertListenerDeps,
): (event: DecodedEvent, stream?: Stream) => void {
  return (event, stream) => {
    const now = deps.now ?? Date.now;
    const resolvedStream = stream ?? (event.streamId ? deps.streamStore.getStream(event.streamId) : undefined);
    const alert = mapDecodedEventToChatAlert(event, resolvedStream, now());
    if (!alert) return;
    void deliverAlertEvent({
      event: alert,
      store: deps.store,
      clients: deps.clients,
      now,
    })
      .then((result) => deps.onDelivery?.(result))
      .catch((error: unknown) => deps.onError?.(error));
  };
}
