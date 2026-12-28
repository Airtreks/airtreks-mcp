import { test } from "node:test";
import assert from "node:assert/strict";
import { checkAdmin, weakSecretWarning, ADMIN_FAILURES_PER_DAY, MIN_SECRET_LENGTH } from "./admin-auth.js";

const SECRET = "a".repeat(48);
let n = 0;
const ip = () => `198.51.100.${++n}`;

test("the right secret in the header is accepted", () => {
  assert.equal(checkAdmin(SECRET, SECRET, ip()), "ok");
});

test("a wrong, empty, missing or non-string secret is denied", () => {
  const a = ip();
  assert.equal(checkAdmin("nope", SECRET, a), "denied");
  assert.equal(checkAdmin("", SECRET, a), "denied");
  assert.equal(checkAdmin(undefined, SECRET, a), "denied");
  assert.equal(checkAdmin([SECRET], SECRET, a), "denied", "an array is not a string");
  assert.equal(checkAdmin({ toString: () => SECRET }, SECRET, a), "denied");
});

test("with no secret configured the routes are closed", () => {
  assert.equal(checkAdmin("anything", "", ip()), "unset");
  assert.equal(checkAdmin("", "", ip()), "unset");
});

test("after too many wrong guesses an address is locked, even if it then sends the right secret", () => {
  const a = ip();
  for (let i = 0; i < ADMIN_FAILURES_PER_DAY; i++) assert.equal(checkAdmin("wrong" + i, SECRET, a), "denied");
  assert.equal(checkAdmin("wrong", SECRET, a), "locked");
  assert.equal(checkAdmin(SECRET, SECRET, a), "locked");
  // another address is unaffected
  assert.equal(checkAdmin(SECRET, SECRET, ip()), "ok");
});

test("correct secrets never count against the failure limit", () => {
  const a = ip();
  for (let i = 0; i < ADMIN_FAILURES_PER_DAY * 3; i++) assert.equal(checkAdmin(SECRET, SECRET, a), "ok");
});

test("a short secret is reported, a long one is not, and nothing is reported when unset", () => {
  assert.match(weakSecretWarning("STATS_SECRET", "short-secret")!, /STATS_SECRET is only 12 characters/);
  assert.equal(weakSecretWarning("STATS_SECRET", "x".repeat(MIN_SECRET_LENGTH)), null);
  assert.equal(weakSecretWarning("STATS_SECRET", undefined), null);
  assert.ok(!weakSecretWarning("STATS_SECRET", "short-secret")!.includes("short-secret"), "the warning never repeats the value");
});
