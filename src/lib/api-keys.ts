/**
 * API key management.
 * Keys stored in /data/api-keys.json (persistent volume).
 *
 * Registration requires REGISTER_SECRET to prevent spam.
 * Each key gets a daily rate limit (default 100).
 */

import { randomBytes } from "node:crypto";
import { readJson, writeJson } from "./store.js";
import { isBlockedSignup } from "./blocked-signups.js";

export interface ApiKey {
  key: string;
  email: string;
  name: string;
  created: string;
  tier: "free" | "pro" | "partner" | "internal";
  dailyLimit: number;
  enabled: boolean;
  /** Self-serve keys only: the free day ends here (AIR-1535). Absent means no trial. */
  trialEndsAt?: string;
  /** Self-serve keys: what the person said they are trying to accomplish (AIR-1541). */
  notes?: string;
}

interface KeyStore {
  keys: ApiKey[];
}

let store: KeyStore = { keys: [] };

function load() {
  store = readJson<KeyStore>("api-keys.json", { keys: [] });
}

function save() {
  writeJson("api-keys.json", store);
}

// Load on import
load();

export function generateKey(): string {
  return "at_" + randomBytes(24).toString("hex");
}

export function registerKey(email: string, name: string): ApiKey {
  load(); // re-read in case of concurrent writes
  const existing = store.keys.find((k) => k.email === email && k.enabled);
  if (existing) return existing;

  const key: ApiKey = {
    key: generateKey(),
    email,
    name,
    created: new Date().toISOString(),
    tier: "free",
    dailyLimit: 100,
    enabled: true,
  };
  store.keys.push(key);
  save();
  return key;
}

/** Requests a day a self-serve key may make: more than anonymous (100), still capped (AIR-1535). */
export const SELF_SERVE_DAILY_LIMIT = 300;

/** Days a self-serve key keeps its higher limits for free. */
export const TRIAL_DAYS = 3;
/** Requests a day with no key, and for a key whose free day is over. */
export const ANON_DAILY_LIMIT = 100;

export function trialEnded(k: Pick<ApiKey, "trialEndsAt">, now: number = Date.now()): boolean {
  return !!k.trialEndsAt && Date.parse(k.trialEndsAt) <= now;
}

/** The daily request limit that applies to this key right now. */
export function effectiveDailyLimit(k: ApiKey, now: number = Date.now()): number {
  return trialEnded(k, now) ? Math.min(k.dailyLimit, ANON_DAILY_LIMIT) : k.dailyLimit;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isPlausibleEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[a-z]{2,}$/i.test(email);
}

/**
 * A key for anyone who gives an email (AIR-1535). The address is not verified,
 * so this is a gate that collects contact details, not proof of identity. If the
 * email already has a key this returns null and never reveals the existing key:
 * the address alone must not be enough to read it.
 */
export function registerSelfServeKey(email: string, name: string): ApiKey | null {
  load();
  const e = normalizeEmail(email);
  if (store.keys.some((k) => normalizeEmail(k.email) === e && k.enabled)) return null;
  const key: ApiKey = {
    key: generateKey(),
    email: e,
    name,
    created: new Date().toISOString(),
    tier: "free",
    dailyLimit: SELF_SERVE_DAILY_LIMIT,
    enabled: true,
    trialEndsAt: new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString(),
  };
  store.keys.push(key);
  save();
  return key;
}

/**
 * A key for an email address whose owner has proved it (clicked the emailed link, AIR-1541).
 * Proving the inbox is enough to see the address's key again, so an existing enabled email key is
 * returned as it is: no second key, no second free day, no lost balance. A first key starts the
 * free day, unless this address already had one (revoked), whose end date is kept so re-registering
 * cannot restart it. Returns null when the address belongs to a key issued by hand.
 */
export function issueVerifiedKey(email: string, name: string, notes?: string): { key: ApiKey; existing: boolean } | null {
  if (isBlockedSignup(email)) return null;
  load();
  const e = normalizeEmail(email);
  const mine = store.keys.filter((k) => normalizeEmail(k.email) === e);
  const live = mine.find((k) => k.enabled && k.tier === "free" && k.trialEndsAt);
  if (live) return { key: live, existing: true };
  if (mine.some((k) => k.enabled && k.tier !== "free")) return null;
  if (mine.some((k) => k.enabled && k.tier === "free" && !k.trialEndsAt)) return null;
  const earlier = mine.map((k) => k.trialEndsAt).filter((t): t is string => !!t).sort()[0];
  const key: ApiKey = {
    key: generateKey(),
    email: e,
    name,
    created: new Date().toISOString(),
    tier: "free",
    dailyLimit: SELF_SERVE_DAILY_LIMIT,
    enabled: true,
    trialEndsAt: earlier ?? new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString(),
    ...(notes ? { notes } : {}),
  };
  store.keys.push(key);
  save();
  return { key, existing: false };
}

/** Requests a day an internal key may make: ours, so effectively no limit. */
export const INTERNAL_DAILY_LIMIT = 100000;

/**
 * A key for our own testing and tooling (AIR-1401). Calls made with it are
 * counted as "internal" in usage stats, so they are not mistaken for travelers.
 * Always a new key: one per person or tool, named so it can be revoked on its own.
 */
export function createInternalKey(name: string): ApiKey {
  load();
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "internal";
  const key: ApiKey = {
    key: generateKey(),
    email: `internal+${slug}@airtreks.invalid`,
    name,
    created: new Date().toISOString(),
    tier: "internal",
    dailyLimit: INTERNAL_DAILY_LIMIT,
    enabled: true,
  };
  store.keys.push(key);
  save();
  return key;
}

/**
 * The API key presented by a request: the X-API-Key header, an
 * "Authorization: Bearer <key>" header (what most agent clients send), or a ?key=
 * query parameter. Hosted clients that can't set headers on an MCP endpoint
 * — notably claude.ai connectors — can only pass it in the URL.
 * A Bearer token that is not shaped like one of our keys (an OAuth token for something else, say) is ignored.
 */
export function apiKeyFromRequest(headers: Record<string, unknown>, url: URL): string {
  const header = headers["x-api-key"];
  if (typeof header === "string" && header.trim() !== "") return header.trim();
  const auth = headers["authorization"];
  if (typeof auth === "string") {
    const m = auth.match(/^\s*bearer\s+(at_[A-Za-z0-9_-]{8,200})\s*$/i);
    if (m) return m[1];
  }
  return (url.searchParams.get("key") || "").trim();
}

export function lookupKey(key: string): ApiKey | null {
  load();
  return store.keys.find((k) => k.key === key && k.enabled) || null;
}

export function listKeys(): ApiKey[] {
  load();
  return store.keys;
}

export function revokeKey(key: string): boolean {
  load();
  const found = store.keys.find((k) => k.key === key);
  if (!found) return false;
  found.enabled = false;
  save();
  return true;
}

export function revokeKeysByEmail(email: string): number {
  load();
  const matches = store.keys.filter((k) => k.email === email && k.enabled);
  for (const k of matches) k.enabled = false;
  if (matches.length) save();
  return matches.length;
}
