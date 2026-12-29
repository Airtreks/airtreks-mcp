/**
 * The free window for live fares (taste, then buy).
 *
 * A key with a confirmed email gets TRIAL_DAYS days of live fares, TRIAL_SEARCHES_PER_DAY searches a day.
 * A key that submits a real trip gets the same window again, counted from the trip. After that live
 * fares are for keys that have bought searches. Kept in its own module so the spend limit
 * (caller.ts) and the gate (lead-gate.ts) read one definition of "inside the window".
 */

import { trialEnded, TRIAL_DAYS, type ApiKey } from "./api-keys.js";
import { readJson, writeJson } from "./store.js";

const FILE = "leads.json";

/** Live searches a day while inside the free window. */
export const TRIAL_SEARCHES_PER_DAY = 100;
export const LEAD_WINDOW_MS = TRIAL_DAYS * 24 * 60 * 60 * 1000;

interface LeadFile {
  /** API key to when it first submitted a trip. */
  keys: Record<string, string>;
}

const load = (): LeadFile => ({ keys: readJson<Partial<LeadFile>>(FILE, {}).keys ?? {} });

/** Record that this key has submitted a trip. The first trip starts its window; later trips do not restart it. */
export function recordKeyLead(key: string, now: number = Date.now()) {
  const f = load();
  if (!f.keys[key]) {
    f.keys[key] = new Date(now).toISOString();
    writeJson(FILE, f);
  }
}

/** True while the key is inside the window that its submitted trip opened. */
export function leadWindowActive(key: string, now: number = Date.now()): boolean {
  const at = load().keys[key];
  if (!at) return false;
  const start = Date.parse(at);
  return Number.isFinite(start) && now < start + LEAD_WINDOW_MS;
}

/** Inside the free window: the key's own free days, or the days after it submitted a trip. */
export function inFreeWindow(rec: Pick<ApiKey, "key" | "trialEndsAt">, now: number = Date.now()): boolean {
  return !trialEnded(rec, now) || leadWindowActive(rec.key, now);
}

export function _resetLeadsForTests() {
  writeJson(FILE, { keys: {} });
}
