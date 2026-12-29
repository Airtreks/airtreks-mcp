/**
 * The small pages and the email behind "get a free key with your email" (AIR-1541).
 * Everything the visitor typed or was issued is escaped before it goes into HTML.
 */

import { createHash } from "node:crypto";
import { payLinks } from "./lib/pay-links.js";
import { keyIdOf } from "./lib/billing.js";

/**
 * The one script on these pages: a click on a Copy button puts that block's text on the clipboard.
 * The pages' content security policy allows this exact script by its hash and nothing else.
 */
export const COPY_SCRIPT = `document.addEventListener("click",function(e){var b=e.target.closest?e.target.closest("button.copy"):null;if(!b)return;var pre=b.parentNode.querySelector("pre");if(!pre)return;var text=pre.textContent;function done(){var s=b.querySelector("span");var old=s.textContent;s.textContent="Copied";b.classList.add("ok");setTimeout(function(){s.textContent=old;b.classList.remove("ok")},1600)}function fallback(){var t=document.createElement("textarea");t.value=text;t.setAttribute("readonly","");t.style.position="fixed";t.style.opacity="0";document.body.appendChild(t);t.select();try{if(document.execCommand("copy"))done()}catch(x){}document.body.removeChild(t)}if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(text).then(done,fallback)}else{fallback()}});`;

const copyHash = "sha256-" + createHash("sha256").update(COPY_SCRIPT).digest("base64");
/** Policy for every page here: no network, no frames, one inline script allowed by hash. */
export const PAGE_CSP = `default-src 'none'; style-src 'unsafe-inline'; script-src '${copyHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

const COPY_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;

/** A block of text a person will copy: the text, and a button that copies it. */
export function codeBlock(text: string): string {
  return `<div class="code"><pre>${escapeHtml(text)}</pre><button type="button" class="copy" aria-label="Copy to clipboard">${COPY_ICON}<span>Copy</span></button></div>`;
}

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const shell = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:620px;margin:48px auto;padding:0 20px;line-height:1.55;color:#222}
h2{font-size:1.1em;margin-top:1.8em}.code{position:relative}.code pre{padding-right:96px}.copy{position:absolute;top:8px;right:8px;display:inline-flex;align-items:center;gap:6px;font-size:.85em;padding:6px 10px;background:#fff;color:#1a5fb4;border:1px solid #c9d6ea;border-radius:6px;cursor:pointer}.copy:hover{background:#eef4fc}.copy.ok{color:#1b7f3b;border-color:#a8d5b5}code,pre{background:#f4f4f4;border-radius:4px}code{padding:1px 5px}pre{padding:12px;overflow-x:auto;word-break:break-all;white-space:pre-wrap}
button{font-size:1em;padding:10px 18px;border:0;border-radius:6px;background:#1a5fb4;color:#fff;cursor:pointer}</style>
</head><body>${body}<script>${COPY_SCRIPT}</script></body></html>`;

export function registerPage(): string {
  return shell("Get an AirTreks MCP key", `<h1>Get an AirTreks MCP key</h1>
<p>A key lets an AI assistant price trips with live fares through the AirTreks MCP server. It is free for 3 days, up to 100 live searches a day, so you can see what it does. After that you can buy searches, or ask the assistant to send your trip to AirTreks, which opens another 3 free days.</p>
<p>Enter your name and email. We send a link there; open it and press the button to see your key. We use your details only to confirm your address and to tell you about your key. See the <a href="/privacy">privacy policy</a> and the <a href="/terms">terms</a>.</p>
<form method="post" action="/register">
<p><label>Email<br><input type="email" name="email" required maxlength="254" autocomplete="email" style="width:100%;padding:8px;font-size:1em"></label></p>
<p><label>Name<br><input type="text" name="name" required maxlength="100" autocomplete="name" style="width:100%;padding:8px;font-size:1em"></label></p>
<p><label>What are you trying to accomplish? (optional)<br><textarea name="notes" maxlength="500" rows="3" placeholder="For example: pricing round-the-world trips for clients, or building a travel agent" style="width:100%;padding:8px;font-size:1em;font-family:inherit"></textarea></label></p>
<button type="submit">Email me the link</button>
</form>`);
}

export function confirmPage(token: string): string {
  return shell("Get your AirTreks MCP key", `<h1>Get your AirTreks MCP key</h1>
<p>Your email address is confirmed. Press the button to see your key. It is shown once, so copy it somewhere safe.</p>
<form method="post" action="/register/confirm"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">Show my key</button></form>`);
}

export function keyPage(key: string, freeUntil: string | undefined, existing: boolean, bought: number = 0): string {
  const claudeCode = `claude mcp add --transport http airtreks https://mcp.airtreks.com/mcp --header "X-API-Key: ${key}"`;
  const cursor = `{ "mcpServers": { "airtreks": { "url": "https://mcp.airtreks.com/mcp", "headers": { "X-API-Key": "${key}" } } } }`;
  const gemini = `{ "mcpServers": { "airtreks": { "httpUrl": "https://mcp.airtreks.com/mcp", "headers": { "X-API-Key": "${key}" } } } }`;
  const address = `https://mcp.airtreks.com/mcp?key=${key}`;
  const grok = `{ "type": "mcp", "server_label": "airtreks", "server_url": "https://mcp.airtreks.com/mcp", "headers": { "X-API-Key": "${key}" } }`;
  return shell("Your AirTreks MCP key", `<h1>Your AirTreks MCP key</h1>
${codeBlock(key)}
<p>${existing ? "You already had a key for this address, so this is the same one." : "Copy it now and keep it private. It is shown once."}</p>
${bought > 0 ? `<p><strong>The ${bought.toLocaleString("en-US")} searches you bought are on this key.</strong></p>` : ""}

<h2>Connect it</h2>
<p>Use a header when your app lets you set one. Apps that only take an address (Claude.ai, ChatGPT and others) use the address form.</p>
<p><strong>Claude Code</strong></p>
${codeBlock(claudeCode)}
<p><strong>Cursor, Windsurf and most other MCP apps</strong> (<code>mcp.json</code>)</p>
${codeBlock(cursor)}
<p><strong>Gemini CLI</strong> (<code>~/.gemini/settings.json</code>)</p>
${codeBlock(gemini)}
<p><strong>Claude.ai, ChatGPT, and any app that only takes an address:</strong> add a custom connector and paste this address. Treat it like a password: it contains your key.</p>
${codeBlock(address)}
<p><strong>Grok</strong> works through the xAI API (its remote MCP tool), not the Grok app: add this to the request's <code>tools</code>.</p>
${codeBlock(grok)}

<h2>Need more searches?</h2>
<p>Packs and plans for this key. Each link already carries your key, so what you buy is added to it. All sales are final.</p>
<ul>${payLinks().map((l) => `<li><a href="${escapeHtml(l.url + "?client_reference_id=" + keyIdOf(key))}">${escapeHtml(l.label)}</a></li>`).join("")}</ul>

<h2>What you get</h2>
<p>Live fares are free for 3 days, up to 100 searches a day${freeUntil ? ` (until ${escapeHtml(freeUntil)})` : ""}. Price ranges for any multi-stop trip are always free. After the free days, live fares need bought searches (1,000 searches is $29): call <code>GET https://mcp.airtreks.com/balance</code> with your key to see the options.</p>

<h2>When you have a trip in mind</h2>
<p>Ask your agent to submit it. AirTreks emails a bookable itinerary and a travel consultant follows up. You can also plan it yourself at <a href="https://airtreks.com">airtreks.com</a>.</p>
<p>Lost your key? Register again with the same address and we will email a new link.</p>`);
}

export function messagePage(title: string, message: string): string {
  return shell(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`);
}

export function confirmEmail(link: string) {
  return {
    subject: "Confirm your email to get your AirTreks MCP key",
    text: `Someone asked for an AirTreks MCP key with this email address.\n\nTo get it, open this link within 15 minutes:\n${link}\n\nIf it was not you, ignore this email and nothing happens.\n\nAirTreks (airtreks.com)`,
    html: `<p>Someone asked for an AirTreks MCP key with this email address.</p><p>To get it, open this link within 15 minutes:<br><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>If it was not you, ignore this email and nothing happens.</p><p>AirTreks (<a href="https://airtreks.com">airtreks.com</a>)</p>`,
  };
}
