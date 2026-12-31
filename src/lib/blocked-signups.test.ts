import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "blocked-"));
process.env.KEY_CONFIRM_SECRET = "s".repeat(40);

const { isBlockedSignup } = await import("./blocked-signups.js");
const { setMailer } = await import("./mailer.js");
const { sendKeyLink } = await import("./key-offer.js");
const { issueVerifiedKey, listKeys } = await import("./api-keys.js");

test("blocks a listed domain and its subdomains, and nothing else", () => {
  process.env.BLOCKED_SIGNUP_DOMAINS = " bad.example, Worse.example.br ";
  for (const e of ["a@bad.example", " A@BAD.EXAMPLE ", "a@mail.bad.example", "a@worse.example.br", "a@bad.example."]) {
    assert.equal(isBlockedSignup(e), true, e);
  }
  for (const e of ["a@notbad.example", "a@bad.example.org", "a@example.br", "bad.example@gmail.com"]) {
    assert.equal(isBlockedSignup(e), false, e);
  }
});

test("with no list, nothing is blocked", () => {
  delete process.env.BLOCKED_SIGNUP_DOMAINS;
  assert.equal(isBlockedSignup("a@bad.example"), false);
});

test("a blocked address looks accepted, but no email is sent and no key is issued", async () => {
  process.env.BLOCKED_SIGNUP_DOMAINS = "bad.example";
  const sent: string[] = [];
  setMailer({ isConfigured: () => true, sendConfirmation: async (a: string) => { sent.push(a); } } as any);
  assert.deepEqual(await sendKeyLink("x@bad.example", "X"), { ok: true, address: "x@bad.example" });
  assert.deepEqual(sent, []);
  assert.equal(issueVerifiedKey("x@bad.example", "X"), null);
  assert.equal(listKeys().length, 0);
  assert.equal((await sendKeyLink("y@good.example", "Y")).ok, true);
  assert.deepEqual(sent, ["y@good.example"]);
});
