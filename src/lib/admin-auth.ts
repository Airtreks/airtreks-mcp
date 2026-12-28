/**
 * Who may call /stats and /keys (AIR-1541).
 *
 * The admin secret is accepted in the X-Stats-Key header only. A secret in a URL ends up in
 * request logs, browser history and chat transcripts, and it once sat in plain text in a wiki page.
 * Wrong guesses are counted per address so a secret cannot be guessed at speed, and a secret
 * that is too short to be random is reported at startup.
 */

import { safeEqual } from "./secure.js";
import { checkRateLimit, peekRateLimit } from "./rate-limit.js";

/** Wrong secrets one address may send a day before it is refused outright. */
export const ADMIN_FAILURES_PER_DAY = 10;
export const MIN_SECRET_LENGTH = 32;

export type AdminVerdict = "ok" | "denied" | "locked" | "unset";

export function checkAdmin(headerValue: unknown, secret: string, ip: string): AdminVerdict {
  if (!secret) return "unset";
  const bucket = `adminfail:${ip}`;
  // Refuse before comparing, so a locked-out address learns nothing more from further guesses.
  if (!peekRateLimit(bucket, ADMIN_FAILURES_PER_DAY).allowed) return "locked";
  const provided = typeof headerValue === "string" ? headerValue : "";
  if (provided && safeEqual(provided, secret)) return "ok";
  checkRateLimit(bucket, ADMIN_FAILURES_PER_DAY);
  return "denied";
}

/** A line for the log when the configured secret is too short to be a random one. */
export function weakSecretWarning(name: string, value: string | undefined): string | null {
  if (!value) return null;
  return value.length < MIN_SECRET_LENGTH
    ? `[security] ${name} is only ${value.length} characters. Use at least ${MIN_SECRET_LENGTH} random ones (for example 24 random bytes as hex).`
    : null;
}
