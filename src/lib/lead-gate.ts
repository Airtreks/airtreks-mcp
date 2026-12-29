/**
 * Who may use live pricing: a taste, then buy (decision G on AIR-1402, revised).
 *
 * Everyone gets the estimate (route_estimate) and the lead form (trip_idea_create). Live fares
 * (fare_quote, itinerary_quote) cost us a real search each, so they open for a key that has a
 * confirmed email, for a taste, and after that for a key that has bought searches:
 *
 *   - a key in its free days (3 days, 100 searches a day: the email is already a contact),
 *   - a key that submitted a trip, for the same window counted from the trip,
 *   - a key that holds bought searches,
 *   - our own keys, and partner keys we issued by hand.
 *
 * A caller with no key gets estimates only. A trip submitted with no key still goes to a consultant,
 * and the traveler is emailed a link to confirm the address, which gives them a key (see key-offer.ts).
 * A locked caller gets an ordinary answer that says how to unlock, never an error. Setting
 * LIVE_PRICING_OPEN=1 turns the gate off without a deploy.
 */

import { lookupKey } from "./api-keys.js";
import { balanceOf } from "./billing.js";
import { _resetLeadsForTests, inFreeWindow, leadWindowActive, recordKeyLead, TRIAL_SEARCHES_PER_DAY } from "./free-window.js";
import { TRIP_PLANNER_URL } from "./links.js";
import { TRIAL_DAYS } from "./api-keys.js";

/** Record that this caller has submitted a trip. Only a key has a window to open: someone with no key is emailed one instead. */
export function markLead(caller: string | undefined, now: number = Date.now()) {
  if (caller?.startsWith("at_")) recordKeyLead(caller, now);
}

/** Whether this key is inside the window its submitted trip opened. */
export function hasLead(caller: string | undefined, now: number = Date.now()): boolean {
  return !!caller && caller.startsWith("at_") && leadWindowActive(caller, now);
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
      // Keys made by hand before email keys existed have no free days to end.
      if (!rec.trialEndsAt) return { allowed: true, via: "partner" };
      if (balanceOf(caller) > 0) return { allowed: true, via: "paid" };
      if (inFreeWindow(rec, now)) return { allowed: true, via: leadWindowActive(caller, now) ? "lead" : "free days" };
      return { allowed: false, reason: "trial_ended" };
    }
  }

  return { allowed: false, reason: "no_key" };
}

/** For someone who has a key but sent it somewhere we did not read it, or sent one we do not know. */
const HAVE_A_KEY =
  "Already have a key? Send it as the X-API-Key header, as Authorization: Bearer <key>, or add ?key=<key> to the MCP URL, then start a new conversation: the key is read when a conversation starts. If it still says locked, the key is not recognized or has ended: check it at GET https://mcp.airtreks.com/balance (X-API-Key header).";

/** What a search buys, said in trips, for someone who has had the taste and is deciding. Matches the price table on airtreks.com/developers. */
const WHAT_SEARCHES_BUY =
  "A single fare check is 1 search, a round trip priced several ways about 6, a 3-flight trip about 19 and a round-the-world trip of 7 flights about 67. 1,000 searches ($29) cover about 14 round-the-world quotes or 1,000 single fare checks; 5,000 ($137.50) and 20,000 ($500) cost less per search.";

/** The answer a locked caller gets: what to do instead, and how to unlock. */
export function lockedAnswer(reason: LockReason) {
  if (reason === "trial_ended") {
    return {
      liveAccess: "locked",
      message: `This key's ${TRIAL_DAYS} free days of live fares (${TRIAL_SEARCHES_PER_DAY} searches a day) are used up.`,
      buy:
        "To keep pricing live, buy searches for this key: call GET https://mcp.airtreks.com/balance with the key to get the link, or see https://www.airtreks.com/developers. Pay with the same email the key was made with. " +
        WHAT_SEARCHES_BUY,
      tryInstead:
        "route_estimate gives a price range for the same trip and is always free. Or call trip_idea_create with the traveler's details: an AirTreks travel consultant builds a bookable itinerary and emails it, at no charge, and sending a trip opens the free live-fare window again for " +
        TRIAL_DAYS +
        " days.",
      planYourTrip: TRIP_PLANNER_URL,
    };
  }
  return {
    liveAccess: "locked",
    message: "Live fares are for keys with a confirmed email. Estimates are free for everyone.",
    haveAKey: HAVE_A_KEY,
    tryInstead:
      "route_estimate gives a price range for the same trip right now, with no dates needed. To try live fares: get a free key with a confirmed email, which gives " +
      TRIAL_SEARCHES_PER_DAY +
      " live searches a day for " +
      TRIAL_DAYS +
      ' days: POST https://mcp.airtreks.com/register with {"email": "you@example.com", "name": "Your Name"}; we email a link that a person opens to see the key. Or call trip_idea_create with the traveler\'s details: the first call, with no questionsAnswers, returns the questions to ask. Once it succeeds, AirTreks emails the traveler a link to their own trip page in the browser, with priced options they can buy, and a link that confirms the address and gives them the same key.',
    planYourTrip: TRIP_PLANNER_URL,
  };
}

/** Test seam. */
export function _resetLeadGateForTests() {
  _resetLeadsForTests();
}
