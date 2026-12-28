/**
 * How many trip requests one caller, and one email address, may create a day.
 *
 * Submitting a trip unlocks live pricing (AIR-1538), so a scraper has a reason
 * to submit junk trips, each of which lands in front of a consultant and sends
 * an email to the address given. These caps keep that small. A rejected call is
 * not charged to either bucket. Counted in memory: a deploy resets them, which
 * only means a spammer gets a few more tries.
 */

import { createHash } from "node:crypto";
import { checkRateLimit, peekRateLimit } from "./rate-limit.js";

/** Trips a day per kind of caller. A shared AI-platform pool holds many people, so it gets the most. */
export const TRIP_LIMIT_PER_CONVERSATION_OR_IP = 5;
export const TRIP_LIMIT_PER_KEY = 20;
export const TRIP_LIMIT_PER_POOL = 300;
/** Trips a day that may name one email address. */
export const TRIP_LIMIT_PER_EMAIL = 6;

function callerLimit(caller: string): number {
  if (caller.startsWith("at_")) return TRIP_LIMIT_PER_KEY;
  if (caller.startsWith("platform:")) return TRIP_LIMIT_PER_POOL;
  return TRIP_LIMIT_PER_CONVERSATION_OR_IP;
}

/** Take one trip from the caller's and the email's allowance, or refuse and take nothing. */
export function allowTripSubmission(caller: string | undefined, email: string): boolean {
  const emailKey = "tripemail:" + createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 24);
  const callerKey = caller ? "tripcaller:" + caller : null;
  const limit = caller ? callerLimit(caller) : 0;

  if (!peekRateLimit(emailKey, TRIP_LIMIT_PER_EMAIL).allowed) return false;
  if (callerKey && !peekRateLimit(callerKey, limit).allowed) return false;

  checkRateLimit(emailKey, TRIP_LIMIT_PER_EMAIL);
  if (callerKey) checkRateLimit(callerKey, limit);
  return true;
}
