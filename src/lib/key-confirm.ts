/**
 * The link that proves someone controls an email address before it gets an API key (AIR-1541).
 *
 * A token is the address, an optional name and an expiry, signed with KEY_CONFIRM_SECRET, valid
 * for 15 minutes and good for one use. Same shape as the contact form's confirmation link.
 * Without a secret of at least 32 characters nothing is issued: verification is never skipped.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const CONFIRM_TTL_MS = 15 * 60 * 1000;
export const MIN_CONFIRM_SECRET_LENGTH = 32;

export interface ConfirmPayload {
  email: string;
  name: string;
}

export function confirmSecret(): string {
  const s = process.env.KEY_CONFIRM_SECRET || "";
  return s.length >= MIN_CONFIRM_SECRET_LENGTH ? s : "";
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const mac = (body: string, secret: string) => createHmac("sha256", secret).update(body).digest();

export function signConfirmToken(email: string, name: string, secret: string, now: number = Date.now()): string {
  const body = b64(JSON.stringify({ e: email, n: name.slice(0, 100), x: now + CONFIRM_TTL_MS }));
  return `${body}.${b64(mac(body, secret))}`;
}

/** Check the signature and the expiry without using the token up. */
export function verifyConfirmToken(token: unknown, secret: string, now: number = Date.now()): ConfirmPayload | null {
  if (!secret || typeof token !== "string" || token.length > 1000) return null;
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  let given: Buffer;
  try { given = Buffer.from(sig, "base64url"); } catch { return null; }
  const expected = mac(body, secret);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (typeof p.e !== "string" || typeof p.n !== "string" || typeof p.x !== "number" || p.x <= now) return null;
    return { email: p.e, name: p.n };
  } catch {
    return null;
  }
}

/** Tokens already used, until they would have expired anyway. Memory only: a restart inside 15 minutes could allow a reuse, which only re-shows the owner's own key. */
const used = new Map<string, number>();

export function consumeConfirmToken(token: unknown, secret: string, now: number = Date.now()): ConfirmPayload | null {
  for (const [k, exp] of used) if (exp <= now) used.delete(k);
  const payload = verifyConfirmToken(token, secret, now);
  if (!payload) return null;
  const sig = String(token).split(".")[1];
  if (used.has(sig)) return null;
  used.set(sig, now + CONFIRM_TTL_MS);
  return payload;
}

/**
 * What a person said they are trying to accomplish waits here, by address, until they open the link.
 * Memory only and kept for the life of the link: notes can be long, and the link must stay short.
 */
const pendingNotes = new Map<string, { notes: string; exp: number }>();
const MAX_PENDING = 5000;

export function rememberNotes(email: string, notes: string, now: number = Date.now()) {
  for (const [k, v] of pendingNotes) if (v.exp <= now) pendingNotes.delete(k);
  if (!notes) { pendingNotes.delete(email); return; }
  if (pendingNotes.size >= MAX_PENDING && !pendingNotes.has(email)) return;
  pendingNotes.set(email, { notes, exp: now + CONFIRM_TTL_MS });
}

export function takeNotes(email: string, now: number = Date.now()): string {
  const v = pendingNotes.get(email);
  pendingNotes.delete(email);
  return v && v.exp > now ? v.notes : "";
}

/**
 * An address that has submitted a trip waits here, for the life of the link, so that confirming the
 * address also opens the free live-fare window the trip earned. Memory only.
 */
const pendingTrips = new Map<string, number>();

export function rememberTrip(email: string, now: number = Date.now()) {
  for (const [k, exp] of pendingTrips) if (exp <= now) pendingTrips.delete(k);
  if (pendingTrips.size >= MAX_PENDING && !pendingTrips.has(email)) return;
  pendingTrips.set(email, now + CONFIRM_TTL_MS);
}

export function takeTrip(email: string, now: number = Date.now()): boolean {
  const exp = pendingTrips.get(email);
  pendingTrips.delete(email);
  return exp !== undefined && exp > now;
}

/** Free text from a form: control characters out, angle brackets neutralized (it may be shown in staff tools), trimmed, capped. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")
    .replace(/</g, "\u2039")
    .replace(/>/g, "\u203a")
    .trim()
    .slice(0, max);
}

export function _resetConfirmForTests() { used.clear(); pendingNotes.clear(); pendingTrips.clear(); }
