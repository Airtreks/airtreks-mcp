import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allowTripSubmission,
  TRIP_LIMIT_PER_CONVERSATION_OR_IP,
  TRIP_LIMIT_PER_EMAIL,
  TRIP_LIMIT_PER_KEY,
} from "./trip-limits.js";
import { classifyOutcome } from "./usage.js";

let n = 0;
const email = () => `limit${++n}@example.com`;

test("one conversation may create a few trips a day, then is refused", () => {
  const who = `sess:limit-${++n}`;
  for (let i = 0; i < TRIP_LIMIT_PER_CONVERSATION_OR_IP; i++) {
    assert.equal(allowTripSubmission(who, email()), true, `trip ${i + 1}`);
  }
  assert.equal(allowTripSubmission(who, email()), false);
});

test("one email address may be named only a few times a day, whoever sends it", () => {
  const e = email();
  for (let i = 0; i < TRIP_LIMIT_PER_EMAIL; i++) assert.equal(allowTripSubmission(`ip:198.51.100.${i + 1}`, e), true);
  assert.equal(allowTripSubmission("ip:198.51.100.200", e), false);
  assert.equal(allowTripSubmission("ip:198.51.100.200", e.toUpperCase()), false, "case does not matter");
});

test("a refused call takes nothing from either allowance", () => {
  // A key has room for more trips than one email, so the email is the limit that runs out first.
  const who = "at_" + String(++n).padStart(48, "c");
  const e = email();
  for (let i = 0; i < TRIP_LIMIT_PER_EMAIL; i++) assert.equal(allowTripSubmission(who, e), true);
  // The email is used up: these are refused and must not eat the key's allowance.
  for (let i = 0; i < 30; i++) assert.equal(allowTripSubmission(who, e), false);
  const left = TRIP_LIMIT_PER_KEY - TRIP_LIMIT_PER_EMAIL;
  for (let i = 0; i < left; i++) assert.equal(allowTripSubmission(who, email()), true, `still has ${left - i} left`);
  assert.equal(allowTripSubmission(who, email()), false);
});

test("a key gets a bigger allowance than a conversation", () => {
  const key = "at_" + "b".repeat(48);
  for (let i = 0; i < TRIP_LIMIT_PER_KEY; i++) assert.equal(allowTripSubmission(key, email()), true);
  assert.equal(allowTripSubmission(key, email()), false);
});

test("a shared AI-platform pool is not capped like one person", () => {
  for (let i = 0; i < 50; i++) assert.equal(allowTripSubmission("platform:anthropic-test", email()), true);
});

test("local use with no caller is limited only by email", () => {
  const e = email();
  for (let i = 0; i < TRIP_LIMIT_PER_EMAIL; i++) assert.equal(allowTripSubmission(undefined, e), true);
  assert.equal(allowTripSubmission(undefined, e), false);
});

test("a limited answer is counted as limited in usage stats", () => {
  assert.equal(classifyOutcome("trip_idea_create", { success: false, created: false, limited: true }), "limited");
});
