import type { StreamStore } from "../../store.js";
import type { DecodedEvent, Stream } from "../../types.js";
import { deliverAlertEvent, type DeliverAlertResult } from "./delivery.js";
import { chatAlertEventFromEvent } from "./events.js";
import type { ChatStore } from "./store.js";
import type { ChatPlatform, ChatPlatformClient } from "./types.js";

export interface ChatAlertWiringDeps {
  chatStore: ChatStore;
  clients: Partial<Record<ChatPlatform, ChatPlatformClient>>;
  now?: () => number;
  onError?: (message: string, error: unknown) => void;
}

export interface ChatAlertWiring {
  /** Handles one decoded event and resolves after the delivery attempt. */
  handleEvent(event: DecodedEvent, stream?: Stream): Promise<DeliverAlertResult | null>;
  /** Waits for all in-flight deliveries started by the store listener. */
  flush(): Promise<void>;
  /** Removes the store listener. */
  dispose(): void;
}

type EventSource = Pick<StreamStore, "on" | "off" | "getStream">;

/**
 * Wires decoded indexer events to chat alerts. The store listener starts a
 * delivery for every alert-mapped event; the event id is the outbox
 * idempotency key, and `chat_dedupe` persists it, so replaying the same event
 * after a restart never posts it twice.
 *
 * Extracted from `run()` so integration tests can exercise the real store
 * listener, mapping, formatter, platform client and dedupe store together.
 */
export function wireChatAlertDelivery(store: EventSource, deps: ChatAlertWiringDeps): ChatAlertWiring {
  const inFlight = new Set<Promise<void>>();

  const handleEvent = async (
    event: DecodedEvent,
    stream?: Stream,
  ): Promise<DeliverAlertResult | null> => {
    try {
      const alert = chatAlertEventFromEvent(
        event,
        stream ?? (event.streamId ? store.getStream(event.streamId) : undefined),
      );
      if (!alert) return null;
      return await deliverAlertEvent({
        event: alert,
        store: deps.chatStore,
        clients: deps.clients,
        now: deps.now,
      });
    } catch (error) {
      deps.onError?.("[indexer] chat alert delivery failed:", error);
      return null;
    }
  };

  const listener = (event: DecodedEvent, stream?: Stream): void => {
    const task = handleEvent(event, stream).then(
      () => undefined,
      (error: unknown) => {
        deps.onError?.("[indexer] chat alert delivery failed:", error);
      },
    );
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  };
  store.on("event", listener);

  return {
    handleEvent,
    async flush(): Promise<void> {
      while (inFlight.size > 0) {
        await Promise.all([...inFlight]);
      }
    },
    dispose(): void {
      store.off("event", listener);
    },
  };
}
