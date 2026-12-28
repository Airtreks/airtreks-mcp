import { test } from "node:test";
import assert from "node:assert/strict";
import { registerLimitFor, REGISTER_LIMIT_PER_IP, REGISTER_LIMIT_PER_PLATFORM_IP } from "./register-limit.js";
import { checkRateLimit } from "./rate-limit.js";

test("an ordinary address may register one key a day", () => {
  assert.equal(REGISTER_LIMIT_PER_IP, 1);
  assert.equal(registerLimitFor("203.0.113.50"), 1);
  assert.equal(registerLimitFor("unknown"), 1);
});

test("a known AI platform's shared range gets a larger allowance", () => {
  assert.equal(registerLimitFor("160.79.104.25"), REGISTER_LIMIT_PER_PLATFORM_IP);
  assert.ok(REGISTER_LIMIT_PER_PLATFORM_IP > REGISTER_LIMIT_PER_IP);
});

test("the second registration from one address is refused, a different address is not", () => {
  const a = "198.51.100.77";
  assert.equal(checkRateLimit(`register:${a}`, registerLimitFor(a)).allowed, true);
  assert.equal(checkRateLimit(`register:${a}`, registerLimitFor(a)).allowed, false);
  assert.equal(checkRateLimit("register:198.51.100.78", registerLimitFor("198.51.100.78")).allowed, true);
});
