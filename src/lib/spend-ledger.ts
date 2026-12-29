/**
 * Daily ceiling on paid upstream searches (AIR-807 M4).
 *
 * The pricing tools are free and unauthenticated, and each call to one of them
 * spends a real provider search. Per-caller rate limits bound how much any one
 * client can do; nothing bounds the total. This does.
 *
 * Persisted, deliberately. It lives on the Railway volume at DATA_DIR because an
 * in-memory counter resets on every deploy — and deploys are frequent, so the
 * budget would quietly reset several times a day and cap nothing.
 *
 * Counted in upstream searches rather than tool calls, because that is the unit
 * that costs money: one fare quote is a single search, while a multi-stop
 * itinerary quote fans out into many.
 */

import { readJsonState, writeJson } from "./store.js";
import { currentCaller, callerSpendLimit } from "./caller.js";
import { balanceOf, spendBalance } from "./billing.js";
import { lookupKey } from "./api-keys.js";
import { inFreeWindow } from "./free-window.js";

const FILE = "spend-ledger.json";

/** 0 disables the ceiling. */
const parsedBudget = parseInt(process.env.UPSTREAM_DAILY_BUDGET || "2000", 10);
// A malformed value must not turn the ceiling off (NaN comparisons are false).
const DAILY_BUDGET = Number.isFinite(parsedBudget) && parsedBudget >= 0 ? parsedBudget : 2000;

/** Searches a day one paid key may spend, free allowance and purchased searches together. Never unlimited. */
const parsedPaidCeiling = parseInt(process.env.CALLER_SPEND_PAID || "5000", 10);
const PAID_DAILY_CEILING = Number.isFinite(parsedPaidCeiling) && parsedPaidCeiling > 0 ? parsedPaidCeiling : 5000;

/**
 * Searches a day that ALL free-day keys together may spend. One person can register several email
 * keys, and each is allowed its own share, so without a shared ceiling a handful of free keys could
 * use up the whole day's budget for paying customers (AIR-1541). In memory, like the per-caller counts.
 */
const parsedTrialPool = parseInt(process.env.TRIAL_POOL_DAILY || "1000", 10);
export const TRIAL_POOL_DAILY = Number.isFinite(parsedTrialPool) && parsedTrialPool >= 0 ? parsedTrialPool : 1000;
let trialDay = "";
let trialSpent = 0;

function isTrialCaller(caller: string | undefined): boolean {
  if (!caller || !caller.startsWith("at_")) return false;
  const rec = lookupKey(caller);
  // A key holding bought searches has paid, so the shared free-key ceiling does not apply to it.
  return !!rec && rec.tier === "free" && !!rec.trialEndsAt && inFreeWindow(rec) && balanceOf(caller) === 0;
}

/** Per-caller spend today, in memory: it resets on deploy, the global ledger does not. */
let callerDay = "";
const callerSpent = new Map<string, number>();
const MAX_CALLERS = 10000;

interface Ledger {
  /** UTC date, YYYY-MM-DD. */
  day: string;
  /** Upstream searches spent on that day. */
  spent: number;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function load(): Ledger {
  const r = readJsonState<Ledger>(FILE);
  // A corrupt ledger must not read as "nothing spent": treat the day as used up
  // (the bad file is moved aside) and the budget returns at midnight.
  if (r.status === "corrupt") return { day: today(), spent: Math.max(DAILY_BUDGET, 0) };
  const ledger = r.status === "ok" ? r.data : { day: today(), spent: 0 };
  // A ledger from a previous day is a fresh budget, not a carried-over one.
  if (ledger.day !== today() || !Number.isFinite(ledger.spent)) return { day: today(), spent: 0 };
  return ledger;
}

export interface SpendVerdict {
  allowed: boolean;
  spent: number;
  budget: number;
  remaining: number;
  /** Why a refused charge was refused: the whole day's budget, or this one caller's share of it. */
  reason?: "global" | "caller";
}

/** Current state without charging anything. */
export function peekSpend(): SpendVerdict {
  const { spent } = load();
  return {
    allowed: DAILY_BUDGET <= 0 || spent < DAILY_BUDGET,
    spent,
    budget: DAILY_BUDGET,
    remaining: DAILY_BUDGET <= 0 ? Infinity : Math.max(0, DAILY_BUDGET - spent),
  };
}

/**
 * Charge `units` searches against today's budget.
 *
 * Charges up front, before the upstream call, so a burst of concurrent requests
 * cannot all pass a check and then collectively overspend. The trade-off is that
 * a failed upstream call still consumes budget — which is the right way round:
 * a failed provider search is usually still a billable one.
 */
export function chargeSpend(units: number): SpendVerdict {
  if (DAILY_BUDGET <= 0) {
    return { allowed: true, spent: 0, budget: 0, remaining: Infinity };
  }

  const ledger = load();
  if (ledger.spent >= DAILY_BUDGET) {
    return { allowed: false, spent: ledger.spent, budget: DAILY_BUDGET, remaining: 0, reason: "global" };
  }

  const cost = Math.max(1, Math.trunc(units));

  // One caller cannot use up everyone's day (AIR-1311). Checked before the
  // global charge so a refused caller spends nothing.
  const caller = currentCaller();
  // Searches taken from a key's purchased balance, once its free daily allowance is used up (AIR-1536).
  let fromBalance = 0;
  if (caller) {
    if (callerDay !== ledger.day) { callerDay = ledger.day; callerSpent.clear(); }
    const used = callerSpent.get(caller) ?? 0;
    const limit = callerSpendLimit(caller);
    if (limit > 0 && used + cost > limit) {
      const over = Math.min(cost, used + cost - limit);
      const paid = caller.startsWith("at_") && used + cost <= PAID_DAILY_CEILING && balanceOf(caller) >= over;
      if (!paid) {
        return { allowed: false, spent: ledger.spent, budget: DAILY_BUDGET, remaining: Math.max(0, DAILY_BUDGET - ledger.spent), reason: "caller" };
      }
      fromBalance = over;
    }
  }

  // Free-day keys share one ceiling. Checked before the global charge so a refused call spends nothing.
  const trialCaller = isTrialCaller(caller);
  if (trialCaller) {
    if (trialDay !== ledger.day) { trialDay = ledger.day; trialSpent = 0; }
    if (trialSpent + cost > TRIAL_POOL_DAILY) {
      return { allowed: false, spent: ledger.spent, budget: DAILY_BUDGET, remaining: Math.max(0, DAILY_BUDGET - ledger.spent), reason: "caller" };
    }
  }

  const next = { day: ledger.day, spent: ledger.spent + cost };
  try {
    writeJson(FILE, next);
  } catch {
    // If the volume is unwritable, fail CLOSED: an uncountable spend is worse
    // than a refused request. This is the one place in the server where that is
    // the right call — everywhere else degrades to a non-priced answer.
    return { allowed: false, spent: ledger.spent, budget: DAILY_BUDGET, remaining: 0 };
  }

  // Taken only after the charge above went through, so a refused call never costs purchased searches.
  if (caller && fromBalance > 0 && !spendBalance(caller, fromBalance)) {
    return { allowed: false, spent: next.spent, budget: DAILY_BUDGET, remaining: Math.max(0, DAILY_BUDGET - next.spent), reason: "caller" };
  }

  if (trialCaller) trialSpent += cost;

  if (caller && callerSpent.size < MAX_CALLERS) callerSpent.set(caller, (callerSpent.get(caller) ?? 0) + cost);

  return {
    allowed: true,
    spent: next.spent,
    budget: DAILY_BUDGET,
    remaining: Math.max(0, DAILY_BUDGET - next.spent),
  };
}

/** Test seam. */
export function _resetLedgerForTests(spent = 0): void {
  callerSpent.clear();
  trialSpent = 0;
  trialDay = "";
  writeJson(FILE, { day: today(), spent });
}
