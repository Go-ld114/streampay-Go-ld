import type { StreamStore } from "../../store.js";
import type { Stream } from "../../types.js";
import type { StreamLookup, StreamLookupView } from "./types.js";

function toLookupView(stream: Stream): StreamLookupView {
  return {
    streamId: stream.streamId,
    sender: stream.sender ?? "",
    recipient: stream.recipient ?? "",
    token: stream.token ?? "",
    deposit: stream.deposit ?? "0",
    endedAt: Number(stream.endTime ?? 0),
    status: stream.status,
  };
}

/**
 * Read-only `StreamLookup` backed by the indexer's `streams` projection.
 * Chat slash commands read through this adapter so they are always scoped to
 * what the indexer actually projects.
 */
export function createStreamLookup(store: Pick<StreamStore, "getStream" | "listAddress">): StreamLookup {
  return {
    async getStream(streamId: string): Promise<StreamLookupView | null> {
      const stream = store.getStream(streamId);
      return stream ? toLookupView(stream) : null;
    },
    async listStreamsForAddresses(addresses: string[], limit: number): Promise<StreamLookupView[]> {
      const seen = new Set<string>();
      const out: StreamLookupView[] = [];
      for (const address of addresses) {
        for (const stream of store.listAddress(address)) {
          if (seen.has(stream.streamId)) continue;
          seen.add(stream.streamId);
          out.push(toLookupView(stream));
          if (out.length >= limit) return out;
        }
      }
      return out;
    },
  };
}
