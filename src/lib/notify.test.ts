import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "notify-"));
delete process.env.SLACK_MCP_WEBHOOK_URL;

const { notify, setNotifier, webhookUrl, oneLine, _resetNotifyForTests, MAX_NOTIFICATIONS_PER_DAY } = await import("./notify.js");
const { buildDigest, maybeSendDigest, dayBefore, DIGEST_HOUR_PT } = await import("./digest.js");

const sent: string[] = [];
const capture = (configured = true, fail = false) => ({
  isConfigured: () => configured,
  send: async (t: string) => {
    if (fail) throw new Error("down");
    sent.push(t);
  },
});
const settle = () => new Promise((r) => setTimeout(r, 5));

test("only a Slack incoming-webhook address is accepted", () => {
  process.env.SLACK_MCP_WEBHOOK_URL = "https://hooks.slack.com/services/T000/B000/abc_DEF-123";
  assert.equal(webhookUrl(), process.env.SLACK_MCP_WEBHOOK_URL);
  for (const bad of ["", "http://hooks.slack.com/services/T/B/x", "https://evil.example/services/T/B/x", "https://hooks.slack.com.evil.example/services/T/B/x", "https://hooks.slack.com/other/T/B/x"]) {
    process.env.SLACK_MCP_WEBHOOK_URL = bad;
    assert.equal(webhookUrl(), "", bad);
  }
  delete process.env.SLACK_MCP_WEBHOOK_URL;
});

test("with nothing configured, a notification sends nothing and does not throw", async () => {
  _resetNotifyForTests();
  assert.doesNotThrow(() => notify("hello"));
  setNotifier(capture(false));
  sent.length = 0;
  notify("hello");
  await settle();
  assert.deepEqual(sent, []);
});

test("a notification is posted, and a failing post never breaks the caller", async () => {
  _resetNotifyForTests();
  sent.length = 0;
  setNotifier(capture());
  notify("New MCP sign-up: Ann");
  await settle();
  assert.deepEqual(sent, ["New MCP sign-up: Ann"]);
  setNotifier(capture(true, true));
  assert.doesNotThrow(() => notify("will fail"));
  await settle();
});

test("a flood is capped for the day: one note says so, then nothing more", async () => {
  _resetNotifyForTests();
  sent.length = 0;
  setNotifier(capture());
  const now = new Date("2027-01-05T12:00:00Z");
  for (let i = 0; i < MAX_NOTIFICATIONS_PER_DAY + 20; i++) notify("event " + i, now);
  await settle();
  assert.equal(sent.length, MAX_NOTIFICATIONS_PER_DAY + 1);
  assert.match(sent.at(-1)!, /rest wait for the morning summary/);
  // The next day starts fresh.
  notify("next day", new Date("2027-01-06T12:00:00Z"));
  await settle();
  assert.equal(sent.at(-1), "next day");
});

test("a person's text is one short line with no channel pings", () => {
  const out = oneLine("line one\nline two\t@channel hello <b>x</b> & @here");
  assert.equal(out, "line one line two  hello bx/b");
  assert.ok(!/[\n\t<>&]/.test(out) && !/@(channel|here)/i.test(out));
  assert.equal(oneLine("x".repeat(500), 50).length, 50);
  assert.equal(oneLine(undefined), "");
  assert.ok(!oneLine("a b").includes(" "));
});

test("the morning summary has the day, the counts, and no names or emails", () => {
  const text = buildDigest("2027-01-04");
  assert.match(text, /MCP yesterday \(2027-01-04\)/);
  assert.match(text, /Callers: 0\. Estimates: 0\./);
  assert.match(text, /Sign-ups confirmed: 0\. Trips sent: 0\./);
  assert.match(text, /Sold: nothing\./);
  assert.ok(!/@/.test(text), "no email address");
  assert.equal(dayBefore(new Date("2027-01-05T16:00:00Z")), "2027-01-04");
});

test("the summary goes out once a day, and not before 8 in the morning Pacific", async () => {
  _resetNotifyForTests();
  sent.length = 0;
  setNotifier(capture());
  assert.equal(DIGEST_HOUR_PT, 8);
  // 06:00 Pacific on Jan 5 is 14:00 UTC.
  assert.equal(maybeSendDigest(new Date("2027-01-05T14:00:00Z")), false, "too early");
  // 08:30 Pacific is 16:30 UTC.
  assert.equal(maybeSendDigest(new Date("2027-01-05T16:30:00Z")), true);
  assert.equal(maybeSendDigest(new Date("2027-01-05T20:00:00Z")), false, "already sent today");
  assert.equal(maybeSendDigest(new Date("2027-01-06T16:30:00Z")), true, "and again the next day");
  await settle();
  assert.equal(sent.length, 2);
  assert.match(sent[0], /MCP yesterday \(2027-01-04\)/);
});
