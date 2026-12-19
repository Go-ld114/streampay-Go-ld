import type { ChatPlatformClient, ChatPlatformResponse, ChatWorkspace } from "./types.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 10_000;

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function retryAfterSeconds(response: Response, body: Record<string, unknown>): number {
  const fromBody = Number(body.retry_after);
  if (Number.isFinite(fromBody) && fromBody > 0) return Math.ceil(fromBody);
  const header = Number(response.headers.get("retry-after"));
  if (Number.isFinite(header) && header > 0) return Math.ceil(header);
  return 30;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface SlackClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  apiBase?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * Production Slack Web API client. It posts formatted alerts, exchanges OAuth
 * codes at install, and revokes the bot token on uninstall. No secrets are
 * logged; failures map to the delivery statuses the routing layer handles.
 */
export class SlackClient implements ChatPlatformClient {
  private readonly apiBase: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(private readonly config: SlackClientConfig) {
    this.apiBase = (config.apiBase ?? "https://slack.com/api").replace(/\/$/, "");
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async postMessage(input: {
    workspace: ChatWorkspace;
    channelId: string;
    text: string;
  }): Promise<ChatPlatformResponse> {
    const response = await fetchWithTimeout(
      this.fetchImpl,
      `${this.apiBase}/chat.postMessage`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${input.workspace.accessToken ?? ""}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          channel: input.channelId,
          text: input.text,
          mrkdwn: true,
          unfurl_links: false,
          unfurl_media: false,
        }),
        redirect: "manual",
      },
      this.timeoutMs,
    );
    if (response.status === 429) {
      const body = await readJson(response);
      return { ok: false, statusCode: 429, error: "rate_limited", retryAfterSeconds: retryAfterSeconds(response, body) };
    }
    if (response.status === 401) return { ok: false, statusCode: 401, error: "token_revoked" };
    if (response.status === 404) return { ok: false, statusCode: 404, error: "channel_deleted" };
    const body = await readJson(response);
    if (response.ok && body.ok === true) return { ok: true, statusCode: response.status };
    const error = typeof body.error === "string" ? body.error : "";
    if (error === "ratelimited") {
      return { ok: false, statusCode: response.status, error: "rate_limited", retryAfterSeconds: retryAfterSeconds(response, body) };
    }
    if (error === "channel_not_found" || error === "is_archived" || error === "not_in_channel") {
      return { ok: false, statusCode: response.status, error: error === "not_in_channel" ? "bot_removed" : "channel_deleted" };
    }
    if (error === "token_revoked" || error === "invalid_auth" || error === "token_expired" || error === "account_inactive" || error === "not_authed") {
      return { ok: false, statusCode: response.status, error: "token_revoked" };
    }
    if (error === "msg_too_long") return { ok: false, statusCode: response.status, error: "too_large" };
    return { ok: false, statusCode: response.status, error: "unknown" };
  }

  async revokeToken(workspace: ChatWorkspace): Promise<void> {
    const response = await fetchWithTimeout(
      this.fetchImpl,
      `${this.apiBase}/auth.revoke`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${workspace.accessToken ?? ""}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ token: workspace.accessToken ?? "" }).toString(),
        redirect: "manual",
      },
      this.timeoutMs,
    );
    await response.text().catch(() => "");
  }

  async exchangeCode(input: { code: string; redirectUri: string }): Promise<{
    accessToken: string;
    externalId: string;
    name: string;
  }> {
    const response = await fetchWithTimeout(
      this.fetchImpl,
      `${this.apiBase}/oauth.v2.access`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          code: input.code,
          redirect_uri: input.redirectUri,
        }).toString(),
        redirect: "manual",
      },
      this.timeoutMs,
    );
    const body = await readJson(response);
    if (!response.ok || body.ok !== true || typeof body.access_token !== "string") {
      throw new Error(`Slack OAuth exchange failed: ${typeof body.error === "string" ? body.error : response.status}`);
    }
    const team = (body.team ?? {}) as Record<string, unknown>;
    if (typeof team.id !== "string" || team.id === "") {
      throw new Error("Slack OAuth response did not include a team id");
    }
    return {
      accessToken: body.access_token,
      externalId: team.id,
      name: typeof team.name === "string" && team.name !== "" ? team.name : "Slack workspace",
    };
  }
}

export interface DiscordClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  apiBase?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * Production Discord REST client (v10 API). It posts alerts to a channel and
 * exchanges OAuth codes; the guild id comes from the callback's `guild_id`.
 */
export class DiscordClient implements ChatPlatformClient {
  private readonly apiBase: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(private readonly config: DiscordClientConfig) {
    this.apiBase = (config.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async postMessage(input: {
    workspace: ChatWorkspace;
    channelId: string;
    text: string;
  }): Promise<ChatPlatformResponse> {
    const response = await fetchWithTimeout(
      this.fetchImpl,
      `${this.apiBase}/channels/${encodeURIComponent(input.channelId)}/messages`,
      {
        method: "POST",
        headers: {
          authorization: `Bot ${input.workspace.accessToken ?? ""}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ content: input.text, allowed_mentions: { parse: [] } }),
        redirect: "manual",
      },
      this.timeoutMs,
    );
    const body = await readJson(response);
    if (response.ok) return { ok: true, statusCode: response.status };
    if (response.status === 429) {
      return { ok: false, statusCode: 429, error: "rate_limited", retryAfterSeconds: retryAfterSeconds(response, body) };
    }
    if (response.status === 401) return { ok: false, statusCode: 401, error: "token_revoked" };
    if (response.status === 404) return { ok: false, statusCode: 404, error: "channel_deleted" };
    if (response.status === 403) return { ok: false, statusCode: 403, error: "bot_removed" };
    if (response.status === 400 && Number(body.code) === 50035) {
      return { ok: false, statusCode: 400, error: "too_large" };
    }
    return { ok: false, statusCode: response.status, error: "unknown" };
  }

  async exchangeCode(input: { code: string; redirectUri: string; externalId?: string }): Promise<{
    accessToken: string;
    externalId: string;
    name: string;
  }> {
    const response = await fetchWithTimeout(
      this.fetchImpl,
      `${this.apiBase}/oauth2/token`,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
          grant_type: "authorization_code",
          code: input.code,
          redirect_uri: input.redirectUri,
        }).toString(),
        redirect: "manual",
      },
      this.timeoutMs,
    );
    const body = await readJson(response);
    if (!response.ok || typeof body.access_token !== "string") {
      throw new Error(`Discord OAuth exchange failed: HTTP ${response.status}`);
    }
    const guild = (body.guild ?? {}) as Record<string, unknown>;
    const externalId = input.externalId ?? (typeof guild.id === "string" ? guild.id : "");
    if (!externalId) throw new Error("Discord OAuth callback is missing guild_id");
    return {
      accessToken: body.access_token,
      externalId,
      name: typeof guild.name === "string" && guild.name !== "" ? guild.name : "Discord server",
    };
  }
}
