import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// api-keys.js writes to /data (Railway volume) at import time — point it at a
// temp dir before the module graph loads.
process.env.DATA_DIR ||= mkdtempSync(join(tmpdir(), "airtreks-mcp-test-"));
const { registerSelfServeKey, isPlausibleEmail, SELF_SERVE_DAILY_LIMIT, createInternalKey, registerKey, lookupKey, revokeKey, revokeKeysByEmail, listKeys, apiKeyFromRequest } = await import("./api-keys.js");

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
  assert.equal(callerSpendLimit(free.key), 300);
  assert.ok(callerSpendLimit(internal.key) >= 100000);
  assert.ok(callerSpendLimit(free.key) > anon);
  assert.equal(callerSpendLimit("platform:anthropic"), 1000);
});
