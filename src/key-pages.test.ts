import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeHtml, confirmPage, keyPage, messagePage, confirmEmail } from "./key-pages.js";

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
