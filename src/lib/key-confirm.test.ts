import { test } from "node:test";
import assert from "node:assert/strict";
import { signConfirmToken, verifyConfirmToken, consumeConfirmToken, confirmSecret, CONFIRM_TTL_MS, _resetConfirmForTests } from "./key-confirm.js";

const SECRET = "k".repeat(48);

test("a freshly signed token verifies and carries the address and name", () => {
  const t = signConfirmToken("a@example.com", "Ann", SECRET);
  assert.deepEqual(verifyConfirmToken(t, SECRET), { email: "a@example.com", name: "Ann" });
});

test("a token expires after 15 minutes", () => {
  const t0 = Date.now();
  const t = signConfirmToken("a@example.com", "", SECRET, t0);
  assert.ok(verifyConfirmToken(t, SECRET, t0 + CONFIRM_TTL_MS - 1000));
  assert.equal(verifyConfirmToken(t, SECRET, t0 + CONFIRM_TTL_MS + 1000), null);
});

test("a changed address, a changed expiry, the wrong secret or junk is refused", () => {
  const t = signConfirmToken("a@example.com", "Ann", SECRET);
  const [body, sig] = t.split(".");
  const evil = Buffer.from(JSON.stringify({ e: "victim@example.com", n: "Ann", x: Date.now() + 1e9 })).toString("base64url");
  assert.equal(verifyConfirmToken(`${evil}.${sig}`, SECRET), null, "body swapped, signature kept");
  assert.equal(verifyConfirmToken(t, "z".repeat(48)), null, "another secret");
  assert.equal(verifyConfirmToken(`${body}.${sig}.x`, SECRET), null);
  assert.equal(verifyConfirmToken(`${body}.`, SECRET), null);
  for (const junk of ["", "abc", ".", "a.b", undefined, null, 42, {}, [t]]) assert.equal(verifyConfirmToken(junk as any, SECRET), null);
  assert.equal(verifyConfirmToken("x".repeat(5000), SECRET), null);
  assert.equal(verifyConfirmToken(t, ""), null, "no secret verifies nothing");
});

test("a token can be used once", () => {
  _resetConfirmForTests();
  const t = signConfirmToken("once@example.com", "", SECRET);
  assert.ok(verifyConfirmToken(t, SECRET), "looking at it does not use it up");
  assert.ok(verifyConfirmToken(t, SECRET));
  assert.ok(consumeConfirmToken(t, SECRET));
  assert.equal(consumeConfirmToken(t, SECRET), null, "second use refused");
});

test("the secret must be at least 32 characters", () => {
  const prev = process.env.KEY_CONFIRM_SECRET;
  try {
    process.env.KEY_CONFIRM_SECRET = "short";
    assert.equal(confirmSecret(), "");
    process.env.KEY_CONFIRM_SECRET = "x".repeat(32);
    assert.equal(confirmSecret().length, 32);
    delete process.env.KEY_CONFIRM_SECRET;
    assert.equal(confirmSecret(), "");
  } finally {
    if (prev === undefined) delete process.env.KEY_CONFIRM_SECRET; else process.env.KEY_CONFIRM_SECRET = prev;
  }
});
