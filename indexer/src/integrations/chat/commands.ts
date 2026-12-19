import { formatBatchSummary, truncateAddress } from "./format.js";
import type { ChatWorkspace, StreamLookup } from "./types.js";

/** Sliding-window rate limiter keyed by workspace + user. */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit = 10,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  allow(key: string): boolean {
    const current = this.now();
    const cutoff = current - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(current);
    this.hits.set(key, recent);
    return true;
  }

  reset(): void {
    this.hits.clear();
  }
}

export interface CommandDeps {
  lookup: StreamLookup;
  now?: () => number;
}

export interface CommandOutcome {
  ok: boolean;
  text: string;
  status: "ok" | "not_found" | "forbidden" | "bad_request";
}

function isLinked(workspace: ChatWorkspace, stream: { sender: string; recipient: string }): boolean {
  return (
    workspace.linkedAddresses.includes(stream.sender) ||
    workspace.linkedAddresses.includes(stream.recipient)
  );
}

/**
 * Read-only slash command runner shared by Slack and Discord.
 *
 * Every query is scoped to the workspace's linked addresses: a stream whose
 * sender and recipient are not linked to workspace A is invisible to
 * workspace A even if another workspace linked them. No command mutates state.
 */
export async function runChatCommand(
  workspace: ChatWorkspace,
  text: string,
  deps: CommandDeps,
): Promise<CommandOutcome> {
  const clock = deps.now ?? Date.now;
  const parts = text.trim().split(/\s+/).filter(Boolean);
  const command = parts[0]?.toLowerCase();
  if (command === "status") {
    const streamId = parts[1]?.replace(/^#/, "");
    if (!streamId) {
      return { ok: true, status: "ok", text: "Usage: /streampay status <stream_id>" };
    }
    const stream = await deps.lookup.getStream(streamId);
    if (!stream) {
      return { ok: false, status: "not_found", text: `Stream ${streamId} was not found.` };
    }
    if (!isLinked(workspace, stream)) {
      return {
        ok: false,
        status: "forbidden",
        text: `Stream ${streamId} is not linked to this workspace.`,
      };
    }
    const lines = [
      `Stream ${stream.streamId}: ${stream.status}`,
      `${truncateAddress(stream.sender)} → ${truncateAddress(stream.recipient)}`,
    ];
    if (workspace.showAmounts) {
      lines.push(`Deposit: ${stream.deposit} (smallest units)`);
    }
    lines.push(`Ends: ${new Date(stream.endedAt * 1000).toISOString()}`);
    return { ok: true, status: "ok", text: lines.join("\n") };
  }

  if (command === "ending-soon" || command === "ending_soon" || command === "endingsoon") {
    const days = Math.min(90, Math.max(1, Number(parts[1] ?? "7") || 7));
    const cutoff = Math.floor(clock() / 1000) + days * 86_400;
    const nowSeconds = Math.floor(clock() / 1000);
    const streams = await deps.lookup.listStreamsForAddresses(workspace.linkedAddresses, 200);
    const ending = streams
      .filter((s) => isLinked(workspace, s))
      .filter((s) => s.status.toLowerCase() === "active")
      .filter((s) => s.endedAt > nowSeconds && s.endedAt <= cutoff)
      .sort((a, b) => a.endedAt - b.endedAt);
    if (ending.length === 0) {
      return { ok: true, status: "ok", text: `No streams ending in the next ${days} day(s).` };
    }
    const summary = formatBatchSummary(
      `Ending in the next ${days} day(s)`,
      ending.map((s) => ({
        streamId: s.streamId,
        label: `${new Date(s.endedAt * 1000).toISOString().slice(0, 10)} · ${truncateAddress(s.recipient)}`,
      })),
      workspace.platform === "discord" ? 1900 : 3500,
      workspace.network,
    );
    return { ok: true, status: "ok", text: summary.text };
  }

  return {
    ok: true,
    status: "ok",
    text: "Read-only commands: status <stream_id> | ending-soon [days]",
  };
}
