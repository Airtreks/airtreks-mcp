import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// api-keys.js writes to /data (Railway volume) at import time — point it at a
// temp dir before the module graph loads.
process.env.DATA_DIR ||= mkdtempSync(join(tmpdir(), "airtreks-mcp-test-"));
const { trialEnded, effectiveDailyLimit, TRIAL_DAYS, registerSelfServeKey, isPlausibleEmail, SELF_SERVE_DAILY_LIMIT, createInternalKey, registerKey, lookupKey, revokeKey, revokeKeysByEmail, listKeys, apiKeyFromRequest } = await import("./api-keys.js");

test("revokeKey disables an existing key", () => {
  const key = registerKey("revoke-one@example.com", "Revoke One");
  assert.ok(lookupKey(key.key));
  assert.equal(revokeKey(key.key), true);
  assert.equal(lookupKey(key.key), null);
  // record is kept, just disabled
  const record = listKeys().find((k) => k.key === key.key);
  assert.equal(record?.enabled, false);
});

test("revokeKey returns false for an unknown key", () => {
  assert.equal(revokeKey("at_does_not_exist"), false);
});

test("revokeKeysByEmail revokes the enabled key and reports the count", () => {
  const key = registerKey("revoke-email@example.com", "Revoke Email");
  assert.equal(revokeKeysByEmail("revoke-email@example.com"), 1);
  assert.equal(lookupKey(key.key), null);
});

test("revokeKeysByEmail returns 0 when no enabled key matches", () => {
  assert.equal(revokeKeysByEmail("nobody@example.com"), 0);
  // already-revoked keys don't count again
  registerKey("revoke-twice@example.com", "Twice");
  assert.equal(revokeKeysByEmail("revoke-twice@example.com"), 1);
  assert.equal(revokeKeysByEmail("revoke-twice@example.com"), 0);
});

test("apiKeyFromRequest prefers the header, falls back to ?key=", () => {
  const u = (q = "") => new URL(`https://mcp.airtreks.com/mcp${q}`);
  assert.equal(apiKeyFromRequest({ "x-api-key": "at_header" }, u("?key=at_url")), "at_header");
  assert.equal(apiKeyFromRequest({}, u("?key=at_url")), "at_url");
  assert.equal(apiKeyFromRequest({ "x-api-key": "  " }, u("?key=at_url")), "at_url");
  assert.equal(apiKeyFromRequest({}, u()), "");
});

test("self-serve registration gives a capped key and never reveals an existing one (AIR-1535)", () => {
  const first = registerSelfServeKey("  Gate@Example.com ", "Gate");
  assert.ok(first);
  assert.equal(first!.dailyLimit, SELF_SERVE_DAILY_LIMIT);
  assert.ok(first!.dailyLimit < 100000);
  assert.equal(first!.tier, "free");
  assert.equal(first!.email, "gate@example.com");
  assert.equal(registerSelfServeKey("gate@example.com", "Again"), null);
  assert.equal(registerSelfServeKey("GATE@example.com", ""), null);
});

test("a revoked self-serve email can register again", () => {
  const k = registerSelfServeKey("again@example.com", "")!;
  revokeKey(k.key);
  assert.ok(registerSelfServeKey("again@example.com", ""));
});

test("email check accepts normal addresses and rejects junk", () => {
  assert.equal(isPlausibleEmail("a@b.co"), true);
  assert.equal(isPlausibleEmail("first.last+tag@sub.example.com"), true);
  for (const bad of ["", "nope", "a@b", "a b@c.com", "a@b.c", "<x@y.com>", "a@b.com,c@d.com", "x".repeat(250) + "@a.com"]) {
    assert.equal(isPlausibleEmail(bad), false, bad);
  }
});

test("spend caps: anonymous < self-serve, internal keys effectively open (AIR-1535)", async () => {
  const { callerSpendLimit } = await import("./caller.js");
  const free = registerSelfServeKey("cap-free@example.com", "")!;
  const internal = createInternalKey("cap-test");
  const anon = callerSpendLimit("ip:1.2.3.4");
  assert.equal(anon, 50);
  assert.equal(callerSpendLimit(free.key), 100, "a free key may spend 100 live searches a day");
  assert.ok(callerSpendLimit(internal.key) >= 100000);
  assert.ok(callerSpendLimit(free.key) > anon);
  assert.equal(callerSpendLimit("platform:anthropic"), 1000);
});

test("a self-serve key is free for 3 days, then falls back to the no-key limit (AIR-1535)", async () => {
  const k = registerSelfServeKey("trial@example.com", "")!;
  const day = 86400000;
  assert.equal(TRIAL_DAYS, 3);
  const ends = Date.parse(k.trialEndsAt!);
  assert.ok(Math.abs(ends - (Date.now() + TRIAL_DAYS * day)) < 60000);
  assert.equal(trialEnded(k, ends - 1), false);
  assert.equal(effectiveDailyLimit(k, ends - 1), 300);
  assert.equal(trialEnded(k, ends), true);
  assert.equal(effectiveDailyLimit(k, ends + day), 100);
  const { callerSpendLimit } = await import("./caller.js");
  assert.equal(callerSpendLimit(k.key), 100);
  // Move the trial end into the past on disk, as if the free day had gone by.
  const file = join(process.env.DATA_DIR!, "api-keys.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  saved.keys.find((x: any) => x.key === k.key).trialEndsAt = new Date(Date.now() - 1000).toISOString();
  writeFileSync(file, JSON.stringify(saved));
  assert.equal(callerSpendLimit(k.key), 50);
});

test("keys without a trial date never expire: partner and internal keys are unaffected", () => {
  const partner = registerKey("no-trial@example.com", "");
  assert.equal(partner.trialEndsAt, undefined);
  assert.equal(effectiveDailyLimit(partner, Date.now() + 365 * 86400000), partner.dailyLimit);
});

// ---------------------------------------------------------------------------
// Verified email keys (AIR-1541)
// ---------------------------------------------------------------------------

test("a verified address gets a free-day key, and confirming again shows the same key", async () => {
  const { issueVerifiedKey } = await import("./api-keys.js");
  const first = issueVerifiedKey("Verified1@Example.com", "Vee")!;
  assert.equal(first.existing, false);
  assert.equal(first.key.email, "verified1@example.com");
  assert.equal(first.key.tier, "free");
  assert.equal(first.key.dailyLimit, SELF_SERVE_DAILY_LIMIT);
  assert.ok(first.key.trialEndsAt);
  const again = issueVerifiedKey("verified1@example.com", "Vee")!;
  assert.equal(again.existing, true);
  assert.equal(again.key.key, first.key.key, "no second key, no second free day");
});

test("re-registering after a revoke does not restart the free day", async () => {
  const { issueVerifiedKey } = await import("./api-keys.js");
  const first = issueVerifiedKey("verified2@example.com", "")!;
  revokeKey(first.key.key);
  const second = issueVerifiedKey("verified2@example.com", "")!;
  assert.equal(second.existing, false);
  assert.notEqual(second.key.key, first.key.key);
  assert.equal(second.key.trialEndsAt, first.key.trialEndsAt, "the original free day end is kept");
});

test("an address that holds a key issued by hand is not given a second one", async () => {
  const { issueVerifiedKey } = await import("./api-keys.js");
  registerKey("hand-issued@example.com", "Partner");
  assert.equal(issueVerifiedKey("hand-issued@example.com", ""), null);
});

test("a verified key keeps what the person said they are trying to accomplish", async () => {
  const { issueVerifiedKey } = await import("./api-keys.js");
  const first = issueVerifiedKey("notes1@example.com", "Nora", "pricing RTW trips for clients")!;
  assert.equal(first.key.notes, "pricing RTW trips for clients");
  assert.equal(first.key.name, "Nora");
  const noNotes = issueVerifiedKey("notes2@example.com", "Nick")!;
  assert.equal("notes" in noNotes.key, false);
  // confirming again shows the same key and does not overwrite its notes
  const again = issueVerifiedKey("notes1@example.com", "Nora", "something else")!;
  assert.equal(again.existing, true);
  assert.equal(again.key.notes, "pricing RTW trips for clients");
});

test("a Bearer key is read like X-API-Key, and a Bearer token that is not ours is ignored (AIR-1541)", () => {
  const u = (q = "") => new URL(`https://mcp.airtreks.com/mcp${q}`);
  const key = "at_" + "a".repeat(48);
  assert.equal(apiKeyFromRequest({ authorization: `Bearer ${key}` }, u()), key);
  assert.equal(apiKeyFromRequest({ authorization: `bearer   ${key}  ` }, u()), key, "scheme is case-insensitive");
  assert.equal(apiKeyFromRequest({ "x-api-key": "at_header", authorization: `Bearer ${key}` }, u()), "at_header", "X-API-Key wins");
  assert.equal(apiKeyFromRequest({ authorization: `Bearer ${key}` }, u("?key=at_url")), key, "Bearer wins over ?key=");
  assert.equal(apiKeyFromRequest({ authorization: "Bearer eyJhbGciOi.some.oauth-token" }, u()), "", "someone else's token is not a key");
  assert.equal(apiKeyFromRequest({ authorization: "Bearer eyJhbGciOi.some.oauth-token" }, u("?key=at_url")), "at_url");
  assert.equal(apiKeyFromRequest({ authorization: `Basic ${key}` }, u()), "");
  assert.equal(apiKeyFromRequest({ authorization: `Bearer ${key} extra` }, u()), "");
  assert.equal(apiKeyFromRequest({ authorization: ["Bearer " + key] }, u()), "", "a repeated header is not a string");
});
