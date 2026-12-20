import { validateWebhookUrl } from "../webhooks/ssrf.js";
import type { IncidentNotifier } from "./service.js";

export type StatusFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface UrlValidationResult {
  safe: boolean;
  reason?: string;
}

export interface ProductionStatusNotifierOptions {
  fetchImpl?: StatusFetchLike;
  /** Resend-compatible email endpoint. */
  emailApiUrl?: string;
  emailApiKey?: string;
  emailFrom?: string;
  timeoutMs?: number;
  validateWebhookUrl?: (url: string) => Promise<UrlValidationResult>;
}

const DEFAULT_EMAIL_API_URL = "https://api.resend.com/emails";
const DEFAULT_TIMEOUT_MS = 10_000;

async function postWithTimeout(
  fetchImpl: StatusFetchLike,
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

/**
 * Production incident notifier for the status service.
 *
 * - Email goes through an HTTP email API (Resend-compatible by default). It is
 *   configured by `STATUS_EMAIL_API_KEY` (or `RESEND_API_KEY`) and
 *   `STATUS_EMAIL_FROM`; without a key it throws so queued rows stay pending
 *   instead of being marked delivered.
 * - Webhooks are POSTed with SSRF validation and the signature headers that
 *   `StatusService.flushNotifications()` builds. A non-2xx response throws so
 *   the queue keeps the row pending and preserves update order.
 */
export class ProductionStatusNotifier implements IncidentNotifier {
  private readonly fetchImpl: StatusFetchLike;
  private readonly emailApiUrl: string;
  private readonly emailApiKey: string | undefined;
  private readonly emailFrom: string | undefined;
  private readonly timeoutMs: number;
  private readonly validateUrl: (url: string) => Promise<UrlValidationResult>;

  constructor(options: ProductionStatusNotifierOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.emailApiUrl = options.emailApiUrl ?? DEFAULT_EMAIL_API_URL;
    this.emailApiKey = options.emailApiKey;
    this.emailFrom = options.emailFrom;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.validateUrl = options.validateWebhookUrl ?? validateWebhookUrl;
  }

  async sendEmail(message: {
    to: string;
    subject: string;
    text: string;
    updateId: string;
    deliveryId: string;
  }): Promise<void> {
    if (!this.emailApiKey || !this.emailFrom) {
      throw new Error("status email delivery is not configured");
    }
    const response = await postWithTimeout(
      this.fetchImpl,
      this.emailApiUrl,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.emailApiKey}`,
          "content-type": "application/json; charset=utf-8",
          "user-agent": "StreamPay-Status/1.0",
        },
        body: JSON.stringify({
          from: this.emailFrom,
          to: [message.to],
          subject: message.subject,
          text: `${message.text}\n\nIncident update: ${message.updateId}\nUnsubscribe: use the link from your subscription confirmation.`,
          headers: { "X-StreamPay-Update-Id": message.updateId },
        }),
        redirect: "manual",
      },
      this.timeoutMs,
    );
    await response.text().catch(() => "");
    if (!response.ok) {
      throw new Error(`status email delivery failed with HTTP ${response.status}`);
    }
  }

  async sendWebhook(message: {
    url: string;
    body: string;
    headers: Record<string, string>;
  }): Promise<void> {
    let validation: UrlValidationResult;
    try {
      validation = await this.validateUrl(message.url);
    } catch {
      validation = { safe: false, reason: "validation failed" };
    }
    if (!validation.safe) {
      throw new Error(`status webhook rejected: ${validation.reason ?? "unsafe URL"}`);
    }
    const response = await postWithTimeout(
      this.fetchImpl,
      message.url,
      {
        method: "POST",
        headers: {
          ...message.headers,
          "user-agent": "StreamPay-Status/1.0",
        },
        body: message.body,
        redirect: "manual",
      },
      this.timeoutMs,
    );
    await response.text().catch(() => "");
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`status webhook delivery failed with HTTP ${response.status}`);
    }
  }
}

export function productionStatusNotifierFromEnv(
  env: Record<string, string | undefined> = process.env,
  fetchImpl?: StatusFetchLike,
): ProductionStatusNotifier {
  const trimmed = (value: string | undefined): string | undefined => {
    const v = value?.trim();
    return v ? v : undefined;
  };
  return new ProductionStatusNotifier({
    fetchImpl,
    emailApiUrl: trimmed(env.STATUS_EMAIL_API_URL) ?? trimmed(env.RESEND_API_URL) ?? DEFAULT_EMAIL_API_URL,
    emailApiKey: trimmed(env.STATUS_EMAIL_API_KEY) ?? trimmed(env.RESEND_API_KEY),
    emailFrom: trimmed(env.STATUS_EMAIL_FROM),
  });
}
