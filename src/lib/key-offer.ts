/**
 * Emails someone the link that confirms their address and gives them a key (AIR-1541).
 *
 * Used by /register, and by trip_idea_create when the traveler has no key: a trip submitted with no
 * key still goes to a consultant, and the traveler is sent this link so that confirming their address
 * opens the free live-fare window. Verification is never skipped: with no mail sender or secret this
 * sends nothing.
 */

import { createHash } from "node:crypto";
import { normalizeEmail } from "./api-keys.js";
import { checkRateLimit } from "./rate-limit.js";
import { getMailer } from "./mailer.js";
import { isBlockedSignup } from "./blocked-signups.js";
import { cleanText, confirmSecret, rememberNotes, rememberTrip, signConfirmToken } from "./key-confirm.js";

/** Each address may be sent only this many links a day, so this cannot be used to flood someone's inbox. */
export const LINKS_PER_ADDRESS_PER_DAY = 3;

export type KeyLinkResult = { ok: true; address: string } | { ok: false; reason: "not_open" | "too_many" | "send_failed" };

export async function sendKeyLink(
  email: string,
  name: string,
  opts: { notes?: string; fromTrip?: boolean } = {},
): Promise<KeyLinkResult> {
  const secret = confirmSecret();
  if (!secret || !getMailer().isConfigured()) return { ok: false, reason: "not_open" };
  const addr = normalizeEmail(email);
  const limit = checkRateLimit("confirmmail:" + createHash("sha256").update(addr).digest("hex").slice(0, 24), LINKS_PER_ADDRESS_PER_DAY);
  if (!limit.allowed) return { ok: false, reason: "too_many" };
  // Answered like any other address, so the sender is not told about the block.
  if (isBlockedSignup(addr)) return { ok: true, address: addr };
  const base = (process.env.PUBLIC_BASE_URL || "https://mcp.airtreks.com").replace(/\/+$/, "");
  const link = `${base}/register/confirm?token=${signConfirmToken(addr, cleanText(name, 100), secret)}`;
  rememberNotes(addr, cleanText(opts.notes, 500));
  if (opts.fromTrip) rememberTrip(addr);
  try {
    await getMailer().sendConfirmation(addr, link);
  } catch {
    return { ok: false, reason: "send_failed" };
  }
  return { ok: true, address: addr };
}
