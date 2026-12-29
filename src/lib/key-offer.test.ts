import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "key-offer-"));
process.env.KEY_CONFIRM_SECRET = "s".repeat(40);

const { setMailer } = await import("./mailer.js");
const { sendKeyLink, LINKS_PER_ADDRESS_PER_DAY } = await import("./key-offer.js");
const { takeTrip, takeNotes, verifyConfirmToken } = await import("./key-confirm.js");

const sent: { addr: string; link: string }[] = [];
const mailer = (configured = true, fail = false) => ({
  isConfigured: () => configured,
  sendConfirmation: async (addr: string, link: string) => {
    if (fail) throw new Error("down");
    sent.push({ addr, link });
  },
});

test("a key link is signed for the normalized address and carries the name", async () => {
  setMailer(mailer() as any);
  const r = await sendKeyLink("  Ann@Example.com ", "Ann", { notes: "pricing RTW trips" });
  assert.deepEqual(r, { ok: true, address: "ann@example.com" });
  const link = sent.at(-1)!.link;
  assert.match(link, /^https:\/\/mcp\.airtreks\.com\/register\/confirm\?token=/);
  const payload = verifyConfirmToken(new URL(link).searchParams.get("token"), process.env.KEY_CONFIRM_SECRET!);
  assert.deepEqual(payload, { email: "ann@example.com", name: "Ann" });
  assert.equal(takeNotes("ann@example.com"), "pricing RTW trips");
});

test("a link sent because of a trip remembers it, once, so confirming opens the free window", async () => {
  setMailer(mailer() as any);
  await sendKeyLink("trip@example.com", "Tess", { fromTrip: true });
  assert.equal(takeTrip("trip@example.com"), true);
  assert.equal(takeTrip("trip@example.com"), false, "used once");
  await sendKeyLink("plain@example.com", "Pat");
  assert.equal(takeTrip("plain@example.com"), false, "a plain registration is not a trip");
});

test("an address is sent only a few links a day", async () => {
  setMailer(mailer() as any);
  for (let i = 0; i < LINKS_PER_ADDRESS_PER_DAY; i++) assert.equal((await sendKeyLink("many@example.com", "M")).ok, true);
  assert.deepEqual(await sendKeyLink("many@example.com", "M"), { ok: false, reason: "too_many" });
});

test("with no mail sender, or a failing one, nothing is sent and the reason says why", async () => {
  setMailer(mailer(false) as any);
  assert.deepEqual(await sendKeyLink("a1@example.com", "A"), { ok: false, reason: "not_open" });
  setMailer(mailer(true, true) as any);
  assert.deepEqual(await sendKeyLink("a2@example.com", "A"), { ok: false, reason: "send_failed" });
  const saved = process.env.KEY_CONFIRM_SECRET;
  process.env.KEY_CONFIRM_SECRET = "short";
  setMailer(mailer() as any);
  assert.deepEqual(await sendKeyLink("a3@example.com", "A"), { ok: false, reason: "not_open" });
  process.env.KEY_CONFIRM_SECRET = saved;
});
