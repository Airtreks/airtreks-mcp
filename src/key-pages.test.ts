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
  assert.match(html, /&quot;X-API-Key&quot;: &quot;at_b+&quot;/);
  assert.match(html, /mcp\.airtreks\.com\/mcp\?key=at_b+/);
  assert.match(html, /GET https:\/\/mcp\.airtreks\.com\/balance/);
  assert.match(html, /bookable itinerary/);
  assert.match(html, /href="https:\/\/airtreks\.com"/);
  // the key appears only in connection snippets and the box, always escaped
  assert.equal((html.match(/<script/g) || []).length, 1, "the only script is the copy script");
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
  assert.match(html, /&quot;mcpServers&quot;[^]*&quot;url&quot;: &quot;https:\/\/mcp\.airtreks\.com\/mcp&quot;[^]*&quot;X-API-Key&quot;/);
  assert.match(html, /&quot;httpUrl&quot;: &quot;https:\/\/mcp\.airtreks\.com\/mcp&quot;/);
  assert.match(html, /ChatGPT/);
  assert.match(html, /mcp\.airtreks\.com\/mcp\?key=at_c+/);
  assert.match(html, /&quot;type&quot;: &quot;mcp&quot;[^]*&quot;server_url&quot;/);
  assert.match(html, /Treat it like a password/);
});

test("the register page is a form that posts an email (and an optional name) to /register", () => {
  const html = registerPage();
  assert.match(html, /<form method="post" action="\/register">/);
  assert.match(html, /<input type="email" name="email" required/);
  assert.match(html, /name="name"/);
  assert.match(html, /href="\/privacy"/);
  assert.match(html, /href="\/terms"/);
  assert.match(html, /free for 3 days/i);
  assert.match(html, /100 live searches a day/i);
  assert.ok(!/name="secret"/.test(html), "the partner secret is never asked for");
});

test("the register page asks for a name (required) and what the person is trying to accomplish (optional)", () => {
  const html = registerPage();
  assert.match(html, /<input type="text" name="name" required/);
  assert.match(html, /What are you trying to accomplish\? \(optional\)/);
  assert.match(html, /<textarea name="notes" maxlength="500"/);
});

test("every code block on the key page has a Copy button and there is exactly one script, allowed by its hash", async () => {
  const { COPY_SCRIPT, PAGE_CSP } = await import("./key-pages.js");
  const { createHash } = await import("node:crypto");
  const key = "at_" + "d".repeat(48);
  const html = keyPage(key, undefined, false);
  const blocks = (html.match(/<div class="code"><pre>/g) || []).length;
  const buttons = (html.match(/<button type="button" class="copy"/g) || []).length;
  assert.ok(blocks >= 6, "the key and five snippets");
  assert.equal(buttons, blocks);
  assert.equal((html.match(/<script>/g) || []).length, 1);
  assert.ok(html.includes("<script>" + COPY_SCRIPT + "</script>"));
  const hash = "sha256-" + createHash("sha256").update(COPY_SCRIPT).digest("base64");
  assert.ok(PAGE_CSP.includes("script-src '" + hash + "'"), "the policy allows exactly this script");
  assert.ok(!/unsafe-inline'[^;]*script/.test(PAGE_CSP) && !/script-src[^;]*unsafe/.test(PAGE_CSP));
  assert.ok(!/ on[a-z]+=/i.test(html), "no inline event handlers");
});

test("the copy button copies the block's text: the script reads the pre next to the button", async () => {
  const { COPY_SCRIPT } = await import("./key-pages.js");
  assert.match(COPY_SCRIPT, /button\.copy/);
  assert.match(COPY_SCRIPT, /querySelector\("pre"\)/);
  assert.match(COPY_SCRIPT, /navigator\.clipboard\.writeText/);
  assert.match(COPY_SCRIPT, /execCommand\("copy"\)/, "a fallback for browsers without the clipboard API");
});

test("the key page lists the packs and plans, each link carrying this key's public id and never the key", async () => {
  const { keyIdOf } = await import("./lib/billing.js");
  const { DEFAULT_PAY_LINKS } = await import("./lib/pay-links.js");
  const key = "at_" + "e".repeat(48);
  const html = keyPage(key, undefined, false);
  assert.match(html, /Need more searches\?/);
  for (const l of DEFAULT_PAY_LINKS) {
    assert.ok(html.includes(l.label.replace(/&/g, "&amp;")) || html.includes(l.label), l.label);
    assert.ok(html.includes(l.url + "?client_reference_id=" + keyIdOf(key)), l.url);
  }
  const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((h) => h.includes("buy.stripe.com"));
  assert.ok(hrefs.length >= 9 && hrefs.every((h) => !h.includes(key)));
});
