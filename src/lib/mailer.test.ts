import { test } from "node:test";
import assert from "node:assert/strict";
import { _sendgridMailer as mailer } from "./mailer.js";

const TO = "a@example.com";
const LINK = "https://mcp.airtreks.com/register/confirm?token=aaaa.bbbb";

function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  return fn().finally(() => { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
}

test("the mailer is unconfigured without the key or the sender", async () => {
  await withEnv({ SENDGRID_API_KEY: undefined, MAIL_FROM: "mcp@airtreks.com" }, async () => assert.equal(mailer.isConfigured(), false));
  await withEnv({ SENDGRID_API_KEY: "SG.x", MAIL_FROM: undefined }, async () => assert.equal(mailer.isConfigured(), false));
  await withEnv({ SENDGRID_API_KEY: "SG.x", MAIL_FROM: "mcp@airtreks.com" }, async () => assert.equal(mailer.isConfigured(), true));
});

test("a send posts the mail with the key, no link tracking, a timeout and no redirects", async () => {
  await withEnv({ SENDGRID_API_KEY: "SG.test", MAIL_FROM: "mcp@airtreks.com", MAIL_FROM_NAME: "AirTreks", MAIL_API_URL: "https://mail.example.test/send" }, async () => {
    let seen: any;
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: any, init: any) => { seen = { url: String(url), init }; return new Response(null, { status: 202 }); }) as any;
    try { await mailer.sendConfirmation(TO, LINK); } finally { globalThis.fetch = real; }
    assert.equal(seen.url, "https://mail.example.test/send");
    assert.equal(seen.init.headers.Authorization, "Bearer SG.test");
    assert.equal(seen.init.redirect, "error");
    assert.ok(seen.init.signal instanceof AbortSignal);
    const body = JSON.parse(seen.init.body);
    assert.deepEqual(body.personalizations, [{ to: [{ email: "a@example.com" }] }]);
    assert.equal(body.from.email, "mcp@airtreks.com");
    assert.equal(body.tracking_settings.click_tracking.enable, false);
    assert.equal(body.tracking_settings.open_tracking.enable, false);
    assert.equal(body.subject, "Confirm your email to get your AirTreks MCP key");
    assert.ok(body.content.every((c: any) => c.value.includes(LINK)), "the link is in the text and the html part");
  });
});

test("a provider error becomes an error that does not repeat the address or the key", async () => {
  await withEnv({ SENDGRID_API_KEY: "SG.secretkey", MAIL_FROM: "mcp@airtreks.com" }, async () => {
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response('{"errors":[{"message":"bad to a@example.com"}]}', { status: 400 })) as any;
    const logged: string[] = [];
    const realErr = console.error;
    console.error = (...a: any[]) => { logged.push(a.join(" ")); };
    try {
      await assert.rejects(() => mailer.sendConfirmation(TO, LINK), (e: Error) => !/a@example\.com|SG\.secretkey/.test(e.message));
    } finally { globalThis.fetch = real; console.error = realErr; }
    assert.ok(!logged.join(" ").includes("a@example.com") && !logged.join(" ").includes("SG.secretkey"));
  });
});

test("another mailer can be plugged in (AirTreks' hosted server uses Apex)", async () => {
  const { getMailer, setMailer } = await import("./mailer.js");
  const before = getMailer();
  const sent: Array<[string, string]> = [];
  setMailer({ isConfigured: () => true, sendConfirmation: async (to, link) => { sent.push([to, link]); } });
  try {
    await getMailer().sendConfirmation("b@example.com", LINK);
    assert.deepEqual(sent, [["b@example.com", LINK]]);
    assert.equal(getMailer().isConfigured(), true);
  } finally {
    setMailer(before);
  }
});
