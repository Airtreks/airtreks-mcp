import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// usage.js and api-keys.js write to DATA_DIR at import: point it at a temp dir first.
const dir = (process.env.DATA_DIR ||= mkdtempSync(join(tmpdir(), "airtreks-mcp-usage-")));
const usage = await import("./usage.js");
const { runAsCaller } = await import("./caller.js");
const { createInternalKey, lookupKey, listKeys, INTERNAL_DAILY_LIMIT } = await import("./api-keys.js");

// Silence the per-call log line while testing.
const realLog = console.log;
console.log = () => {};
test.after(() => { console.log = realLog; });

// Today, not a fixed day: usage and journeys older than a couple of weeks are dropped, so a fixed date goes stale.
const D1 = new Date();
const DAY1 = D1.toISOString().slice(0, 10);
const D2 = new Date("2026-12-02T10:00:00Z");

function call(ctx: Parameters<typeof runAsCaller>[2], tool: string, result: unknown, at: Date = D1, threw = false) {
  runAsCaller("k", () => usage.recordToolCall(tool, result, threw, at), ctx);
}

test("callerGroup: an internal key wins over any network", () => {
  assert.equal(usage.callerGroup({ tier: "internal" }, "anthropic"), "internal");
});

test("callerGroup: a known AI platform beats a plain key, and anonymous is the fallback", () => {
  assert.equal(usage.callerGroup({ tier: "free" }, "anthropic"), "anthropic");
  assert.equal(usage.callerGroup(null, "openai"), "openai");
  assert.equal(usage.callerGroup({ tier: "free" }, null), "key");
  assert.equal(usage.callerGroup(null, null), "anonymous");
  assert.equal(usage.callerGroup(undefined, undefined), "anonymous");
});

test("sanitizeClient keeps a safe lowercase name and never returns an empty key", () => {
  assert.equal(usage.sanitizeClient("Claude-AI"), "claude-ai");
  assert.equal(usage.sanitizeClient("a|b\nc"), "abc");
  assert.equal(usage.sanitizeClient("x".repeat(100)).length, 40);
  assert.equal(usage.sanitizeClient("!!!"), "unknown");
  assert.equal(usage.sanitizeClient(undefined), "unknown");
  assert.equal(usage.sanitizeClient(42), "unknown");
});

test("clientFromUserAgent takes the product token", () => {
  assert.equal(usage.clientFromUserAgent("curl/8.4.0"), "curl");
  assert.equal(usage.clientFromUserAgent("Mozilla/5.0 (X11)"), "mozilla");
  assert.equal(usage.clientFromUserAgent(undefined), "unknown");
});

test("classifyOutcome names what a call came back with", () => {
  const c = usage.classifyOutcome;
  assert.equal(c("trip_idea_create", { status: "needs_input", created: false }), "needs_input");
  assert.equal(c("trip_idea_create", { success: true, duplicate: true, tripIdeaId: 5 }), "duplicate");
  assert.equal(c("trip_idea_create", { success: true, tripIdeaId: 5 }), "created");
  assert.equal(c("trip_idea_create", { success: false, error: "Couldn't submit" }), "error");
  assert.equal(c("trip_idea_create", { error: "service isn't available" }), "error");
  assert.equal(c("fare_quote", { options: [{}] }), "ok");
  assert.equal(c("fare_quote", { message: "We couldn't price this itinerary as a single fare." }), "no_result");
  assert.equal(c("fare_quote", { error: "We couldn't price this itinerary." }), "error");
  assert.equal(c("fare_quote", { message: "Live fare pricing isn't available right now." }), "unavailable");
  assert.equal(c("fare_quote", { message: "Live fare pricing has reached its limit for today.", tryInstead: "route_estimate" }), "budget_exhausted");
  assert.equal(c("itinerary_quote_status", { status: "pending" }), "pending");
  assert.equal(c("itinerary_quote_status", { status: "ready", options: [] }), "ok");
  assert.equal(c("itinerary_quote_status", { status: "failed", message: "no" }), "no_result");
  assert.equal(c("route_estimate", { low: 1, high: 2 }), "ok");
  assert.equal(c("route_estimate", undefined), "ok");
  assert.equal(c("route_estimate", undefined, true), "error");
});

test("hashId is stable within a day, differs across days, and keeps only today's salt on disk", () => {
  const a1 = usage.hashId("203.0.113.9", D1);
  const a2 = usage.hashId("203.0.113.9", D1);
  const other = usage.hashId("203.0.113.10", D1);
  assert.equal(a1, a2);
  assert.notEqual(a1, other);
  assert.match(a1, /^[0-9a-f]{16}$/);

  const next = usage.hashId("203.0.113.9", D2);
  assert.notEqual(next, a1);
  const onDisk = JSON.parse(readFileSync(join(dir, "usage-salt.json"), "utf8"));
  assert.equal(onDisk.day, "2026-12-02");
  // The raw value is never written anywhere in the salt file
  assert.ok(!JSON.stringify(onDisk).includes("203.0.113.9"));
});

test("recordToolCall counts by group, client, tool and outcome, and counts distinct callers once", () => {
  usage.reloadUsage();
  const ctx = { group: "internal" as const, client: "claude-code", ipHash: "ip1", sessionHash: "s1" };
  call(ctx, "route_estimate", { low: 1 });
  call(ctx, "route_estimate", { low: 2 });
  call({ ...ctx, ipHash: "ip2", sessionHash: "s2" }, "route_estimate", { low: 3 });
  call({ group: "anthropic", client: "claude-ai", ipHash: "ip3", sessionHash: "s3" }, "fare_quote", { options: [{}] });

  const day = usage.getUsage().find((d) => d.date === DAY1)!;
  const find = (g: string, c: string, t: string, o: string) => day.calls.find((x) => x.group === g && x.client === c && x.tool === t && x.outcome === o);
  assert.equal(find("internal", "claude-code", "route_estimate", "ok")?.count, 3);
  assert.equal(find("anthropic", "claude-ai", "fare_quote", "ok")?.count, 1);
  assert.deepEqual({ internal: day.callers.internal, anthropic: day.callers.anthropic }, { internal: 2, anthropic: 1 });
});

test("a call with no request context is counted as local, and writes no caller hash", () => {
  usage.reloadUsage();
  usage.recordToolCall("hub_check", { ok: true }, false, D1);
  const day = usage.getUsage().find((d) => d.date === DAY1)!;
  assert.equal(day.calls.find((x) => x.group === "local" && x.tool === "hub_check")?.count, 1);
  assert.equal(day.callers.local, undefined);
});

test("the funnel counts a conversation once per step, and only a created trip counts as a lead", () => {
  usage.reloadUsage();
  const ctx = { group: "openai" as const, client: "openai-mcp", ipHash: "ipx", sessionHash: "sx" };
  call(ctx, "route_estimate", {});
  call(ctx, "route_estimate", {});
  call(ctx, "fare_quote", { options: [{}] });
  call(ctx, "trip_idea_create", { status: "needs_input" });
  call(ctx, "trip_idea_create", { success: true, tripIdeaId: 9 });
  // a second conversation that only asks for an estimate
  call({ ...ctx, sessionHash: "sy" }, "route_estimate", {});

  const day = usage.getUsage().find((d) => d.date === DAY1)!;
  assert.equal(day.funnel["openai|estimate"], 2);
  assert.equal(day.funnel["openai|quote"], 1);
  assert.equal(day.funnel["openai|submit_tried"], 1);
  assert.equal(day.funnel["openai|lead_created"], 1);

  const j = usage.getJourneys(DAY1).find((x) => x.steps.length === 5)!;
  assert.deepEqual(j.steps, [
    "route_estimate:ok", "route_estimate:ok", "fare_quote:ok", "trip_idea_create:needs_input", "trip_idea_create:created",
  ]);
});

test("a journey stores tool names and outcomes only, nothing the caller sent", () => {
  usage.reloadUsage();
  const ctx = { group: "anonymous" as const, client: "x", ipHash: "i", sessionHash: "sj" };
  call(ctx, "trip_idea_create", { success: true, tripIdeaId: 1, email: "a@b.com", name: "Pat Doe" });
  usage.saveUsage();
  const saved = readFileSync(join(dir, "usage-sessions.json"), "utf8") + readFileSync(join(dir, "usage.json"), "utf8");
  assert.ok(!saved.includes("a@b.com"));
  assert.ok(!saved.includes("Pat Doe"));
});

test("journeys are capped per day and steps per conversation", () => {
  usage.reloadUsage();
  const ctx = { group: "anonymous" as const, client: "x", ipHash: "i" };
  for (let i = 0; i < usage.MAX_SESSIONS_PER_DAY + 5; i++) call({ ...ctx, sessionHash: `cap${i}` }, "hub_check", {}, D2);
  assert.equal(usage.getJourneys("2026-12-02").length, usage.MAX_SESSIONS_PER_DAY);

  for (let i = 0; i < 60; i++) call({ ...ctx, sessionHash: "cap0" }, "hub_check", {}, D2);
  const first = usage.getJourneys("2026-12-02").find((j) => j.steps.length > 1)!;
  assert.ok(first.steps.length <= 40);
});

test("past the key cap a new client is counted under 'other' instead of growing without limit", () => {
  usage.reloadUsage();
  const at = new Date("2026-12-03T10:00:00Z");
  for (let i = 0; i < usage.MAX_CALL_KEYS + 20; i++) {
    call({ group: "anonymous", client: `c${i}` }, "hub_check", {}, at);
  }
  const day = usage.getUsage().find((d) => d.date === "2026-12-03")!;
  assert.ok(day.calls.length <= usage.MAX_CALL_KEYS + 1);
  assert.ok(day.calls.some((c) => c.client === "other"));
});

test("when the day ends the caller hashes are dropped and only the count stays", () => {
  usage.reloadUsage();
  const d1 = new Date("2026-12-10T09:00:00Z");
  const d2 = new Date("2026-12-11T09:00:00Z");
  call({ group: "key", client: "x", ipHash: "h1" }, "hub_check", {}, d1);
  call({ group: "key", client: "x", ipHash: "h2" }, "hub_check", {}, d1);
  call({ group: "key", client: "x", ipHash: "h3" }, "hub_check", {}, d2); // next day closes the first
  usage.saveUsage();
  const saved = JSON.parse(readFileSync(join(dir, "usage.json"), "utf8"));
  const old = saved.days.find((d: any) => d.date === "2026-12-10");
  assert.deepEqual(old.callers, {});
  assert.equal(old.callerCounts.key, 2);
  assert.ok(!JSON.stringify(old).includes("h1"));
});

test("saved usage survives a reload", () => {
  usage.reloadUsage();
  const at = new Date("2026-12-12T09:00:00Z");
  call({ group: "internal", client: "bench", ipHash: "z" }, "route_estimate", {}, at);
  usage.saveUsage();
  usage.reloadUsage();
  const day = usage.getUsage().find((d) => d.date === "2026-12-12")!;
  assert.equal(day.calls.find((c) => c.client === "bench")?.count, 1);
});

test("createInternalKey makes a separate internal-tier key each time, with the internal limit", () => {
  const a = createInternalKey("Sean Claude Code");
  const b = createInternalKey("Sean Claude Code");
  assert.notEqual(a.key, b.key);
  assert.equal(a.tier, "internal");
  assert.equal(a.dailyLimit, INTERNAL_DAILY_LIMIT);
  assert.equal(lookupKey(a.key)?.tier, "internal");
  assert.match(a.email, /^internal\+sean-claude-code@/);
  assert.ok(listKeys().filter((k) => k.tier === "internal").length >= 2);
});
