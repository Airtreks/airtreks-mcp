/**
 * Who may use live pricing (AIR-1538, decision G on AIR-1402).
 *
 * Everyone gets the estimate (route_estimate) and the lead form
 * (trip_idea_create). Live fares (fare_quote, itinerary_quote) cost us a real
 * search each, so they unlock once the caller is a lead or has paid:
 *
 *   - a key in its free day (an email key: the email is already a contact),
 *   - a key that holds bought searches,
 *   - a key, or a conversation, that has submitted a trip,
 *   - our own keys, and partner keys we issued by hand.
 *
 * A caller who is none of these gets an ordinary answer that says how to unlock,
 * never an error. Setting LIVE_PRICING_OPEN=1 turns the gate off without a deploy.
 */

import { lookupKey, trialEnded } from "./api-keys.js";
import { balanceOf } from "./billing.js";
import { readJson, writeJson } from "./store.js";
import { TRIP_PLANNER_URL } from "./links.js";

const FILE = "leads.json";

/** How long a keyless conversation stays unlocked after it submits a trip. */
export const CONVERSATION_UNLOCK_MS = 24 * 60 * 60 * 1000;
const MAX_CONVERSATIONS = 10000;

/**
 * Conversations (and anonymous IPs) that have submitted a trip, with when the unlock ends.
 * Kept in memory only: no session id or IP is written to disk, and a deploy only means
 * asking someone to leave their details once more.
 */
const unlocked = new Map<string, number>();

interface LeadFile {
  /** API key to when it first submitted a trip. A key stays a lead for good. */
  keys: Record<string, string>;
}

const loadKeys = (): LeadFile => ({ keys: readJson<Partial<LeadFile>>(FILE, {}).keys ?? {} });

/** Record that this caller has submitted a trip. Shared AI-platform pools are skipped: they hold many people. */
export function markLead(caller: string | undefined, now: number = Date.now()) {
  if (!caller) return;
  if (caller.startsWith("at_")) {
    const f = loadKeys();
    if (!f.keys[caller]) {
      f.keys[caller] = new Date(now).toISOString();
      writeJson(FILE, f);
    }
    return;
  }
  if (caller.startsWith("sess:") || caller.startsWith("ip:")) {
    if (unlocked.size >= MAX_CONVERSATIONS) {
      for (const [k, until] of unlocked) if (until <= now) unlocked.delete(k);
      if (unlocked.size >= MAX_CONVERSATIONS) return;
    }
    unlocked.set(caller, now + CONVERSATION_UNLOCK_MS);
  }
}

export function hasLead(caller: string | undefined, now: number = Date.now()): boolean {
  if (!caller) return false;
  if (caller.startsWith("at_")) return !!loadKeys().keys[caller];
  const until = unlocked.get(caller);
  if (until === undefined) return false;
  if (until <= now) {
    unlocked.delete(caller);
    return false;
  }
  return true;
}

export type LockReason = "no_key" | "trial_ended";
export type LiveAccess = { allowed: true; via: string } | { allowed: false; reason: LockReason };

export function liveAccess(caller: string | undefined, now: number = Date.now()): LiveAccess {
  if (process.env.LIVE_PRICING_OPEN === "1") return { allowed: true, via: "open" };
  // No caller means stdio or local use, which is ours.
  if (!caller) return { allowed: true, via: "local" };

  if (caller.startsWith("at_")) {
    const rec = lookupKey(caller);
    if (rec) {
      if (rec.tier !== "free") return { allowed: true, via: rec.tier };
      // Keys made by hand before email keys existed have no free day to end.
      if (!rec.trialEndsAt) return { allowed: true, via: "partner" };
      if (!trialEnded(rec, now)) return { allowed: true, via: "free day" };
      if (balanceOf(caller) > 0) return { allowed: true, via: "paid" };
      if (hasLead(caller, now)) return { allowed: true, via: "lead" };
      return { allowed: false, reason: "trial_ended" };
    }
  }

  return hasLead(caller, now) ? { allowed: true, via: "lead" } : { allowed: false, reason: "no_key" };
}

/** For someone who has a key but sent it somewhere we did not read it, or sent one we do not know. */
const HAVE_A_KEY =
  "Already have a key? Send it as the X-API-Key header, as Authorization: Bearer <key>, or add ?key=<key> to the MCP URL, then start a new conversation: the key is read when a conversation starts. If it still says locked, the key is not recognized or has ended: check it at GET https://mcp.airtreks.com/balance (X-API-Key header).";

/** The answer a locked caller gets: what to do instead, and how to unlock. */
export function lockedAnswer(reason: LockReason) {
  const submit =
    "Call trip_idea_create with the traveler's details; the first call, with no questionsAnswers, returns the questions to ask them. Once it succeeds, live fares unlock for this conversation, and AirTreks emails a bookable itinerary.";
  if (reason === "trial_ended") {
    return {
      liveAccess: "locked",
      message: "This key's free day has ended, so live fares are off for it.",
      tryInstead:
        "route_estimate gives a price range for the same trip and is always available. " +
        submit +
        " Or buy a pack of searches for this key: call GET https://mcp.airtreks.com/balance with the key to get the link.",
      planYourTrip: TRIP_PLANNER_URL,
    };
  }
  return {
    liveAccess: "locked",
    message: "Live fares are unlocked once a traveler has left their trip with AirTreks, or has a key.",
    haveAKey: HAVE_A_KEY,
    tryInstead:
      "route_estimate gives a price range for the same trip right now, with no dates needed. " +
      submit +
      ' Or get a free key with a confirmed email (free for one day): POST https://mcp.airtreks.com/register with {"email": "you@example.com", "name": "Your Name"}; we email a link that a person opens to see the key.',
    planYourTrip: TRIP_PLANNER_URL,
  };
}

/** Test seam. */
export function _resetLeadGateForTests() {
  unlocked.clear();
  writeJson(FILE, { keys: {} });
}
