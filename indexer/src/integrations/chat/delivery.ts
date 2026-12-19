import { deliveryId, type ChatStore } from "./store.js";
import { formatChatAlert, messageLimit } from "./format.js";
import type {
  ChatAlertEvent,
  ChatChannelRoute,
  ChatDeliveryRecord,
  ChatPlatformClient,
  ChatWorkspace,
} from "./types.js";

/** True when the route's event/filter configuration matches the alert. */
export function routeMatches(route: ChatChannelRoute, event: ChatAlertEvent): boolean {
  if (route.status !== "active") return false;
  if (route.eventTypes.length > 0 && !route.eventTypes.includes(event.type)) return false;
  if (route.senders.length > 0 && !route.senders.includes(event.sender)) return false;
  if (route.recipients.length > 0 && !route.recipients.includes(event.recipient)) return false;
  return true;
}

export function dedupeKey(
  workspaceId: string,
  routeId: string,
  idempotencyKey: string,
): string {
  return `chat:${workspaceId}:${routeId}:${idempotencyKey}`;
}

export interface DeliverAlertOptions {
  event: ChatAlertEvent;
  store: ChatStore;
  clients: Partial<Record<ChatWorkspace["platform"], ChatPlatformClient>>;
  now?: () => number;
}

export interface DeliverAlertResult {
  deliveries: ChatDeliveryRecord[];
}

/**
 * Routes one alert event to every matching active channel across installed
 * workspaces. Dedupe is claimed per (workspace, route, outbox idempotency
 * key) before any post, so replaying the same outbox row never double-posts.
 * On a retryable failure (429 / transport error) the dedupe claim is released
 * so the outbox retry can attempt again; on permanent platform failures the
 * route/workspace is disabled and the delivery status shows why.
 */
export async function deliverAlertEvent(
  options: DeliverAlertOptions,
): Promise<DeliverAlertResult> {
  const clock = options.now ?? Date.now;
  const deliveries: ChatDeliveryRecord[] = [];
  const nowIso = () => new Date(clock()).toISOString();

  for (const workspace of options.store.listWorkspaces()) {
    if (workspace.status !== "active") continue;
    if (!workspace.accessToken) continue;
    const client = options.clients[workspace.platform];
    if (!client) continue;
    const routes = options.store.listRoutes(workspace.id).filter((r) => routeMatches(r, options.event));
    for (const route of routes) {
      const key = dedupeKey(workspace.id, route.id, options.event.idempotencyKey);
      const id = deliveryId(workspace.id, route.id, options.event.idempotencyKey);
      const base: ChatDeliveryRecord = {
        id,
        workspaceId: workspace.id,
        routeId: route.id,
        platform: workspace.platform,
        channelId: route.channelId,
        idempotencyKey: options.event.idempotencyKey,
        eventType: options.event.type,
        status: "failed",
        attempts: 1,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      if (!options.store.claim(key)) {
        deliveries.push({ ...base, status: "deduped", error: "already delivered" });
        continue;
      }
      const message = formatChatAlert(options.event, workspace, messageLimit(workspace.platform));
      try {
        const response = await client.postMessage({
          workspace,
          channelId: route.channelId,
          text: message.text,
        });
        if (response.ok) {
          const record: ChatDeliveryRecord = { ...base, status: "delivered", updatedAt: nowIso() };
          options.store.recordDelivery(record);
          deliveries.push(record);
          continue;
        }
        if (response.error === "rate_limited" || response.statusCode === 429) {
          options.store.release?.(key);
          const retryAfter = Math.max(1, response.retryAfterSeconds ?? 30);
          const record: ChatDeliveryRecord = {
            ...base,
            status: "rate_limited",
            statusCode: response.statusCode ?? 429,
            error: response.error ?? "rate_limited",
            nextRetryAt: new Date(clock() + retryAfter * 1000).toISOString(),
            updatedAt: nowIso(),
          };
          options.store.recordDelivery(record);
          deliveries.push(record);
          continue;
        }
        if (
          response.error === "channel_deleted" ||
          response.error === "bot_removed" ||
          response.statusCode === 404 ||
          response.statusCode === 410 ||
          response.statusCode === 403
        ) {
          const reason = response.error ?? "channel unavailable";
          options.store.updateRouteStatus(route.id, "disabled", reason);
          const record: ChatDeliveryRecord = {
            ...base,
            status: "disabled",
            statusCode: response.statusCode,
            error: reason,
            updatedAt: nowIso(),
          };
          options.store.recordDelivery(record);
          deliveries.push(record);
          continue;
        }
        if (response.error === "token_revoked" || response.statusCode === 401) {
          options.store.setWorkspaceStatus(workspace.id, "revoked");
          const record: ChatDeliveryRecord = {
            ...base,
            status: "disabled",
            statusCode: response.statusCode ?? 401,
            error: "token_revoked",
            updatedAt: nowIso(),
          };
          options.store.recordDelivery(record);
          deliveries.push(record);
          continue;
        }
        options.store.release?.(key);
        const record: ChatDeliveryRecord = {
          ...base,
          status: "failed",
          statusCode: response.statusCode,
          error: response.error ?? "unknown",
          nextRetryAt: new Date(clock() + 30_000).toISOString(),
          updatedAt: nowIso(),
        };
        options.store.recordDelivery(record);
        deliveries.push(record);
      } catch (error) {
        options.store.release?.(key);
        const record: ChatDeliveryRecord = {
          ...base,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          nextRetryAt: new Date(clock() + 30_000).toISOString(),
          updatedAt: nowIso(),
        };
        options.store.recordDelivery(record);
        deliveries.push(record);
      }
    }
  }
  return { deliveries };
}
