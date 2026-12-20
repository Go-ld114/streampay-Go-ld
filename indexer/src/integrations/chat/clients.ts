import type {
  ChatPlatformClient,
  ChatPlatformResponse,
  ChatWorkspace,
} from "./types.js";

/**
 * Real HTTP clients for the Slack and Discord chat apps (issue #812).
 *
 * Tokens are only ever sent in outbound request headers/bodies to the
 * platform API; they are never logged, returned, or included in error
 * messages. A `fetchImpl` can be injected for tests.
 */
export type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface SlackClientOptions {
  clientId?: string;
  clientSecret?: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
}

export interface DiscordClientOptions {
  clientId?: string;
  clientSecret?: string;
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  try {
    const data: unknown = await response.json();
    return data !== null && typeof data === "object"
      ? (data as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function retryAfterSeconds(
  response: Response,
  data: Record<string, unknown>,
): number | undefined {
  const header = response.headers.get("retry-after");
  if (header !== null) {
    const parsed = Number(header);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  for (const key of ["retry_after", "retryAfter"]) {
    const value = data[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return undefined;
}

function mapSlackError(
  code: string,
  statusCode: number,
  response: Response,
  data: Record<string, unknown>,
): ChatPlatformResponse {
  switch (code) {
    case "channel_not_found":
    case "is_archived":
    case "not_found":
      return { ok: false, statusCode: 404, error: "channel_deleted" };
    case "not_in_channel":
    case "user_not_in_channel":
    case "bot_removed":
    case "missing_scope":
      return { ok: false, statusCode: 403, error: "bot_removed" };
    case "token_revoked":
    case "invalid_auth":
    case "not_authed":
    case "account_inactive":
    case "token_expired":
      return { ok: false, statusCode: 401, error: "token_revoked" };
    case "ratelimited":
      return {
        ok: false,
        statusCode: 429,
        error: "rate_limited",
        ...(retryAfterSeconds(response, data) !== undefined
          ? { retryAfterSeconds: retryAfterSeconds(response, data) }
          : {}),
      };
    case "msg_too_long":
      return { ok: false, statusCode: 413, error: "too_large" };
    default:
      return { ok: false, statusCode, error: "unknown" };
  }
}

/** Slack Web API client: chat.postMessage, auth.revoke and oauth.v2.access. */
export function createSlackClient(options: SlackClientOptions = {}): ChatPlatformClient {
  const base = (options.apiBaseUrl ?? "https://slack.com/api").replace(/\/+$/, "");
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));

  return {
    async postMessage(input: {
      workspace: ChatWorkspace;
      channelId: string;
      text: string;
    }): Promise<ChatPlatformResponse> {
      const token = input.workspace.accessToken;
      if (!token) return { ok: false, statusCode: 401, error: "token_revoked" };
      try {
        const response = await fetchImpl(`${base}/chat.postMessage`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({ channel: input.channelId, text: input.text }),
        });
        const data = await readJson(response);
        if (response.status === 429) {
          return {
            ok: false,
            statusCode: 429,
            error: "rate_limited",
            ...(retryAfterSeconds(response, data) !== undefined
              ? { retryAfterSeconds: retryAfterSeconds(response, data) }
              : {}),
          };
        }
        if (response.status === 401) {
          return { ok: false, statusCode: 401, error: "token_revoked" };
        }
        if (!response.ok) {
          if (response.status === 404) {
            return { ok: false, statusCode: 404, error: "channel_deleted" };
          }
          if (response.status === 403) {
            return { ok: false, statusCode: 403, error: "bot_removed" };
          }
          return { ok: false, statusCode: response.status, error: "unknown" };
        }
        if (data.ok === true) {
          return { ok: true, statusCode: response.status };
        }
        return mapSlackError(
          typeof data.error === "string" ? data.error : "unknown",
          response.status,
          response,
          data,
        );
      } catch {
        return { ok: false, error: "unknown" };
      }
    },

    async revokeToken(workspace: ChatWorkspace): Promise<void> {
      const token = workspace.accessToken;
      if (!token) return;
      await fetchImpl(`${base}/auth.revoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
    },

    async exchangeCode(input: { code: string; redirectUri: string }) {
      if (!options.clientId || !options.clientSecret) {
        throw new Error("Slack client credentials are not configured");
      }
      const form = new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        code: input.code,
        redirect_uri: input.redirectUri,
      });
      const response = await fetchImpl(`${base}/oauth.v2.access`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      const data = await readJson(response);
      const accessToken = data.access_token;
      const team = data.team as { id?: unknown; name?: unknown } | undefined;
      if (
        !response.ok ||
        data.ok !== true ||
        typeof accessToken !== "string" ||
        typeof team?.id !== "string" ||
        team.id.length === 0
      ) {
        const code = typeof data.error === "string" ? data.error : `http_${response.status}`;
        throw new Error(`Slack OAuth exchange failed: ${code}`);
      }
      return {
        accessToken,
        externalId: team.id,
        name: typeof team.name === "string" && team.name.length > 0 ? team.name : team.id,
      };
    },
  };
}

/** Discord REST API client: channel message post, token revoke and OAuth token exchange. */
export function createDiscordClient(options: DiscordClientOptions = {}): ChatPlatformClient {
  const base = (options.apiBaseUrl ?? "https://discord.com/api/v10").replace(/\/+$/, "");
  const fetchImpl: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));

  return {
    async postMessage(input: {
      workspace: ChatWorkspace;
      channelId: string;
      text: string;
    }): Promise<ChatPlatformResponse> {
      const token = input.workspace.accessToken;
      if (!token) return { ok: false, statusCode: 401, error: "token_revoked" };
      try {
        const response = await fetchImpl(
          `${base}/channels/${encodeURIComponent(input.channelId)}/messages`,
          {
            method: "POST",
            headers: {
              authorization: `Bot ${token}`,
              "content-type": "application/json; charset=utf-8",
            },
            body: JSON.stringify({ content: input.text }),
          },
        );
        const data = await readJson(response);
        if (response.ok) {
          return { ok: true, statusCode: response.status };
        }
        if (response.status === 429) {
          return {
            ok: false,
            statusCode: 429,
            error: "rate_limited",
            ...(retryAfterSeconds(response, data) !== undefined
              ? { retryAfterSeconds: retryAfterSeconds(response, data) }
              : {}),
          };
        }
        if (response.status === 401) {
          return { ok: false, statusCode: 401, error: "token_revoked" };
        }
        const discordCode = typeof data.code === "number" ? data.code : undefined;
        if (
          response.status === 404 ||
          discordCode === 10003
        ) {
          return { ok: false, statusCode: 404, error: "channel_deleted" };
        }
        if (
          response.status === 403 ||
          discordCode === 50001 ||
          discordCode === 50013
        ) {
          return { ok: false, statusCode: 403, error: "bot_removed" };
        }
        if (discordCode === 50035) {
          return { ok: false, statusCode: 413, error: "too_large" };
        }
        return { ok: false, statusCode: response.status, error: "unknown" };
      } catch {
        return { ok: false, error: "unknown" };
      }
    },

    async revokeToken(workspace: ChatWorkspace): Promise<void> {
      const token = workspace.accessToken;
      if (!token || !options.clientId || !options.clientSecret) return;
      const form = new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        token,
        token_type_hint: "access_token",
      });
      await fetchImpl(`${base}/oauth2/token/revoke`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
    },

    async exchangeCode(input: { code: string; redirectUri: string }) {
      if (!options.clientId || !options.clientSecret) {
        throw new Error("Discord client credentials are not configured");
      }
      const form = new URLSearchParams({
        client_id: options.clientId,
        client_secret: options.clientSecret,
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
      });
      const response = await fetchImpl(`${base}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      const data = await readJson(response);
      const accessToken = data.access_token;
      if (!response.ok || typeof accessToken !== "string") {
        const code = typeof data.error === "string" ? data.error : `http_${response.status}`;
        throw new Error(`Discord OAuth exchange failed: ${code}`);
      }
      let guildId: string | undefined;
      let guildName: string | undefined;
      const guild = data.guild as { id?: unknown; name?: unknown } | undefined;
      if (typeof guild?.id === "string" && guild.id.length > 0) {
        guildId = guild.id;
        guildName = typeof guild.name === "string" ? guild.name : guild.id;
      }
      if (!guildId) {
        const guildsResponse = await fetchImpl(`${base}/users/@me/guilds`, {
          headers: { authorization: `Bearer ${accessToken}` },
        });
        if (guildsResponse.ok) {
          const guilds: unknown = await guildsResponse.json().catch(() => []);
          if (Array.isArray(guilds) && guilds.length > 0) {
            const first = guilds[0] as { id?: unknown; name?: unknown };
            if (typeof first.id === "string" && first.id.length > 0) {
              guildId = first.id;
              guildName = typeof first.name === "string" ? first.name : first.id;
            }
          }
        }
      }
      if (!guildId) {
        throw new Error("Discord OAuth exchange returned no guild; install the app in a server");
      }
      return {
        accessToken,
        externalId: guildId,
        name: guildName ?? guildId,
      };
    },
  };
}
