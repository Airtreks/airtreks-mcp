import { test } from "node:test";
import assert from "node:assert/strict";
import { signConfirmToken, verifyConfirmToken, consumeConfirmToken, confirmSecret, CONFIRM_TTL_MS, _resetConfirmForTests, rememberNotes, takeNotes, cleanText } from "./key-confirm.js";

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

test("notes wait for the link and are handed over once, only while it is valid", () => {
  _resetConfirmForTests();
  const t0 = Date.now();
  rememberNotes("a@example.com", "pricing RTW trips for clients", t0);
  assert.equal(takeNotes("a@example.com", t0 + 1000), "pricing RTW trips for clients");
  assert.equal(takeNotes("a@example.com", t0 + 2000), "", "handed over once");
  rememberNotes("b@example.com", "late", t0);
  assert.equal(takeNotes("b@example.com", t0 + CONFIRM_TTL_MS + 1000), "", "gone after the link would have expired");
  rememberNotes("c@example.com", "first", t0);
  rememberNotes("c@example.com", "", t0);
  assert.equal(takeNotes("c@example.com", t0), "", "a newer empty answer replaces the old one");
});

test("cleanText trims, caps, removes control characters and neutralizes angle brackets", () => {
  assert.equal(cleanText("  Ann  ", 100), "Ann");
  assert.equal(cleanText("a".repeat(600), 500).length, 500);
  assert.equal(cleanText("line1\nline2\u0000\t", 100), "line1 line2");
  assert.ok(!/[<>]/.test(cleanText('<img src=x onerror="a()">', 100)));
  for (const v of [undefined, null, 42, {}, ["x"]]) assert.equal(cleanText(v as any, 10), "");
});
