import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DIR = mkdtempSync(join(tmpdir(), "lead-gate-"));
process.env.DATA_DIR = DIR;
process.env.UPSTREAM_DAILY_BUDGET = "100000";
delete process.env.LIVE_PRICING_OPEN;

const { registerSelfServeKey, createInternalKey, registerKey } = await import("./api-keys.js");
const gate = await import("./lead-gate.js");
const { runAsCaller } = await import("./caller.js");
const { withLeadGate, withLeadMark, TOOLS } = await import("../tools/registry.js");
const { classifyOutcome } = await import("./usage.js");
const { writeJson } = await import("./store.js");
const { peekSpend, _resetLedgerForTests } = await import("./spend-ledger.js");

type Tool = Parameters<typeof withLeadGate>[0];

function fakeTool(name: string, fn: (a: any) => any, upstreamCost: number | undefined = 1): Tool {
  return {
    name,
    title: name,
    description: name,
    schema: {},
    fn,
    readOnly: true,
    requiresKey: false,
    upstreamCost,
    status: { invoking: "x", invoked: "y" },
  } as Tool;
}

let n = 0;
const newKey = () => registerSelfServeKey(`lead${++n}@example.com`, "Lead")!;
const SESSION = () => `sess:s${++n}`;

/** Make a self-serve key's free day end, by editing the file the key store re-reads. */
function endTrial(key: string) {
  const path = join(DIR, "api-keys.json");
  const store = JSON.parse(readFileSync(path, "utf8"));
  store.keys.find((k: any) => k.key === key).trialEndsAt = new Date(Date.now() - 1000).toISOString();
  writeFileSync(path, JSON.stringify(store));
}

test("a caller with no key and no trip is locked, and the answer says how to unlock", () => {
  gate._resetLeadGateForTests();
  const a = gate.liveAccess("ip:203.0.113.5");
  assert.deepEqual(a, { allowed: false, reason: "no_key" });
  const ans = gate.lockedAnswer("no_key");
  assert.equal(ans.liveAccess, "locked");
  assert.match(ans.tryInstead, /route_estimate/);
  assert.match(ans.tryInstead, /trip_idea_create/);
  assert.match(ans.tryInstead, /\/register/);
});

test("a locked call never runs the tool and never charges a search", async () => {
  gate._resetLeadGateForTests();
  _resetLedgerForTests(0);
  let ran = 0;
  const tool = withLeadGate(fakeTool("fare_quote", () => { ran++; return { options: [] }; }));
  const out: any = await runAsCaller("ip:203.0.113.6", () => tool.fn({}));
  assert.equal(out.liveAccess, "locked");
  assert.equal(ran, 0);
  assert.equal(peekSpend().spent, 0);
  assert.equal(classifyOutcome("fare_quote", out), "locked");
});

test("submitting a trip unlocks live pricing for that conversation only", async () => {
  gate._resetLeadGateForTests();
  const mine = SESSION();
  const other = SESSION();
  const live = withLeadGate(fakeTool("fare_quote", () => ({ options: ["x"] })));
  const submit = withLeadMark(fakeTool("trip_idea_create", () => ({ success: true, tripIdeaId: 7 }), 0));

  assert.equal(((await runAsCaller(mine, () => live.fn({}))) as any).liveAccess, "locked");
  await runAsCaller(mine, () => submit.fn({}));
  assert.deepEqual(await runAsCaller(mine, () => live.fn({})), { options: ["x"] });
  assert.equal(((await runAsCaller(other, () => live.fn({}))) as any).liveAccess, "locked", "another conversation stays locked");
});

test("a trip already on file counts; a call that only asks questions, or fails, does not", async () => {
  for (const [label, result, unlocks] of [
    ["duplicate", { duplicate: true }, true],
    ["needs input", { status: "needs_input", questions: [] }, false],
    ["error", { error: "nope" }, false],
    ["success false", { success: false }, false],
  ] as const) {
    gate._resetLeadGateForTests();
    const who = SESSION();
    const submit = withLeadMark(fakeTool("trip_idea_create", () => result, 0));
    await runAsCaller(who, () => submit.fn({}));
    assert.equal(gate.liveAccess(who).allowed, unlocks, label);
  }
});

test("a conversation's unlock ends after 24 hours", () => {
  gate._resetLeadGateForTests();
  const who = SESSION();
  const t0 = Date.now();
  gate.markLead(who, t0);
  assert.equal(gate.liveAccess(who, t0 + gate.CONVERSATION_UNLOCK_MS - 1000).allowed, true);
  assert.equal(gate.liveAccess(who, t0 + gate.CONVERSATION_UNLOCK_MS + 1000).allowed, false);
});

test("a shared AI-platform pool is never unlocked by one person's trip", () => {
  gate._resetLeadGateForTests();
  gate.markLead("platform:anthropic");
  assert.equal(gate.liveAccess("platform:anthropic").allowed, false);
});

test("an email key in its free day can use live pricing", () => {
  gate._resetLeadGateForTests();
  const k = newKey();
  assert.deepEqual(gate.liveAccess(k.key), { allowed: true, via: "free day" });
});

test("after the free day the key is locked until it pays or submits a trip", async () => {
  gate._resetLeadGateForTests();
  const k = newKey();
  endTrial(k.key);
  const a = gate.liveAccess(k.key);
  assert.deepEqual(a, { allowed: false, reason: "trial_ended" });
  assert.match(gate.lockedAnswer("trial_ended").tryInstead, /\/balance/);

  // Bought searches unlock it.
  writeJson("balances.json", { balances: { [k.key]: 500 }, lastPaidAt: {}, events: [] });
  assert.deepEqual(gate.liveAccess(k.key), { allowed: true, via: "paid" });
  writeJson("balances.json", { balances: {}, lastPaidAt: {}, events: [] });
  assert.equal(gate.liveAccess(k.key).allowed, false, "spent down to nothing, locked again");

  // A submitted trip unlocks it for good.
  const submit = withLeadMark(fakeTool("trip_idea_create", () => ({ success: true, tripIdeaId: 9 }), 0));
  await runAsCaller(k.key, () => submit.fn({}));
  assert.deepEqual(gate.liveAccess(k.key), { allowed: true, via: "lead" });
});

test("a key's lead status survives a restart (it is on disk)", () => {
  gate._resetLeadGateForTests();
  const k = newKey();
  endTrial(k.key);
  gate.markLead(k.key);
  const saved = JSON.parse(readFileSync(join(DIR, "leads.json"), "utf8"));
  assert.ok(saved.keys[k.key]);
  assert.equal(gate.hasLead(k.key), true);
});

test("our own keys and keys issued by hand are never locked", () => {
  gate._resetLeadGateForTests();
  const internal = createInternalKey("gate-test");
  assert.equal(gate.liveAccess(internal.key).allowed, true);
  const partner = registerKey("partner-gate@example.com", "Partner");
  assert.deepEqual(gate.liveAccess(partner.key), { allowed: true, via: "partner" });
});

test("local use (no caller) is never locked", () => {
  assert.equal(gate.liveAccess(undefined).allowed, true);
});

test("LIVE_PRICING_OPEN=1 turns the gate off", () => {
  gate._resetLeadGateForTests();
  process.env.LIVE_PRICING_OPEN = "1";
  try {
    assert.equal(gate.liveAccess("ip:203.0.113.9").allowed, true);
  } finally {
    delete process.env.LIVE_PRICING_OPEN;
  }
});

test("free tools and the status check are not gated", async () => {
  gate._resetLeadGateForTests();
  const est = withLeadGate(fakeTool("route_estimate", () => ({ range: 1 }), 0));
  const status = withLeadGate(fakeTool("itinerary_quote_status", () => ({ status: "pending" }), 0));
  assert.deepEqual(await runAsCaller("ip:203.0.113.10", () => est.fn({})), { range: 1 });
  assert.deepEqual(await runAsCaller("ip:203.0.113.10", () => status.fn({})), { status: "pending" });
});

test("in the served registry, fare_quote and itinerary_quote are gated and route_estimate is not", async () => {
  gate._resetLeadGateForTests();
  const by = (name: string) => TOOLS.find((t) => t.name === name)!;
  for (const name of ["fare_quote", "itinerary_quote"]) {
    const out: any = await runAsCaller("ip:203.0.113.11", () => by(name).fn({ cities: ["PDX", "LHR"], dates: ["2027-04-15"] }));
    assert.equal(out.liveAccess, "locked", name);
  }
  const est: any = await runAsCaller("ip:203.0.113.11", () => by("route_estimate").fn({ cities: ["PDX", "LHR"] }));
  assert.notEqual(est?.liveAccess, "locked");
});

test("tool descriptions tell agents live fares need a lead or a key", () => {
  for (const name of ["fare_quote", "itinerary_quote"]) {
    assert.match(TOOLS.find((t) => t.name === name)!.description, /unlock/i, name);
  }
});

test("the locked answer tells someone who has a key where to send it and how to check it", () => {
  const ans = gate.lockedAnswer("no_key") as { haveAKey: string };
  assert.match(ans.haveAKey, /X-API-Key/);
  assert.match(ans.haveAKey, /Authorization: Bearer <key>/);
  assert.match(ans.haveAKey, /\?key=<key>/);
  assert.match(ans.haveAKey, /new conversation/);
  assert.match(ans.haveAKey, /\/balance/);
  assert.ok(!JSON.stringify(gate.lockedAnswer("trial_ended")).includes("haveAKey"), "a key that is recognized but ended gets the balance link instead");
});
