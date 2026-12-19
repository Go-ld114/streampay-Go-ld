import { timingSafeEqual } from "node:crypto";

/**
 * Shared bearer-token check for operator/admin routes (status admin routes,
 * chat workspace setup, linked-address updates and uninstall). The
 * `Authorization: Bearer <token>` value is compared in constant time. With no
 * configured token every request is rejected, so an unconfigured deployment
 * never exposes admin routes.
 */
export function bearerMatches(
  headers: Record<string, string | string[] | undefined>,
  token: string | undefined,
): boolean {
  if (!token) return false;
  const header = headers.authorization ?? headers.Authorization;
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return false;
  const match = /^Bearer[ \t]+(\S.*)$/i.exec(raw.trim());
  if (!match) return false;
  const actual = Buffer.from(match[1], "utf8");
  const expected = Buffer.from(token, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
