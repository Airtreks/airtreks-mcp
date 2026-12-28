/**
 * Who is calling, and what each call returned (AIR-1401).
 *
 * stats.ts only counts tools and distinct IPs, so it cannot say whether traffic
 * is ours, Claude's, ChatGPT's or a developer's, or what a call came back with.
 * This module keeps, per UTC day:
 *   - calls by caller group, client name, tool and outcome
 *   - distinct callers per group, as hashes that use a salt kept for that one day
 *   - how many conversations reached each step: estimate, quote, submit, lead
 * and, for the last few days, a short journey per conversation (tool names and
 * outcomes only, never inputs).
 *
 * No raw IP, name, email, city or date is stored here.
 */

import { createHash, randomBytes } from "node:crypto";
import { currentContext } from "./caller.js";
import { readJson, writeJson } from "./store.js";

export type CallerGroup = "internal" | "anthropic" | "openai" | "key" | "anonymous" | "local";

export type Outcome =
  | "ok"
  | "needs_input"
  | "duplicate"
  | "created"
  | "no_result"
  | "pending"
  | "unavailable"
  | "budget_exhausted"
  | "locked"
  | "limited"
  | "error";

export type Stage = "estimate" | "quote" | "submit_tried" | "lead_created";

/** Distinct (group, client, tool, outcome) keys kept per day. Past it, the client collapses to "other". */
export const MAX_CALL_KEYS = 1500;
/** Conversations whose journey is kept per day. */
export const MAX_SESSIONS_PER_DAY = 1500;
/** Days of journeys kept. */
export const SESSION_DAYS_KEPT = 7;
const MAX_STEPS = 40;
const DAYS_REPORTED = 90;

const STAGE_OF_TOOL: Record<string, Stage> = {
  route_estimate: "estimate",
  fare_quote: "quote",
  itinerary_quote: "quote",
  trip_idea_create: "submit_tried",
};

interface DayUsage {
  date: string;
  calls: Record<string, number>;
  /** Hashes of today's distinct callers. Dropped, and kept only as a count, once the day is over. */
  callers: Record<string, string[]>;
  callerCounts: Record<string, number>;
  funnel: Record<string, number>;
}

interface Journey {
  g: CallerGroup;
  c: string;
  first: string;
  last: string;
  steps: string[];
  stages: Stage[];
}

interface UsageFile {
  days: DayUsage[];
}

interface SessionsFile {
  days: Record<string, Record<string, Journey>>;
}

interface SaltFile {
  day: string;
  salt: string;
}

let days = new Map<string, DayUsage>();
let sessions: Record<string, Record<string, Journey>> = {};
let salt: SaltFile | null = null;
let dirty = false;

const dayOf = (at: Date) => at.toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Who
// ---------------------------------------------------------------------------

/**
 * The group a request belongs to. A key marked "internal" is us, whatever
 * network it comes from; otherwise a known AI platform range wins over "key",
 * so a registered developer behind Claude's egress still counts as Claude.
 */
export function callerGroup(
  keyRecord: { tier: string } | null | undefined,
  platformName?: string | null,
): CallerGroup {
  if (keyRecord?.tier === "internal") return "internal";
  if (platformName === "anthropic" || platformName === "openai") return platformName;
  return keyRecord ? "key" : "anonymous";
}

/** A client name as announced in the MCP handshake, made safe to use as a counter key. */
export function sanitizeClient(name: unknown): string {
  if (typeof name !== "string") return "unknown";
  const cleaned = name.toLowerCase().replace(/[^a-z0-9._ -]/g, "").trim().slice(0, 40);
  return cleaned || "unknown";
}

/** The product token of a User-Agent ("curl/8.4.0" gives "curl"), for REST callers that have no handshake. */
export function clientFromUserAgent(ua: unknown): string {
  if (typeof ua !== "string") return "unknown";
  return sanitizeClient(ua.split(/[\/\s]/)[0]);
}

// ---------------------------------------------------------------------------
// Hashes that cannot be looked up later
// ---------------------------------------------------------------------------

/**
 * The salt exists for one UTC day. When the day changes it is replaced and the
 * old one is gone, so a hash from an earlier day cannot be checked against a
 * guessed IP afterwards. Within the day the same input gives the same hash, so
 * distinct callers can be counted.
 */
function saltFor(day: string): string {
  if (!salt) salt = readJson<SaltFile | null>("usage-salt.json", null);
  if (!salt || salt.day !== day) {
    salt = { day, salt: randomBytes(16).toString("hex") };
    writeJson("usage-salt.json", salt);
  }
  return salt.salt;
}

export function hashId(value: string, at: Date = new Date()): string {
  return createHash("sha256").update(saltFor(dayOf(at)) + "|" + value).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// What came back
// ---------------------------------------------------------------------------

/** Turn a tool's return value into one of a few outcomes, so counts can say what happened to calls. */
export function classifyOutcome(tool: string, result: unknown, threw = false): Outcome {
  if (threw) return "error";
  if (!result || typeof result !== "object") return "ok";
  const r = result as Record<string, any>;

  if (r.status === "needs_input") return "needs_input";
  if (r.duplicate === true) return "duplicate";
  if (r.liveAccess === "locked") return "locked";
  if (r.limited === true) return "limited";
  if (r.tryInstead && typeof r.message === "string" && /reached its limit/i.test(r.message)) return "budget_exhausted";

  if (tool === "trip_idea_create") {
    if (r.success === true && r.tripIdeaId != null) return "created";
    if (r.error || r.success === false) return "error";
    return "ok";
  }

  if (r.error) return "error";
  if (typeof r.message === "string" && /isn't available right now/i.test(r.message)) return "unavailable";
  if ((tool === "fare_quote" || tool === "itinerary_quote_status") && !r.options && !r.status && typeof r.message === "string") {
    return "no_result";
  }
  if (tool === "itinerary_quote_status" && r.status === "pending") return "pending";
  if (tool === "itinerary_quote_status" && r.status && r.status !== "ready" && r.status !== "pending") return "no_result";
  return "ok";
}

// ---------------------------------------------------------------------------
// Recording
// ---------------------------------------------------------------------------

function getDay(day: string): DayUsage {
  let d = days.get(day);
  if (!d) {
    d = { date: day, calls: {}, callers: {}, callerCounts: {}, funnel: {} };
    days.set(day, d);
  }
  return d;
}

/** Once a day is over, keep how many distinct callers it had and drop the hashes themselves. */
function closeOldDays(today: string) {
  for (const d of days.values()) {
    if (d.date === today) continue;
    for (const [g, hashes] of Object.entries(d.callers)) {
      d.callerCounts[g] = Math.max(d.callerCounts[g] ?? 0, hashes.length);
    }
    d.callers = {};
  }
  for (const day of Object.keys(sessions)) {
    if (day < dayOf(new Date(Date.parse(today + "T00:00:00Z") - (SESSION_DAYS_KEPT - 1) * 86400000))) {
      delete sessions[day];
    }
  }
}

/**
 * Record one tool call. The caller's group, client and hashes come from the
 * request context (see caller.ts); with none (stdio, local) the call is "local".
 */
export function recordToolCall(tool: string, result: unknown, threw = false, at: Date = new Date()) {
  const ctx = currentContext();
  const group: CallerGroup = ctx?.group ?? "local";
  const client = ctx?.client ?? "unknown";
  const outcome = classifyOutcome(tool, result, threw);
  const today = dayOf(at);
  closeOldDays(today);
  const d = getDay(today);

  let key = `${group}|${client}|${tool}|${outcome}`;
  if (!(key in d.calls) && Object.keys(d.calls).length >= MAX_CALL_KEYS) key = `${group}|other|${tool}|${outcome}`;
  d.calls[key] = (d.calls[key] ?? 0) + 1;

  if (ctx?.ipHash) {
    const list = (d.callers[group] ??= []);
    if (!list.includes(ctx.ipHash)) list.push(ctx.ipHash);
  }

  if (ctx?.sessionHash) {
    const todays = (sessions[today] ??= {});
    let j = todays[ctx.sessionHash];
    if (!j && Object.keys(todays).length < MAX_SESSIONS_PER_DAY) {
      j = todays[ctx.sessionHash] = { g: group, c: client, first: at.toISOString(), last: at.toISOString(), steps: [], stages: [] };
    }
    if (j) {
      j.last = at.toISOString();
      if (j.c === "unknown" && client !== "unknown") j.c = client;
      if (j.steps.length < MAX_STEPS) j.steps.push(`${tool}:${outcome}`);
      const reached: Stage[] = [];
      const stage = STAGE_OF_TOOL[tool];
      if (stage) reached.push(stage);
      if (tool === "trip_idea_create" && outcome === "created") reached.push("lead_created");
      for (const s of reached) {
        if (j.stages.includes(s)) continue;
        j.stages.push(s);
        const fk = `${group}|${s}`;
        d.funnel[fk] = (d.funnel[fk] ?? 0) + 1;
      }
    }
  }

  if (ctx) {
    // One line per call so Railway logs show activity as it happens. Never in stdio mode: stdout is the protocol.
    console.log(JSON.stringify({ evt: "tool", tool, group, client, outcome, sid: ctx.sessionHash }));
  }
  dirty = true;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export function getUsage() {
  const today = dayOf(new Date());
  closeOldDays(today);
  return Array.from(days.values())
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, DAYS_REPORTED)
    .map((d) => {
      const callerCounts: Record<string, number> = { ...d.callerCounts };
      for (const [g, hashes] of Object.entries(d.callers)) callerCounts[g] = Math.max(callerCounts[g] ?? 0, hashes.length);
      return {
        date: d.date,
        calls: Object.entries(d.calls).map(([k, count]) => {
          const [group, client, tool, outcome] = k.split("|");
          return { group, client, tool, outcome, count };
        }),
        callers: callerCounts,
        funnel: d.funnel,
      };
    });
}

/** Journeys for one day, newest first, for reading how a conversation went. */
export function getJourneys(day: string = dayOf(new Date())) {
  return Object.values(sessions[day] ?? {})
    .sort((a, b) => b.last.localeCompare(a.last))
    .map((j) => ({ group: j.g, client: j.c, first: j.first, last: j.last, steps: j.steps }));
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

function load() {
  const saved = readJson<UsageFile>("usage.json", { days: [] });
  days = new Map((saved.days ?? []).map((d) => [d.date, { ...d, calls: d.calls ?? {}, callers: d.callers ?? {}, callerCounts: d.callerCounts ?? {}, funnel: d.funnel ?? {} }]));
  sessions = readJson<SessionsFile>("usage-sessions.json", { days: {} }).days ?? {};
  closeOldDays(dayOf(new Date()));
}

export function saveUsage() {
  if (!dirty) return;
  writeJson("usage.json", { days: Array.from(days.values()).sort((a, b) => a.date.localeCompare(b.date)).slice(-DAYS_REPORTED) });
  writeJson("usage-sessions.json", { days: sessions });
  dirty = false;
}

/** Test seam: forget everything in memory and read the files again. */
export function reloadUsage() {
  salt = null;
  dirty = false;
  load();
}

load();
setInterval(saveUsage, 30 * 1000).unref();
process.on("SIGTERM", saveUsage);
process.on("SIGINT", saveUsage);
