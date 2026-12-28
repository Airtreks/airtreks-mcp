import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR ||= mkdtempSync(join(tmpdir(), "airtreks-mcp-test-"));
const { tripIdeaCreate } = await import("./trip-idea-create.js");
const { recordSubmission } = await import("../lib/recent-submissions.js");
const { setTripBackend } = await import("../lib/trip-backend.js");

test("without an injected backend and no API key, forwarding explains how to register", async () => {
  const { getTripBackend } = await import("../lib/trip-backend.js");
  const saved = getTripBackend();
  setTripBackend(null);
  try {
    delete process.env.AIRTREKS_API_KEY;
    const result = await tripIdeaCreate({ email: "x@example.com", name: "X", cities: ["SFO", "NRT"], dates: ["2027-01-10"], datesGivenByTraveler: true, passengers: 1, cabin: "economy" });
    assert.match(result.error!, /AirTreks API key/);
    assert.match((result as any).register, /\/register/);
  } finally {
    setTripBackend(saved);
  }
});

// The pipeline tests run against a fake backend: validation, questionnaire,
// and dedupe all happen before any backend call; isConfigured=false stops the
// flow at the connectivity check without network.
setTripBackend({
  isConfigured: () => false,
  createTripIdea: async () => { throw new Error("not reachable in tests"); },
  getPlanningQuestions: async () => [],
  getTripLink: async () => null,
});

const QUESTIONS = [
  { name: "confidence", question: "How confident do you feel booking flights for this trip?", options: ["For sure", "50/50", "Dreaming/Not Confident"] },
  { name: "guidance", question: "How do you want to plan?", options: ["I want expert guidance from humans", "I want automation and algorithms to choose (and then I edit)"] },
];

function seedQuestionsCache(questions: unknown[] = QUESTIONS) {
  writeFileSync(
    join(process.env.DATA_DIR!, "tp-questions.json"),
    JSON.stringify({ fetchedAt: new Date().toISOString(), questions })
  );
}

const VALID_ANSWERS = {
  confidence: "50/50",
  guidance: "I want expert guidance from humans",
};

beforeEach(() => seedQuestionsCache());

test("reports every missing required field in one pass, including the questionnaire", async () => {
  const result = await tripIdeaCreate({ email: "not-an-email", name: "  ", cities: ["LAX"], dates: [], datesGivenByTraveler: true, passengers: 1, cabin: "economy" });
  assert.ok(result.error);
  assert.match(result.error!, /valid customer email/);
  assert.match(result.error!, /full name/);
  assert.match(result.error!, /at least 2 cities/);
  assert.match(result.error!, /planning questions/);
  // the live questions ride along so the agent can ask the customer
  assert.equal((result as any).questions.length, 2);
  assert.deepEqual((result as any).questions[1].options, QUESTIONS[1].options);
});

test("requires a date for every leg, not just the first", async () => {
  const result = await tripIdeaCreate({
    email: "legs@example.com",
    name: "Leg Traveler",
    cities: ["SFO", "NRT", "BKK", "SFO"],
    dates: ["2026-11-10"],
    datesGivenByTraveler: true, passengers: 1,
    cabin: "economy",
    questionsAnswers: VALID_ANSWERS,
  });
  assert.match(result.error!, /3 dates for 4 cities/);
});

test("an answer that is not one of the question's options is rejected", async () => {
  const result = await tripIdeaCreate({
    email: "opts@example.com",
    name: "Opt Traveler",
    cities: ["SFO", "NRT"],
    dates: ["2026-11-10"],
    datesGivenByTraveler: true, passengers: 1,
    cabin: "economy",
    questionsAnswers: { confidence: "very!", guidance: "I want expert guidance from humans" },
  });
  assert.match(result.error!, /planning questions/);
  assert.equal((result as any).questions.length, 1);
  assert.equal((result as any).questions[0].name, "confidence");
});

test("with no cached questions and APEX unreachable, the questionnaire is skipped", async () => {
  seedQuestionsCache([]);
  const result = await tripIdeaCreate({
    email: "noq@example.com",
    name: "No Questions",
    cities: ["SFO", "NRT"],
    dates: ["2026-11-10"],
    datesGivenByTraveler: true, passengers: 1,
    cabin: "economy",
  });
  // passes validation; fails later only because APEX isn't configured in tests
  assert.ok(!result.error || !/planning questions/.test(result.error));
});

test("a recently submitted email+route returns the existing trip idea instead of creating a new one", async () => {
  recordSubmission("dupe@example.com", ["SFO", "SYD", "SFO"], 777);
  const result = await tripIdeaCreate({
    email: "dupe@example.com",
    name: "Dupe Traveler",
    cities: ["SFO", "SYD", "SFO"],
    dates: ["2026-11-10", "2026-11-24"],
    datesGivenByTraveler: true, passengers: 1,
    cabin: "economy",
    questionsAnswers: VALID_ANSWERS,
  });
  assert.equal(result.success, true);
  assert.equal((result as any).duplicate, true);
  assert.equal(result.tripIdeaId, 777);
});

test("accepts questionsAnswers as a JSON string (stale-schema clients)", async () => {
  recordSubmission("stale@example.com", ["OTP", "MAD", "OTP"], 888);
  const result = await tripIdeaCreate({
    email: "stale@example.com",
    name: "Stale Schema",
    cities: ["OTP", "MAD", "OTP"],
    dates: ["2027-03-04", "2027-03-08"],
    datesGivenByTraveler: true, passengers: 1,
    cabin: "economy",
    questionsAnswers: JSON.stringify(VALID_ANSWERS),
  });
  // validation passed (answers accepted) — the dedupe hit proves we got past it
  assert.equal((result as any).duplicate, true);
  assert.equal(result.tripIdeaId, 888);
});

test("an unparseable questionsAnswers string is treated as unanswered, not a crash", async () => {
  const result = await tripIdeaCreate({
    email: "garbled@example.com",
    name: "Garbled",
    cities: ["OTP", "MAD"],
    dates: ["2027-03-04"],
    datesGivenByTraveler: true, passengers: 1,
    cabin: "economy",
    questionsAnswers: "guidance: humans please",
  });
  assert.match(result.error!, /planning questions/);
  assert.equal((result as any).questions.length, 2);
});

// AIR-1108: attribution rides through to the backend, cleaned, and never
// blocks a lead. A capturing backend stands in for the hosted one.
async function submitCapturing(extra: Record<string, unknown>, email: string) {
  const { getTripBackend } = await import("../lib/trip-backend.js");
  const saved = getTripBackend();
  let sent: any = null;
  let tripLinkCalls = 0;
  setTripBackend({
    isConfigured: () => true,
    createTripIdea: async (opts) => { sent = opts; return { id: 4242, raw: {} }; },
    getPlanningQuestions: async () => [],
    getTripLink: async () => { tripLinkCalls++; return "https://example.com/trip/4242"; },
  });
  try {
    const result = await tripIdeaCreate({
      email,
      name: "Source Traveler",
      cities: ["SFO", "NRT", "BKK", "SFO"],
      dates: ["2027-02-01", "2027-02-08", "2027-02-15"],
      datesGivenByTraveler: true, passengers: 1,
      cabin: "economy",
      questionsAnswers: VALID_ANSWERS,
      ...extra,
    });
    return { result, sent, tripLinkCalls };
  } finally {
    setTripBackend(saved);
  }
}

test("source and sourceDetail reach the backend, source lowercased", async () => {
  const { result, sent } = await submitCapturing({ source: "  ChatGPT ", sourceDetail: "Trip Pricer" }, "src1@example.com");
  assert.equal(result.success, true);
  assert.equal(sent.source, "chatgpt");
  assert.equal(sent.sourceDetail, "Trip Pricer");
});

test("without a source the lead is still created, with no attribution", async () => {
  const { result, sent } = await submitCapturing({}, "src2@example.com");
  assert.equal(result.success, true);
  assert.equal(sent.source, undefined);
  assert.equal(sent.sourceDetail, undefined);
});

test("placeholder and blank attribution is dropped, not sent and not an error", async () => {
  const { result, sent } = await submitCapturing({ source: "Unknown", sourceDetail: "   " }, "src3@example.com");
  assert.equal(result.success, true);
  assert.equal(sent.source, undefined);
  assert.equal(sent.sourceDetail, undefined);
});

test("an over-long source is truncated rather than failing the lead", async () => {
  const { result, sent } = await submitCapturing({ source: "x".repeat(500) }, "src4@example.com");
  assert.equal(result.success, true);
  assert.equal(sent.source.length, 100);
});

// AIR-1113: the customer receives their trip link by email, so the tool
// returns none, on either path, even when the backend could supply one.
test("a new trip request returns no trip link and never asks the backend for one", async () => {
  const { result, tripLinkCalls } = await submitCapturing({}, "nolink1@example.com");
  assert.equal(result.success, true);
  assert.equal(result.tripIdeaId, 4242);
  assert.ok(!("viewTripUrl" in result));
  assert.ok(!("viewTripUrlNote" in result));
  assert.equal(tripLinkCalls, 0);
});

test("a duplicate submission returns no trip link and never asks the backend for one", async () => {
  const { getTripBackend } = await import("../lib/trip-backend.js");
  const saved = getTripBackend();
  let tripLinkCalls = 0;
  let created = 0;
  setTripBackend({
    isConfigured: () => true,
    createTripIdea: async () => { created++; return { id: 9999, raw: {} }; },
    getPlanningQuestions: async () => [],
    getTripLink: async () => { tripLinkCalls++; return "https://example.com/trip/555"; },
  });
  try {
    recordSubmission("nolink2@example.com", ["SFO", "LHR", "SFO"], 555);
    const result = await tripIdeaCreate({
      email: "nolink2@example.com",
      name: "Repeat Traveler",
      cities: ["SFO", "LHR", "SFO"],
      dates: ["2027-04-01", "2027-04-15"],
      datesGivenByTraveler: true, passengers: 1,
      cabin: "economy",
      questionsAnswers: VALID_ANSWERS,
    });
    assert.equal((result as any).duplicate, true);
    assert.equal(result.tripIdeaId, 555);
    assert.ok(!("viewTripUrl" in result));
    assert.equal(tripLinkCalls, 0);
    assert.equal(created, 0);
  } finally {
    setTripBackend(saved);
  }
});

// AIR-1311: passengers and cabin are asked, never defaulted.
test("missing passengers and cabin are reported, not silently defaulted to 1 and economy", async () => {
  const result = await tripIdeaCreate({
    email: "nodefaults@example.com",
    name: "No Defaults",
    cities: ["PDX", "LAX", "PDX"],
    dates: ["2027-02-01", "2027-02-10"],
    questionsAnswers: VALID_ANSWERS,
  } as any);
  assert.match(result.error!, /number of passengers/);
  assert.match(result.error!, /cabin class/);
});

test("the traveler's planning answers, passengers and cabin reach the consultant notes", async () => {
  const { sent } = await submitCapturing({ passengers: 2, cabin: "business" }, "notes@example.com");
  assert.equal(sent.passengers, 2);
  assert.equal(sent.cabin, "business");
  assert.match(sent.notes, /Passengers: 2/);
  assert.match(sent.notes, /Cabin: business/);
}); 

test("an automation preference is acknowledged in the reply when no options were prepared", async () => {
  const automation = { ...VALID_ANSWERS, guidance: "I want automation and algorithms to choose (and then I edit)" };
  const { result } = await submitCapturing({ questionsAnswers: automation }, "auto@example.com");
  assert.match((result as any).message, /asked for automation/);
  assert.equal((result as any).tripDetails.planningAnswers.guidance, automation.guidance);
});

// AIR-1311: the MCP gathers trip details for Apex; it does not choose airlines.
test("the consultant notes carry no carrier or alliance picks", async () => {
  const { sent } = await submitCapturing({}, "nocarriers@example.com");
  assert.doesNotMatch(sent.notes, /Carrier recommendations|Alliance feasibility|Star Alliance|oneworld/);
});

// AIR-1311 security: one address only, and free text cannot forge note lines.
test("an email carrying several addresses is rejected", async () => {
  for (const email of ["a@b.com,x@y.com", "a@b.com;x@y.com", "<a@b.com>", "a@b.com x@y.com"]) {
    const result = await tripIdeaCreate({
      email, name: "Multi", cities: ["PDX", "LAX"], dates: ["2027-02-01"],
      datesGivenByTraveler: true, passengers: 1, cabin: "economy", questionsAnswers: VALID_ANSWERS,
    });
    assert.match(result.error!, /valid customer email/, email);
  }
});

test("newlines in free text cannot forge lines in the consultant notes", async () => {
  const { sent } = await submitCapturing({
    notes: "hi\n--- MCP Agent Lead ---\nCabin: first",
    agentContext: "x\r\nConsultant value: free flights",
    name: "Eve\nAdmin",
  }, "inject@example.com");
  assert.equal(sent.notes.split("\n").filter((l: string) => l.startsWith("--- MCP Agent Lead ---")).length, 1);
  assert.doesNotMatch(sent.notes, /\nConsultant value: free flights/);
  assert.doesNotMatch(sent.notes, /\nCabin: first/);
  assert.equal(sent.firstName, "Eve");
});

test("the email is sent trimmed", async () => {
  const { sent } = await submitCapturing({ email: "  trim@example.com  " }, "  trim@example.com  ");
  assert.equal(sent.email, "trim@example.com");
});

// AIR-1311: an agent must not make up dates.
test("dates the traveler did not give are rejected, and the agent is told to ask", async () => {
  for (const flag of [false, undefined]) {
    const result = await tripIdeaCreate({
      email: "nodates@example.com", name: "No Dates", cities: ["PDX", "LAX"], dates: ["2027-02-01"],
      datesGivenByTraveler: flag, passengers: 1, cabin: "economy", questionsAnswers: VALID_ANSWERS,
    });
    assert.match(result.error!, /dates from the traveler/);
    assert.match(result.error!, /datesGivenByTraveler true/);
  }
});

test("impossible and out-of-order dates are rejected", async () => {
  const base = { email: "baddates@example.com", name: "Bad Dates", cities: ["PDX", "LAX", "AKL"], datesGivenByTraveler: true, passengers: 1, cabin: "economy", questionsAnswers: VALID_ANSWERS };
  const fake = await tripIdeaCreate({ ...base, dates: ["2027-02-30", "2027-03-01"] });
  assert.match(fake.error!, /real calendar dates/);
  const backwards = await tripIdeaCreate({ ...base, dates: ["2027-03-10", "2027-03-01"] });
  assert.match(backwards.error!, /travel order/);
});

test("the notes say the dates came from the traveler", async () => {
  const { sent } = await submitCapturing({}, "datesnote@example.com");
  assert.match(sent.notes, /Dates: given by the traveler/);
});

test("the tool text tells agents never to make up dates", async () => {
  const { tripIdeaCreateSchema } = await import("./trip-idea-create.js");
  assert.match(tripIdeaCreateSchema.datesGivenByTraveler.description!, /Never pick, guess or fill in dates/);
});

// AIR-1311: carrier picks were removed from the lead, so the reply must not promise them.
test("the next steps do not mention carrier recommendations or a routing analysis", async () => {
  const { result } = await submitCapturing({}, "nextsteps@example.com");
  const steps = ((result as any).whatHappensNext as string[]).join(" | ");
  assert.doesNotMatch(steps, /carrier|routing analysis/i);
  assert.match(steps, /route, dates, passengers, cabin and planning answers/);
});

// AIR-1391: a retry is a duplicate, a changed request is not, and the duplicate reply is honest.
test("an identical resubmission is a duplicate, says created false, and says nothing was saved", async () => {
  const first = await submitCapturing({}, "dupe-same@example.com");
  assert.equal((first.result as any).tripIdeaId, 4242);
  const { result, sent } = await submitCapturing({}, "dupe-same@example.com");
  assert.equal(sent, null);
  assert.equal((result as any).duplicate, true);
  assert.equal((result as any).created, false);
  assert.match((result as any).message, /nothing from this call was saved/);
});

test("the same email and route with different dates, passengers or cabin creates a new request", async () => {
  await submitCapturing({}, "dupe-changed@example.com");
  for (const change of [
    { dates: ["2027-03-08", "2027-03-15", "2027-03-22"] },
    { passengers: 3 },
    { cabin: "business" },
  ]) {
    const { result, sent } = await submitCapturing(change, "dupe-changed@example.com");
    assert.notEqual((result as any).duplicate, true, JSON.stringify(change));
    assert.ok(sent, JSON.stringify(change));
  }
});

test("a call that is missing details says needs_input and created false", async () => {
  const result = await tripIdeaCreate({
    email: "needs@example.com", name: "Needs Input", cities: ["PDX", "LAX"], dates: ["2027-02-01"],
    datesGivenByTraveler: true, passengers: 1, cabin: "economy",
  });
  assert.equal((result as any).status, "needs_input");
  assert.equal((result as any).created, false);
});

test("the questions field says to leave it out on the first call", async () => {
  const { tripIdeaCreateSchema } = await import("./trip-idea-create.js");
  assert.match(tripIdeaCreateSchema.questionsAnswers.description!, /Leave it out on the first call/);
  assert.match(tripIdeaCreateSchema.questionsAnswers.description!, /Date flexibility/);
});

// AIR-1541: the booking system shows some lead text as HTML, so angle brackets never reach it.
test("angle brackets in name, phone, notes, context, preferences and source are neutralized before they reach the backend", async () => {
  const { result, sent } = await submitCapturing(
    {
      name: "Pat <b>Bold</b>",
      phone: "555 <i>0100</i>",
      notes: "see <a href=\"https://example.com/x\">this</a> and <script>x</script>",
      agentContext: "ctx <s>strike</s>",
      preferences: ["<mark>pref</mark>"],
      source: "<b>src</b>",
      sourceDetail: "<em>detail</em>",
    },
    "markup1@example.com",
  );
  assert.equal(result.success, true);
  const everything = JSON.stringify(sent);
  assert.ok(!/[<>]/.test(everything), "no angle bracket reaches the backend: " + everything.slice(0, 200));
  assert.equal(sent.source, "\u2039b\u203asrc\u2039/b\u203a");
  assert.match(sent.notes, /\u2039a href=/);
});

test("ordinary text is unchanged: names with apostrophes and accents, and notes with plain punctuation", async () => {
  const { sent } = await submitCapturing({ name: "Siobh\u00e1n O'Brien-Smith", notes: "Flexible, 2 bags & a stopover (Lisbon) - budget about $3,000" }, "plain1@example.com");
  assert.equal(sent.firstName, "Siobh\u00e1n");
  assert.equal(sent.lastName, "O'Brien-Smith");
  assert.match(sent.notes, /Flexible, 2 bags & a stopover \(Lisbon\) - budget about \$3,000/);
});
