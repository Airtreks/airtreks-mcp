/**
 * The morning summary for the team: yesterday's MCP use, sign-ups, trips and sales, in a few lines.
 * Aggregates only (counts and dollars); no name, email or key.
 */

import { getUsage } from "./usage.js";
import { getBillingStats } from "./billing.js";
import { listKeys } from "./api-keys.js";
import { notify } from "./notify.js";
import { readJson, writeJson } from "./store.js";

const FILE = "digest.json";

export function dayBefore(now: Date): string {
  return new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** The summary text for one UTC day. */
export function buildDigest(day: string): string {
  const usage = getUsage().find((d) => d.date === day);
  const calls = usage?.calls ?? [];
  const total = (pred: (c: (typeof calls)[number]) => boolean) => calls.filter(pred).reduce((n, c) => n + c.count, 0);
  const byTool = (tool: string) => total((c) => c.tool === tool && c.group !== "internal");
  const callers = Object.entries(usage?.callers ?? {})
    .filter(([g]) => g !== "internal")
    .reduce((n, [, v]) => n + v, 0);
  const funnel = usage?.funnel ?? {};
  const trips = Object.entries(funnel)
    .filter(([k]) => k.endsWith("|lead_created") && !k.startsWith("internal|"))
    .reduce((n, [, v]) => n + v, 0);
  const locked = total((c) => c.outcome === "locked" && c.group !== "internal");
  const signups = listKeys().filter((k) => k.tier === "free" && k.created.slice(0, 10) === day).length;
  const sales = getBillingStats().days.find((d) => d.date === day);
  const plural = (n: number, word: string) => n + " " + word + (n === 1 ? "" : "s");

  return [
    "*MCP yesterday (" + day + ")*",
    "Callers: " + callers + ". Estimates: " + byTool("route_estimate") + ". Live fare checks: " + byTool("fare_quote") + ", whole-trip quotes: " + byTool("itinerary_quote") + ".",
    "Sign-ups confirmed: " + signups + ". Trips sent: " + trips + ". Live fares refused (locked): " + locked + ".",
    sales
      ? "Sold: " + plural(sales.packs, "pack") + ", " + plural(sales.plans, "plan") + ", " + plural(sales.renewals, "renewal") + ", $" + (sales.cents / 100).toFixed(2) + "."
      : "Sold: nothing.",
  ].join("\n");
}

/** Hour of the day, in Pacific time, when the summary goes out. */
export const DIGEST_HOUR_PT = 8;

function pacificHour(now: Date): number {
  const h = new Intl.DateTimeFormat("en-US", { hour: "numeric", hourCycle: "h23", timeZone: "America/Los_Angeles" }).format(now);
  return Number(h);
}

/** Send the summary once a day, from the first check at or after the hour. Safe to call often. */
export function maybeSendDigest(now: Date = new Date()): boolean {
  if (pacificHour(now) < DIGEST_HOUR_PT) return false;
  const today = now.toISOString().slice(0, 10);
  const state = readJson<{ last?: string }>(FILE, {});
  if (state.last === today) return false;
  writeJson(FILE, { last: today });
  notify(buildDigest(dayBefore(now)), now);
  return true;
}

export function startDigest() {
  setInterval(() => maybeSendDigest(), 30 * 60 * 1000).unref();
}
