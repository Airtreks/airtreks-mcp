import { z } from "zod";
import { getTripBackend, forwardTripRequest } from "../lib/trip-backend.js";
import { findRecentSubmission, recordSubmission, detailOf } from "../lib/recent-submissions.js";
import { getQuestionsCached } from "../lib/tp-questions.js";
import { planRoute } from "./plan-route.js";
import { TRIP_PLANNER_URL } from "../lib/links.js";
import { currentCaller } from "../lib/caller.js";
import { allowTripSubmission } from "../lib/trip-limits.js";

export const tripIdeaCreateSchema = {
  // Customer info
  email: z.string().max(254).describe("Customer email address (required)"),
  name: z.string().max(100).describe("Customer full name (required — the consultant contacts them by name)"),
  phone: z.string().max(40).optional().describe("Customer phone number"),

  // Trip details
  cities: z.array(z.string().max(8)).max(14).describe("Ordered list of 3-letter IATA city/airport codes (e.g. ['SFO', 'NRT', 'BKK'])"),
  dates: z.array(z.string().max(10)).min(1).max(14).describe("Departure dates, one per leg (ISO format, e.g. '2026-09-15') — a trip with N cities needs N-1 dates, all required. Ask the customer; never invent dates. If they only know roughly, use their stated estimates and set flexibleDates."),
  datesGivenByTraveler: z.boolean().describe("Required. true ONLY if the traveler told you these dates (or their own rough estimates) in this conversation. If they have not, ask them and wait for the answer. Never pick, guess or fill in dates, and never use today's date or a placeholder: a made-up date sends a consultant to work a trip that does not exist. A request with this false or missing is rejected."),
  passengers: z.number().int().min(1).describe("Number of passengers (required — ask the customer, there is no default)"),
  cabin: z.enum(["economy", "premium", "business"]).describe("Cabin class (required — ask the customer, there is no default)"),
  budget: z.enum(["budget", "mid", "premium", "business"]).optional().describe("Budget tier"),

  // Preferences
  flexibleDates: z.boolean().optional().describe("Are travel dates flexible?"),
  preferences: z.array(z.string().max(40)).max(10).optional().describe("Travel preferences: 'no-lcc', 'lounge-access', 'short-layovers', 'surface-ok'"),
  notes: z.string().max(2000).optional().describe("Additional notes or special requests from the customer"),

  // Agent context — what the AI agent learned during the conversation
  agentContext: z.string().max(4000).optional().describe("Summary of what the AI agent learned about this trip (auto-generated routing analysis, customer preferences discussed, etc.)"),

  // The Trip Planner questionnaire — dynamic, served by the backend (AIR-786)
  questionsAnswers: z.union([z.record(z.string(), z.string()), z.string()]).optional().describe("The customer's answers to AirTreks' planning questions, keyed by question name (e.g. {\"guidance\": \"I want expert guidance from humans\"}). The answers must come from the customer — never pick one yourself. A JSON-encoded string of the same object is also accepted. Leave it out on the first call: nothing is submitted, and the response (status \"needs_input\") lists the current questions and their options to ask the customer. It is required to submit. If the traveler answers \"Date flexibility\" to \"What matters most?\", also ask whether their dates can move and set flexibleDates."),

  // Attribution — which channel the request came through (AIR-1108)
  source: z.string().optional().describe("The AI platform or app this conversation is running in, lowercase (e.g. 'chatgpt', 'claude', 'perplexity'). Only tells AirTreks which channel the request came through — never put customer details here. Omit it if you don't know."),
  sourceDetail: z.string().optional().describe("Finer detail on source, such as the app or integration name (e.g. 'trip-pricer'). Never put customer details here."),
};

// Attribution must never cost a lead (AIR-1108), so bad values are dropped,
// not rejected. Same cleaning as Trip Planner's attribution.ts: trim, drop
// placeholders a model sends when it doesn't know. Capped well inside the
// 255-char Kite tracking columns so a pasted sentence cannot fail the insert.
const ATTRIBUTION_PLACEHOLDERS = new Set(["empty", "null", "undefined", "none", "unknown", "n/a", "[object object]"]);
const ATTRIBUTION_MAX_LENGTH = 100;

function cleanAttribution(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = neutralizeMarkup(value.trim().slice(0, ATTRIBUTION_MAX_LENGTH)).trim();
  if (!cleaned || ATTRIBUTION_PLACEHOLDERS.has(cleaned.toLowerCase())) return undefined;
  return cleaned;
}

// One address only: no commas, semicolons, angle brackets, quotes or spaces, so a
// downstream mailer cannot split it into several recipients (AIR-1311).
const STRICT_EMAIL = /^[^\s@,;<>()"'\\]+@[^\s@,;<>()"'\\]+\.[^\s@,;<>()"'\\]+$/;

// Free text becomes lines in the consultant notes. Flattening newlines and other
// control characters keeps a caller from forging lines like "--- MCP Agent Lead ---".
// Angle brackets become single guillemets: the booking system shows some lead text
// as HTML (bold and links survive its sanitizer in the activity log), and no name,
// phone or note needs a real "<" or ">" (AIR-1541).
function neutralizeMarkup(value: string): string {
  return value.replace(/</g, "\u2039").replace(/>/g, "\u203a");
}

function flatten(value: string | undefined): string | undefined {
  return value === undefined ? undefined : neutralizeMarkup(value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")).trim();
}

export async function tripIdeaCreate(args: {
  email: string;
  name: string;
  phone?: string;
  cities: string[];
  dates: string[];
  datesGivenByTraveler?: boolean;
  passengers: number;
  cabin: string;
  budget?: string;
  flexibleDates?: boolean;
  preferences?: string[];
  notes?: string;
  agentContext?: string;
  questionsAnswers?: Record<string, string> | string;
  source?: string;
  sourceDetail?: string;
}) {
  // Public-package mode (AIR-803): no backend injected — relay the call to
  // the hosted API, which runs this same pipeline server-side.
  const backend = getTripBackend();
  if (!backend) {
    return forwardTripRequest(args);
  }

  const {
    cities, dates, passengers, cabin, budget,
    flexibleDates, questionsAnswers,
    source, sourceDetail,
  } = args;
  const email = typeof args.email === "string" ? args.email.trim() : "";
  const name = flatten(args.name) ?? "";
  const phone = flatten(args.phone);
  const notes = flatten(args.notes);
  const agentContext = flatten(args.agentContext);
  const preferences = args.preferences?.map((p) => flatten(p) ?? "").filter(Boolean);

  // A lead is only created once all needed information exists (AIR-786).
  // The required set mirrors the backend's mandatory lead fields (route,
  // pax count, departure date, contact) — a drift-guard test backend-side pins it.
  // Report everything that's missing in one pass so the agent can collect it
  // in a single follow-up instead of failing field by field.
  const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
  const missing: string[] = [];
  if (!email || email.length > 254 || !STRICT_EMAIL.test(email)) missing.push("a valid customer email address");
  if (!name || !name.trim()) missing.push("the customer's full name");
  if (!cities || cities.length < 2) missing.push("at least 2 cities (ordered route)");
  else if (cities.some((c) => !/^[A-Za-z]{3}$/.test(c.trim()))) missing.push("3-letter IATA codes for every city (e.g. 'SFO', not 'San Francisco')");
  // No silent defaults (AIR-1311): a lead recorded as 1 passenger in economy
  // that the traveler never confirmed is a guess dressed up as a request.
  if (!Number.isInteger(passengers) || passengers < 1) missing.push("the number of passengers (ask the customer — there is no default)");
  if (!["economy", "premium", "business"].includes(cabin)) missing.push("the cabin class: economy, premium, or business (ask the customer — there is no default)");
  const legs = cities && cities.length >= 2 ? cities.length - 1 : 0;
  if (legs && (!dates || dates.length < legs)) missing.push(`a departure date for every leg — ${legs} dates for ${cities.length} cities (ISO format, e.g. '2026-09-15'; use the customer's best estimates plus flexibleDates if unsure)`);
  else if (dates?.some((d) => !ISO_DATE.test(d))) missing.push("every date in ISO format (YYYY-MM-DD)");
  else if (dates) {
    // Made-up dates (AIR-1311): the traveler must have supplied them, and they must be real and in order.
    if (args.datesGivenByTraveler !== true) missing.push("dates from the traveler: ask them when they want to leave each leg, wait for the answer, then resubmit with datesGivenByTraveler true. Do not guess or fill in dates");
    if (dates.some((d) => Number.isNaN(Date.parse(d)) || new Date(d).toISOString().slice(0, 10) !== d)) missing.push("real calendar dates (e.g. not 2027-02-30)");
    else if (dates.some((d, i) => i > 0 && d < dates[i - 1])) missing.push("dates in travel order (each leg on or after the one before)");
  }

  // The Trip Planner questionnaire (Sean, AIR-786: same questions as the TP
  // form). Fetched live — never hardcoded, so edits in TP admin apply here
  // without a redeploy. If the backend can't serve them and no cache exists, the
  // requirement is skipped: a lead without answers beats no lead.
  const tpQuestions = await getQuestionsCached();
  // Clients that cached the tool schema before questionsAnswers existed pass
  // the object JSON-stringified — accept that form so they don't loop forever
  // on "resubmit with questionsAnswers".
  let answers: Record<string, string> = {};
  if (typeof questionsAnswers === "string") {
    try {
      const parsed = JSON.parse(questionsAnswers);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) answers[k] = String(v);
      }
    } catch {
      // unparseable — treated as unanswered; the questions ride back below
    }
  } else if (questionsAnswers) {
    answers = questionsAnswers;
  }
  const unanswered = tpQuestions.filter((q) => {
    const a = answers[q.name]?.trim();
    if (!a) return true;
    return q.options.length > 0 && !q.options.some((o) => o.trim().toLowerCase() === a.toLowerCase());
  });
  if (unanswered.length) missing.push("the customer's answers to the planning questions (see 'questions' — resubmit with questionsAnswers keyed by question name, using one of each question's options)");

  if (missing.length) {
    return {
      status: "needs_input",
      created: false,
      error: `Cannot submit the trip request yet — still needed: ${missing.join("; ")}.`,
      questions: unanswered.length
        ? unanswered.map((q) => ({ name: q.name, question: q.question, options: q.options }))
        : undefined,
      hint: "Ask the customer for the missing details, then call trip_idea_create again.",
    };
  }

  // Map name-keyed answers to the add-from-indie wire format: question text ->
  // [answer], with the option's canonical casing (Triggers and the automation
  // gate match on exact question text).
  const questionsAnswersPayload: Record<string, string[]> = {};
  for (const q of tpQuestions) {
    const a = answers[q.name]!.trim();
    const canonical = q.options.find((o) => o.trim().toLowerCase() === a.toLowerCase()) ?? a;
    questionsAnswersPayload[q.question] = [canonical];
  }

  // The backend does not dedupe requests submitted this way, which MCP
  // leads never carry — guard against AI-agent retries creating duplicates.
  const detail = detailOf(dates, passengers, cabin);
  const recent = findRecentSubmission(email, cities, detail);
  if (recent) {
    return {
      success: true,
      duplicate: true,
      created: false,
      tripIdeaId: recent.tripIdeaId,
      message: `This same trip (same route, dates, passengers and cabin) was already submitted as trip request #${recent.tripIdeaId}, and an AirTreks travel consultant has it. No new request was created and nothing from this call was saved: any new notes or planning answers were not added. If something changed, change the dates, passengers or cabin and submit again, or tell the traveler to reply to their confirmation email.`,
      route: cities.map((c) => c.toUpperCase()).join(" -> "),
    };
  }

  // Cap how many trips one caller or one email can create a day (live pricing unlocks on a submitted trip).
  if (!allowTripSubmission(currentCaller(), email)) {
    return {
      success: false,
      created: false,
      limited: true,
      message: "This connection, or this email address, has already sent several trip requests today, and AirTreks has them. No new request was created. If something changed, reply to the confirmation email, or use the trip planner below.",
      bookWithAirTreks: TRIP_PLANNER_URL,
    };
  }

  // Check backend connectivity
  if (!backend.isConfigured()) {
    return {
      error: "AirTreks' trip submission service isn't available right now, so the trip request couldn't be created automatically.",
      fallback: {
        message: "Please submit your trip request directly at the link below. Include your route and travel dates.",
        route: cities.map((c) => c.toUpperCase()).join(" -> "),
        bookWithAirTreks: TRIP_PLANNER_URL,
      },
    };
  }

  // Run plan_route to generate routing intelligence
  const routeAnalysis = planRoute({
    cities,
    budget,
    preferences,
    pax: passengers,
  });

  // Build notes for the consultant
  const noteLines: string[] = [];
  noteLines.push("--- MCP Agent Lead ---");
  noteLines.push(`Channel: AI Agent (MCP)`);

  // Route analysis summary
  const analysis = routeAnalysis as Record<string, any>;
  if (analysis.direction) {
    noteLines.push(`Direction: ${analysis.direction}${analysis.backtracking ? " (backtracking detected)" : ""}`);
  }

  // Custom build details
  const customBuild = analysis.customBuild as Record<string, any> | undefined;
  if (customBuild) {
    if (customBuild.complexity) {
      noteLines.push(`\nComplexity: ${customBuild.complexity}`);
    }
    if (customBuild.consultantValueSummary) {
      noteLines.push(`Consultant value: ${customBuild.consultantValueSummary}`);
    }
    // Surface sectors
    const surfaces = customBuild.surfaceSectors as any[] | undefined;
    if (surfaces?.length) {
      noteLines.push(`\nSurface sector opportunities:`);
      for (const s of surfaces) {
        noteLines.push(`  ${s.insteadOf}: ${s.savings}`);
      }
    }
  }

  // No airline or alliance picks here: the MCP gathers the traveler's trip
  // details for Apex and does not choose carriers (AIR-1311).

  // Customer preferences
  if (budget) noteLines.push(`\nBudget: ${budget}`);
  noteLines.push(`Passengers: ${passengers}`);
  noteLines.push(`Cabin: ${cabin}`);
  noteLines.push("Dates: given by the traveler");
  if (flexibleDates) noteLines.push("Dates are flexible");
  if (preferences?.length) noteLines.push(`Preferences: ${preferences.join(", ")}`);
  // The traveler's own planning answers, in plain words, so no one downstream
  // has to dig them out of the structured payload (AIR-1311).
  noteLines.push("\nTraveler's planning answers:");
  for (const q of tpQuestions) noteLines.push(`  ${q.question} ${questionsAnswersPayload[q.question][0]}`);
  if (notes) noteLines.push(`\nCustomer notes: ${notes}`);
  if (agentContext) noteLines.push(`\nAgent context: ${agentContext}`);

  // Parse name
  const nameParts = (name || "").split(" ");
  const firstName = nameParts[0] || "";
  const lastName = nameParts.slice(1).join(" ") || "";

  try {
    const result = await backend.createTripIdea({
      firstName,
      lastName,
      email,
      phone,
      stops: cities.map((c) => c.toUpperCase()),
      dates,
      passengers,
      cabin,
      notes: noteLines.join("\n"),
      flexibleDates,
      questionsAnswers: questionsAnswersPayload,
      // Lowercased like Trip Planner's utm_source, so "ChatGPT" and "chatgpt"
      // report as one channel.
      source: cleanAttribution(source)?.toLowerCase(),
      sourceDetail: cleanAttribution(sourceDetail),
    });

    if (result.id) recordSubmission(email, cities, result.id, detail);

    // Solutions auto-created and emailed when the lead qualified (AIR-786).
    const solutionIds = Array.isArray(result.raw?.data?.solutionIds) ? result.raw.data.solutionIds : [];

    // The traveler's "how do you want to plan" answer must show in the reply
    // (AIR-1311). Automation was chosen but nothing was prepared: say so.
    const guidance = tpQuestions.find((q) => q.name === "guidance");
    const wantsAutomation = /automation/i.test(guidance ? questionsAnswersPayload[guidance.question][0] : "");
    const prefNote = wantsAutomation && !solutionIds.length
      ? " You asked for automation first: priced options weren't ready to send yet, so a consultant will pick this up with that preference noted."
      : "";

    // No trip link in the response: AirTreks emails the customer theirs.
    return {
      success: true,
      tripIdeaId: result.id,
      message: solutionIds.length
        ? `Trip request #${result.id} received by AirTreks — ${solutionIds.length} priced itinerary option(s) were automatically prepared and emailed to the customer. A travel consultant will follow up.`
        : `Trip request #${result.id} received by AirTreks. A travel consultant will review your ${cities.length - 1}-leg itinerary and reach out within 1 business day.${prefNote}`,
      route: cities.map((c) => c.toUpperCase()).join(" -> "),
      autoSolutionsSent: solutionIds.length || undefined,
      consultant: "A consultant will be assigned based on route expertise and availability.",
      whatHappensNext: [
        "An AirTreks consultant receives your route, dates, passengers, cabin and planning answers",
        "They'll review the route and work out the best pricing",
        "You'll get a detailed quote with exact fares within 1 business day",
        "The consultant can adjust the routing based on your feedback",
      ],
      tripDetails: {
        passengers,
        cabin,
        flexibleDates: !!flexibleDates,
        planningAnswers: Object.fromEntries(tpQuestions.map((q) => [q.name, questionsAnswersPayload[q.question][0]])),
      },
    };
  } catch (err: any) {
    return {
      success: false,
      error: `Couldn't submit the trip request: ${err.message}`,
      fallback: {
        message: "The automated system encountered an issue. Please submit your trip request directly.",
        route: cities.map((c) => c.toUpperCase()).join(" -> "),
        bookWithAirTreks: TRIP_PLANNER_URL,
      },
    };
  }
}
