/**
 * API key management.
 * Keys stored in /data/api-keys.json (persistent volume).
 *
 * Registration requires REGISTER_SECRET to prevent spam.
 * Each key gets a daily rate limit (default 100).
 */

import { randomBytes } from "node:crypto";
import { readJson, writeJson } from "./store.js";

export interface ApiKey {
  key: string;
  email: string;
  name: string;
  created: string;
  tier: "free" | "pro" | "partner" | "internal";
  dailyLimit: number;
  enabled: boolean;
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
 * The API key presented by a request: the X-API-Key header, or a ?key=
 * query parameter. Hosted clients that can't set headers on an MCP endpoint
 * — notably claude.ai connectors — can only pass it in the URL.
 */
export function apiKeyFromRequest(headers: Record<string, unknown>, url: URL): string {
  const header = headers["x-api-key"];
  if (typeof header === "string" && header.trim() !== "") return header.trim();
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
