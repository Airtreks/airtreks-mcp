import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeHtml, confirmPage, keyPage, messagePage, confirmEmail, registerPage } from "./key-pages.js";

test("escapeHtml neutralizes markup and quotes", () => {
  assert.equal(escapeHtml(`<img src=x onerror="a()">'&`), "&lt;img src=x onerror=&quot;a()&quot;&gt;&#39;&amp;");
});

test("nothing typed or issued reaches a page unescaped", () => {
  const evil = `"><script>alert(1)</script>`;
  for (const html of [confirmPage(evil), keyPage(evil, evil, false), keyPage(evil, undefined, true), messagePage(evil, evil)]) {
    assert.ok(!html.includes("<script>alert(1)</script>"), html.slice(0, 80));
  }
});

test("the confirm page is a button, not an action: the key is only issued by the POST", () => {
  const html = confirmPage("TOKEN");
  assert.match(html, /<form method="post" action="\/register\/confirm">/);
  assert.match(html, /name="token" value="TOKEN"/);
  assert.ok(!/at_[0-9a-f]{48}/.test(html));
});

test("the key page shows the key once, and says a repeat visit shows the same key", () => {
  const key = "at_" + "a".repeat(48);
  assert.ok(keyPage(key, "2026-12-30T00:00:00Z", false).includes(key));
  assert.match(keyPage(key, undefined, true), /same one/);
});

test("the email carries the link in both parts and says it is safe to ignore", () => {
  const link = "https://mcp.airtreks.com/register/confirm?token=abc.def";
  const m = confirmEmail(link);
  assert.ok(m.text.includes(link));
  assert.ok(m.html.includes(link));
  assert.match(m.text, /ignore this email/);
  assert.match(m.text, /15 minutes/);
});

test("the key page tells people how to connect and where to go next", () => {
  const key = "at_" + "b".repeat(48);
  const html = keyPage(key, "2026-12-30T00:00:00Z", false);
  assert.match(html, /claude mcp add --transport http airtreks/);
  assert.match(html, /"X-API-Key": "at_b+"/);
  assert.match(html, /mcp\.airtreks\.com\/mcp\?key=at_b+/);
  assert.match(html, /GET https:\/\/mcp\.airtreks\.com\/balance/);
  assert.match(html, /bookable itinerary/);
  assert.match(html, /href="https:\/\/airtreks\.com"/);
  // the key appears only in connection snippets and the box, always escaped
  assert.ok(!html.includes("<script"));
});

test("a key that would carry markup is escaped everywhere on the key page", () => {
  const evil = '"><img src=x onerror=alert(1)>';
  const html = keyPage(evil, undefined, false);
  assert.ok(!html.includes("<img src=x"));
});

test("the key page covers Claude Code, Cursor, Gemini CLI, address-only apps (Claude.ai, ChatGPT) and Grok", () => {
  const key = "at_" + "c".repeat(48);
  const html = keyPage(key, undefined, false);
  assert.match(html, /claude mcp add --transport http airtreks/);
  assert.match(html, /"mcpServers"[^]*"url": "https:\/\/mcp\.airtreks\.com\/mcp"[^]*"X-API-Key"/);
  assert.match(html, /"httpUrl": "https:\/\/mcp\.airtreks\.com\/mcp"/);
  assert.match(html, /ChatGPT/);
  assert.match(html, /mcp\.airtreks\.com\/mcp\?key=at_c+/);
  assert.match(html, /"type": "mcp"[^]*"server_url"/);
  assert.match(html, /Treat it like a password/);
});

test("the register page is a form that posts an email (and an optional name) to /register", () => {
  const html = registerPage();
  assert.match(html, /<form method="post" action="\/register">/);
  assert.match(html, /<input type="email" name="email" required/);
  assert.match(html, /name="name"/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/terms"/);
  assert.match(html, /free for one day/i);
  assert.ok(!/name="secret"/.test(html), "the partner secret is never asked for");
});
