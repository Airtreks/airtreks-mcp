import { z } from "zod";
import { chargeSpend } from "../lib/spend-ledger.js";
import { currentCaller } from "../lib/caller.js";
import { lookupKey, TRIAL_DAYS } from "../lib/api-keys.js";
import { TRIAL_SEARCHES_PER_DAY } from "../lib/free-window.js";
import { sendKeyLink } from "../lib/key-offer.js";
import { notify, oneLine } from "../lib/notify.js";
import { liveAccess, lockedAnswer, markLead } from "../lib/lead-gate.js";
import { payLinks } from "../lib/pay-links.js";
import { normalizeCode } from "../data/city-aliases.js";
import { TRIP_PLANNER_URL } from "../lib/links.js";
import { routeValidateSchema, routeValidate } from "./route-validate.js";
import { routeSuggestSchema, routeSuggest } from "./route-suggest.js";
import { hubCheckSchema, hubCheck } from "./hub-check.js";
import { fareProductMatchSchema, fareProductMatch } from "./fare-product-match.js";
import { customRouteBuildSchema, customRouteBuild } from "./custom-route-build.js";
import { planRouteSchema, planRoute } from "./plan-route.js";
import { tripIdeaCreateSchema, tripIdeaCreate } from "./trip-idea-create.js";
import { routeEstimateSchema, routeEstimate } from "./route-estimate.js";
import { fareQuoteSchema, fareQuote } from "./fare-quote.js";
import {
  itineraryQuoteSchema,
  itineraryQuote,
  itineraryQuoteStatusSchema,
  itineraryQuoteStatus,
  estimateSearches,
} from "./itinerary-quote.js";

// Single source of truth for both transports: MCP registration (index.ts)
// and the parallel REST surface + OpenAPI spec (rest.ts, AIR-461).
export interface ToolDef {
  name: string;
  title: string;
  description: string;
  schema: z.ZodRawShape;
  fn: (args: any) => any;
  readOnly: boolean;
  /**
   * Requires an X-API-Key. No tool sets this today: the consultant handoff was
   * the only one gated, and it is now open to anonymous callers like the rest.
   * The field stays as the seam for re-gating a tool without re-plumbing both
   * transports — index.ts hides such a tool from unkeyed MCP sessions and
   * rest.ts 401s it, purely off this flag.
   */
  requiresKey: boolean;
  /**
   * Upstream searches one call costs us. 0 for the bundled-data tools and for
   * anything answered from recorded history; >0 only where a call reaches a
   * paid provider. Drives the spend ledger and the CORS policy below.
   *
   * A function when the cost depends on the request — a multi-stop itinerary
   * fans out across many searches, so charging it as one call would let the
   * most expensive tool draw the least budget.
   */
  upstreamCost?: number | ((args: any) => number);
  /**
   * What ChatGPT shows while the call runs and once it returns
   * (`openai/toolInvocation/invoking` / `invoked`, 64 characters at most).
   * Required, so a new tool cannot ship without one: several of these take tens
   * of seconds, and a silent wait reads as a broken app.
   */
  status: { invoking: string; invoked: string };
  /**
   * Starts background work that the caller collects with a second tool. OpenAI
   * counts "starting stateful jobs or workflows, queuing work" as not read-only,
   * so such a tool gets readOnlyHint false although it changes nothing anyone
   * can see. Kept apart from `readOnly`, which also tags the REST surface.
   */
  startsJob?: boolean;
}

const RAW_TOOLS: ToolDef[] = [
  {
    name: "plan_route",
    title: "Plan a Multi-City Route",
    description: "Lay out a multi-city trip: direction of travel, regions crossed, backtracking, where a surface sector could replace a flight, and how complex the trip is to ticket. Give it your cities. It does not choose airlines and gives no prices - use route_estimate for a price range and trip_idea_create to hand the trip to AirTreks.",
    schema: planRouteSchema,
    fn: planRoute,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Working out how to ticket this route…", invoked: "Route plan ready" },
  },
  {
    name: "trip_idea_create",
    title: "Submit a Trip Request (Consultant Handoff)",
    description: "Submit the customer's trip to AirTreks as a complete, structured trip request - a human travel consultant takes over from there, and the traveler is emailed a link to their own trip page in the browser, with priced options they can buy. Ask the traveler for everything before calling, never guess or fill in defaults: name, email, the cities in order (3-letter IATA codes), a departure date for every leg (the traveler's own dates, never invented; send datesGivenByTraveler true only when they gave them), number of passengers, cabin (economy, premium or business), and their answers to AirTreks' planning questions. Also ask about budget, flexible dates, preferences and anything else the consultant should know. Nothing is submitted until every detail is given: a call that is missing something only returns what is missing (status \"needs_input\"). Call once without questionsAnswers to receive the current planning questions to put to the traveler.",
    schema: tripIdeaCreateSchema,
    fn: tripIdeaCreate,
    readOnly: false,
    requiresKey: false,
    status: { invoking: "Checking the trip request with AirTreks…", invoked: "AirTreks responded" },
  },
  {
    name: "route_estimate",
    title: "Estimate the Price of a Multi-City Route",
    description: "Get a price range for a multi-city or round-the-world trip, drawn from what AirTreks customers have actually paid on those routes. Give it the cities and it returns a per-person range in USD with how much history sits behind it. Use it when someone asks what a trip will cost and you don't have exact dates yet — it needs no dates and no passenger details. It is a range from past bookings, not a live quote, so it will not reflect today's availability or seasonality; it tells you the right ballpark before anyone commits to dates.",
    schema: routeEstimateSchema,
    fn: routeEstimate,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Looking up what travellers paid on this route…", invoked: "Checked AirTreks fare history" },
  },
  {
    name: "fare_quote",
    title: "Price a Specific Itinerary with Live Fares",
    description: "Get live, bookable-quality fares for one specific itinerary — actual flights, actual prices, for the dates given. Needs a departure date for every flown leg. Use this once the customer has settled on cities and dates and wants real numbers rather than a ballpark; use route_estimate instead when dates are still open. It prices the itinerary as a single fare, so very long or awkward multi-continent trips may come back unpriceable — those genuinely need to be split across separate tickets, which is what AirTreks consultants do by hand. Live fares unlock with an AirTreks key (free for 3 days at 100 searches a day, with a confirmed email) or after the traveler leaves their trip with AirTreks (trip_idea_create) and confirms their email; after the free days, buy searches. Until then this answers with how to unlock and points to route_estimate.",
    schema: fareQuoteSchema,
    fn: fareQuote,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Checking live fares, up to 40 seconds…", invoked: "Live fares checked" },
    // One live provider search per call.
    upstreamCost: 1,
  },
  {
    name: "itinerary_quote",
    title: "Price a Whole Multi-Stop Trip",
    description: "Price a complete multi-stop or round-the-world trip and get back several ways of ticketing it — cheapest, fastest, fewest stops — with the actual tickets each one is built from. Use this for trips that will not go on a single fare, which is most itineraries with 3+ stops; use fare_quote when you want one specific itinerary on one ticket. It takes about a minute, so it returns a quoteReference immediately; call itinerary_quote_status with it straight away, and that call waits for the result. Keep that reference — it is the only way to retrieve the quote. Live fares unlock with an AirTreks key (free for 3 days at 100 searches a day, with a confirmed email) or after the traveler leaves their trip with AirTreks (trip_idea_create) and confirms their email; after the free days, buy searches. Until then this answers with how to unlock and points to route_estimate.",
    schema: itineraryQuoteSchema,
    fn: itineraryQuote,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Starting to price the whole trip…", invoked: "Pricing started, about a minute" },
    // The quote runs as a background job that itinerary_quote_status collects.
    startsJob: true,
    // Charged per call from the leg count: this fans out across many provider
    // searches, so a flat cost would let the priciest tool draw the least budget.
    upstreamCost: estimateSearches,
  },
  {
    name: "itinerary_quote_status",
    title: "Retrieve a Multi-Stop Trip Quote",
    description: "Fetch the result of an itinerary_quote using the quoteReference it returned. Call it straight away: it waits up to about 40 seconds for a quote that is still pricing, then returns the finished options, or status 'pending' if the quote needs one more call. Costs nothing and does no searching, so call it again rather than starting a second quote.",
    schema: itineraryQuoteStatusSchema,
    fn: itineraryQuoteStatus,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Pricing the trip, about a minute in all…", invoked: "Trip pricing checked" },
  },
  {
    name: "route_validate",
    title: "Validate a Multi-City Routing",
    description: "Validate a multi-city flight routing for feasibility. Checks alliance carrier rules, identifies dead legs, warns about poison carriers, and estimates bookability. Use this before building an itinerary to catch routing problems early.",
    schema: routeValidateSchema,
    fn: routeValidate,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Checking the routing against fare rules…", invoked: "Routing checked" },
  },
  {
    name: "route_suggest",
    title: "Suggest Multi-Stop Routings",
    description: "Get suggested multi-stop flight routings based on regions, direction, and alliance preference. Returns up to 3 proven routing templates with bookability ratings. Great for trip planning inspiration.",
    schema: routeSuggestSchema,
    fn: routeSuggest,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Finding proven multi-stop routings…", invoked: "Routings suggested" },
  },
  {
    name: "hub_check",
    title: "Check Airport Hub Connections",
    description: "Check the best connection between two airports. Identifies dead legs (routes that fail on alliance fares), suggests hub routing fixes, and shows proven carrier combinations. Essential for transpacific, kangaroo, and intra-Asia routing.",
    schema: hubCheckSchema,
    fn: hubCheck,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Checking hub connections…", invoked: "Connections checked" },
  },
  {
    name: "fare_product_match",
    title: "Match the Right Fare Product",
    description: "Recommend the best fare product type for a route — RTW, Circle Pacific, Circle Atlantic, Open Jaw, or Custom Multi-City. Considers stop count, direction, and backtracking to match the right alliance fare structure.",
    schema: fareProductMatchSchema,
    fn: fareProductMatch,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Matching the right fare type…", invoked: "Fare type matched" },
  },
  {
    name: "custom_route_build",
    title: "Build a Custom Segmented Route",
    description: "Break a complex multi-city itinerary into its individual legs and show where a consultant adds value: which legs are routine, which need expertise (Gulf bridge connections, surface sectors, long-haul gaps), and how complex the trip is to ticket. It does not choose airlines and gives no prices - use route_estimate for a price range. Use it for any route with 4+ stops, backtracking, or region combinations that alliance fares can't cover.",
    schema: customRouteBuildSchema,
    fn: customRouteBuild,
    readOnly: true,
    requiresKey: false,
    status: { invoking: "Splitting the route into tickets…", invoked: "Ticket breakdown ready" },
  },
];

// Resolve metro codes (TYO, LON, NYC...) before any lookup; applies to every
// tool on both transports (AIR-496).
export function normalizeCityArgs(args: any): any {
  if (args && Array.isArray(args.cities)) args.cities = args.cities.map((c: unknown) => typeof c === "string" ? normalizeCode(c) : c);
  if (typeof args?.from === "string") args.from = normalizeCode(args.from);
  if (typeof args?.to === "string") args.to = normalizeCode(args.to);
  return args;
}

// The routing tools are pure lookups against bundled data, and the pricing tools
// read AirTreks' own fare history and engine: a bounded backend, which OpenAI's
// definition does not count as open-world. trip_idea_create is the exception: it
// submits a trip request. ChatGPT requires all three hints to be present, so
// destructiveHint is spelled out even where readOnlyHint already implies it.
//
// trip_idea_create is destructive in OpenAI's sense: the request emails the
// traveller and notifies a consultant, and those sends cannot be recalled, which
// their guidelines count as irreversible even though the lead itself is additive.
// The hint makes ChatGPT ask the user before sending their details to AirTreks.
//
// A tool that starts a background job (itinerary_quote) is not read-only by
// OpenAI's rule, but it is additive, private and repeatable at a cost, so only
// readOnlyHint moves. ChatGPT then asks before each whole-trip quote.
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const STARTS_JOB = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const LEAD_TOOL = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

export function toolAnnotations(tool: ToolDef) {
  if (!tool.readOnly) return { ...LEAD_TOOL };
  return tool.startsJob ? { ...STARTS_JOB } : { ...READ_ONLY };
}

/**
 * The Apps SDK fields on a tool descriptor. Other clients ignore them.
 * `securitySchemes` lives in `_meta` because the MCP SDK's registerTool drops a
 * top-level one, and OpenAI reads the `_meta` copy. Declared per tool, as their
 * auth guide asks, and "noauth" because every tool is open; a tool re-gated
 * through requiresKey would need its own scheme here.
 */
export function toolMeta(tool: ToolDef): Record<string, unknown> {
  return {
    securitySchemes: [{ type: "noauth" }],
    "openai/toolInvocation/invoking": tool.status.invoking,
    "openai/toolInvocation/invoked": tool.status.invoked,
  };
}

/** True for tools where one call reaches a paid provider. */
export function costsUpstream(tool: ToolDef): boolean {
  if (typeof tool.upstreamCost === "function") return true;
  return (tool.upstreamCost ?? 0) > 0;
}

/** Searches to charge for this specific call. */
export function upstreamCostOf(tool: ToolDef, args: unknown): number {
  const cost = tool.upstreamCost;
  if (typeof cost === "function") {
    try {
      return Math.max(1, Math.trunc(cost(args)));
    } catch {
      // A cost function that throws must not become a free call.
      return 1;
    }
  }
  return cost ?? 0;
}

/**
 * How a caller who hit their own daily share gets more (AIR-1536). Said only for
 * the per-caller limit: when the whole day's budget is gone, nothing a caller
 * does will help, so it says nothing.
 */
export function moreAccess(reason?: "global" | "caller"): string {
  if (reason !== "caller") return "";
  const caller = currentCaller() ?? "";
  if (caller.startsWith("at_")) {
    return payLinks().length > 0 || process.env.PAY_LINK_URL
      ? " To keep going today, buy searches for this key: call GET https://mcp.airtreks.com/balance with your key, which returns your link."
      : " To keep going today, email partnerships@airtreks.com and ask to add searches to this key.";
  }
  return " For a higher daily limit, get a free key with a confirmed email (100 live searches a day for 3 days): POST https://mcp.airtreks.com/register with {\"email\": \"you@example.com\", \"name\": \"Your Name\"}; we email a link that a person opens to see the key.";
}

/**
 * Wrap a spending tool so it cannot run once the day's upstream budget is gone.
 *
 * Applied here rather than per-transport because both the MCP path (index.ts
 * `tracked`) and the REST path (rest.ts `executeRestTool`) invoke `tool.fn` — so
 * this is the one place that covers both, and a new transport inherits it.
 */
function withBudget(tool: ToolDef): ToolDef {
  if (!costsUpstream(tool)) return tool;

  const inner = tool.fn;
  return {
    ...tool,
    fn: async (args: any) => {
      const verdict = chargeSpend(upstreamCostOf(tool, args));
      if (!verdict.allowed) {
        // Not an error: the agent should fall back, not retry. Say what to do.
        return {
          message:
            "Live fare pricing has reached its limit for today. It resets at midnight UTC." + moreAccess(verdict.reason),
          tryInstead:
            "route_estimate gives a price range for the same cities from AirTreks fare history, needs no dates, and is always available.",
          planYourTrip: TRIP_PLANNER_URL,
        };
      }
      return inner(args);
    },
  };
}

/**
 * Live pricing is for leads and paying keys (AIR-1538). Outermost on a spending tool,
 * so a locked caller costs us nothing: no search, no spend charge.
 */
export function withLeadGate(tool: ToolDef): ToolDef {
  if (!costsUpstream(tool)) return tool;
  const inner = tool.fn;
  return {
    ...tool,
    fn: async (args: any) => {
      const access = liveAccess(currentCaller());
      if (!access.allowed) return lockedAnswer(access.reason);
      return inner(args);
    },
  };
}

/**
 * What an estimate says about getting more. An estimate is where most callers stop, so it ends with
 * the two ways forward: ask again with a different route, or send a real trip and a verified email
 * for actual fare options. A caller who can already price live is pointed at the live tools instead.
 */
export const ESTIMATE_GET_MORE =
  "This is a free estimate, and you can get more of them by changing the route and asking again. For a taste of live fares, register for a free key (POST https://mcp.airtreks.com/register with an email and name): 100 live searches a day for 3 days. Or submit a valid round-the-world or multi-stop trip with a verified email (trip_idea_create, with the traveler's details and a date for every leg): AirTreks emails the traveler a link to their own trip page in the browser, with a few real fare options, live pricing, seat availability and itineraries they can buy. To keep pricing live after the free days, buy searches.";
export const ESTIMATE_LIVE_NEXT =
  "To see actual fares for dates, call fare_quote for one itinerary or itinerary_quote for a whole multi-stop trip.";

export function withEstimateNudge(tool: ToolDef): ToolDef {
  if (tool.name !== "route_estimate") return tool;
  const inner = tool.fn;
  return {
    ...tool,
    fn: async (args: any) => {
      const result = await inner(args);
      if (!result || typeof result !== "object" || result.error) return result;
      return liveAccess(currentCaller()).allowed
        ? { ...result, nextStep: ESTIMATE_LIVE_NEXT }
        : { ...result, getMore: ESTIMATE_GET_MORE };
    },
  };
}

/**
 * A submitted trip earns the free live-fare window, once the address is confirmed. A caller with a key
 * has a confirmed address already, so its window opens now. A caller with no key is emailed a link to
 * confirm the address; confirming gives them a key and opens the window. Either way the trip itself
 * has already gone to a consultant, and the reply says what happens next.
 */
export function withLeadMark(tool: ToolDef): ToolDef {
  if (tool.name !== "trip_idea_create") return tool;
  const inner = tool.fn;
  return {
    ...tool,
    fn: async (args: any) => {
      const result = await inner(args);
      // Created, or already on file: either way we have their details. A call that only asked
      // for more detail, or failed, earns nothing.
      if (!(result && typeof result === "object" && ((result.success === true && result.tripIdeaId != null) || result.duplicate === true))) {
        return result;
      }
      const caller = currentCaller();
      const hasKey = !!caller?.startsWith("at_") && !!lookupKey(caller);
      if (result.success === true && result.tripIdeaId != null) {
        // The request is in front of the consultants now, and shows in Copilot. This only tells the channel.
        notify("MCP trip sent: request #" + result.tripIdeaId + (result.route ? ", " + oneLine(String(result.route).replace(/\s*->\s*/g, "-"), 160) : "") + (hasKey ? " (has a key)" : " (no key, emailed a confirm link)"));
      }
      if (hasKey && caller) {
        markLead(caller);
        return { ...result, liveFares: `Live fares are on for this key for ${TRIAL_DAYS} days (${TRIAL_SEARCHES_PER_DAY} searches a day). Estimates stay free.` };
      }
      if (typeof args?.email === "string" && typeof args?.name === "string") {
        const sent = await sendKeyLink(args.email, args.name, { fromTrip: true });
        if (sent.ok) {
          return {
            ...result,
            liveFares: `We emailed ${sent.address} a link to confirm the address. Confirming gives a free key: ${TRIAL_SEARCHES_PER_DAY} live fare searches a day for ${TRIAL_DAYS} days. Until then only estimates are available.`,
          };
        }
      }
      return result;
    },
  };
}

/** The registry as served: spending tools carry their budget guard and the lead gate. */
export const TOOLS: ToolDef[] = RAW_TOOLS.map((t) => withEstimateNudge(withLeadMark(withLeadGate(withBudget(t)))));
