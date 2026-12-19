import type { ChatAlertEvent, ChatMessage, ChatWorkspace } from "./types.js";

/** Platform message-size limits (safe margins under Slack 4000 / Discord 2000). */
export const SLACK_MESSAGE_LIMIT = 3500;
export const DISCORD_MESSAGE_LIMIT = 1900;

/** Truncates an address to `HEAD…TAIL` so chat never exposes the full key. */
export function truncateAddress(address: string, head = 6, tail = 4): string {
  if (address.length <= head + tail + 1) return address;
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

export function explorerUrl(
  streamId: string,
  network: ChatWorkspace["network"],
): string {
  const segment = network === "public" ? "public" : "testnet";
  return `https://stellar.expert/explorer/${segment}/stream/${encodeURIComponent(streamId)}`;
}

function explorerLink(streamId: string, network: ChatWorkspace["network"]): string {
  return explorerUrl(streamId, network);
}

const TITLES: Record<ChatAlertEvent["type"], string> = {
  stream_created: "Stream created",
  withdrawal: "Withdrawal",
  cancelled: "Stream cancelled",
  paused: "Stream paused",
  low_runway: "Low runway",
};

/**
 * Formats one alert for chat. Addresses are always truncated; amounts are
 * shown only when the workspace has explicitly opted in (`showAmounts`),
 * otherwise the amount is omitted (not just masked) so it cannot leak.
 */
export function formatChatAlert(
  event: ChatAlertEvent,
  workspace: Pick<ChatWorkspace, "showAmounts" | "network">,
  limit = SLACK_MESSAGE_LIMIT,
): ChatMessage {
  const lines: string[] = [];
  lines.push(`*${TITLES[event.type]}* — stream ${event.streamId}`);
  lines.push(
    `From ${truncateAddress(event.sender)} → ${truncateAddress(event.recipient)}`,
  );
  if (workspace.showAmounts && event.amount !== undefined) {
    lines.push(`Amount: ${event.amount} (smallest units)`);
  }
  if (event.type === "low_runway" && event.runwaySeconds !== undefined) {
    lines.push(`Runway left: ${event.runwaySeconds}s`);
  }
  if (event.batchSize !== undefined && event.batchSize > 1) {
    lines.push(`Batch: ${event.batchSize} streams affected`);
  }
  lines.push(explorerLink(event.streamId, workspace.network));
  lines.push(`Event ${event.idempotencyKey}`);

  const full = lines.join("\n");
  if (full.length <= limit) return { text: full, truncated: false };
  const marker = "\n… (message truncated)";
  return {
    text: full.slice(0, Math.max(0, limit - marker.length)) + marker,
    truncated: true,
  };
}

/**
 * Formats a long batch as a summary instead of dropping alerts silently:
 * the first `maxItems` rows are listed, the rest are counted. The final text
 * always fits `limit`.
 */
export function formatBatchSummary(
  title: string,
  rows: { streamId: string; label: string }[],
  limit: number,
  network: ChatWorkspace["network"] = "testnet",
): ChatMessage {
  const header = `*${title}* (${rows.length})`;
  const footerBudget = 120;
  const out: string[] = [header];
  let used = header.length;
  let shown = 0;
  for (const row of rows) {
    const line = `• ${row.streamId} — ${row.label}`;
    if (used + line.length + footerBudget > limit) break;
    out.push(line);
    used += line.length + 1;
    shown += 1;
  }
  if (shown < rows.length) {
    out.push(`… and ${rows.length - shown} more (see the dashboard for the full list)`);
  }
  out.push(explorerLink(rows[0]?.streamId ?? "1", network));
  const text = out.join("\n");
  return { text: text.slice(0, limit), truncated: shown < rows.length };
}

/** Platform-specific limit for formatting. */
export function messageLimit(platform: "slack" | "discord"): number {
  return platform === "slack" ? SLACK_MESSAGE_LIMIT : DISCORD_MESSAGE_LIMIT;
}
