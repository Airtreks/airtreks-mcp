/**
 * Who is making the current request, so the spend ledger can cap one caller
 * (AIR-1311). The global daily budget alone lets one anonymous caller use it
 * all up for everyone: a 12-city itinerary_quote costs ~115 searches, so ~18
 * calls would empty a 2,000-search day.
 *
 * AsyncLocalStorage rather than a parameter because tool functions take only
 * their arguments, and both transports call them the same way.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { lookupKey } from "./api-keys.js";
import { inFreeWindow, TRIAL_SEARCHES_PER_DAY } from "./free-window.js";

/**
 * What usage tracking (usage.ts, AIR-1401) knows about the request. Hashes only:
 * the raw IP and session id never leave the request handler.
 */
export interface CallerContext {
  group: "internal" | "anthropic" | "openai" | "key" | "anonymous" | "local";
  /** Client name from the MCP handshake (or the REST User-Agent), already made safe. */
  client?: string;
  ipHash?: string;
  sessionHash?: string;
}

const store = new AsyncLocalStorage<{ key: string; ctx?: CallerContext }>();

/** Run `fn` with `key` (the rate-limit bucket or session) as the caller. */
export function runAsCaller<T>(key: string, fn: () => T, ctx?: CallerContext): T {
  return store.run({ key, ctx }, fn);
}

export function currentCaller(): string | undefined {
  return store.getStore()?.key;
}

export function currentContext(): CallerContext | undefined {
  return store.getStore()?.ctx;
}

const num = (v: string | undefined, d: number) => {
  const n = parseInt(v || "", 10);
  return Number.isFinite(n) && n >= 0 ? n : d;
};

/**
 * Daily upstream searches one caller may spend. Shared AI-platform pools hold
 * many people, so they get the most room; a single conversation or IP the least.
 */
export function callerSpendLimit(key: string): number {
  if (key.startsWith("at_")) {
    const rec = lookupKey(key);
    if (rec?.tier === "internal") return num(process.env.CALLER_SPEND_INTERNAL, 100000);
    if (rec?.tier === "free") {
      // A self-serve key falls back to the no-key allowance once its free days (and any days a trip earned) are over.
      return inFreeWindow(rec) ? num(process.env.CALLER_SPEND_FREE, TRIAL_SEARCHES_PER_DAY) : num(process.env.CALLER_SPEND_ANON, 50);
    }
  }
  if (key.startsWith("platform:")) return num(process.env.CALLER_SPEND_PLATFORM, 1000);
  if (key.startsWith("ip:") || key.startsWith("sess:")) return num(process.env.CALLER_SPEND_ANON, 50);
  return num(process.env.CALLER_SPEND_KEYED, 500);
}
