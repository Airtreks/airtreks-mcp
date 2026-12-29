/**
 * The small pages and the email behind "get a free key with your email" (AIR-1541).
 * Everything the visitor typed or was issued is escaped before it goes into HTML.
 */

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

const shell = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:620px;margin:48px auto;padding:0 20px;line-height:1.55;color:#222}
h2{font-size:1.1em;margin-top:1.8em}code,pre{background:#f4f4f4;border-radius:4px}code{padding:1px 5px}pre{padding:12px;overflow-x:auto;word-break:break-all;white-space:pre-wrap}
button{font-size:1em;padding:10px 18px;border:0;border-radius:6px;background:#1a5fb4;color:#fff;cursor:pointer}</style>
</head><body>${body}</body></html>`;

export function registerPage(): string {
  return shell("Get an AirTreks MCP key", `<h1>Get an AirTreks MCP key</h1>
<p>A key lets an AI assistant price trips with live fares through the AirTreks MCP server. It is free for one day; after that you can buy searches, or just ask the assistant to send your trip to AirTreks.</p>
<p>Enter your email. We send a link there; open it and press the button to see your key. We use your address only to confirm it and to tell you about your key. See the <a href="/privacy">privacy policy</a> and the <a href="/terms">terms</a>.</p>
<form method="post" action="/register">
<p><label>Email<br><input type="email" name="email" required maxlength="254" autocomplete="email" style="width:100%;padding:8px;font-size:1em"></label></p>
<p><label>Name (optional)<br><input type="text" name="name" maxlength="100" autocomplete="name" style="width:100%;padding:8px;font-size:1em"></label></p>
<button type="submit">Email me the link</button>
</form>`);
}

export function confirmPage(token: string): string {
  return shell("Get your AirTreks MCP key", `<h1>Get your AirTreks MCP key</h1>
<p>Your email address is confirmed. Press the button to see your key. It is shown once, so copy it somewhere safe.</p>
<form method="post" action="/register/confirm"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">Show my key</button></form>`);
}

export function keyPage(key: string, freeUntil: string | undefined, existing: boolean): string {
  const k = escapeHtml(key);
  return shell("Your AirTreks MCP key", `<h1>Your AirTreks MCP key</h1>
<pre>${k}</pre>
<p>${existing ? "You already had a key for this address, so this is the same one." : "Copy it now and keep it private. It is shown once."}</p>

<h2>Connect it</h2>
<p>Use a header when your app lets you set one. Apps that only take an address (Claude.ai, ChatGPT and others) use the address form.</p>
<p><strong>Claude Code</strong></p>
<pre>claude mcp add --transport http airtreks https://mcp.airtreks.com/mcp --header "X-API-Key: ${k}"</pre>
<p><strong>Cursor, Windsurf and most other MCP apps</strong> (<code>mcp.json</code>)</p>
<pre>{ "mcpServers": { "airtreks": { "url": "https://mcp.airtreks.com/mcp", "headers": { "X-API-Key": "${k}" } } } }</pre>
<p><strong>Gemini CLI</strong> (<code>~/.gemini/settings.json</code>)</p>
<pre>{ "mcpServers": { "airtreks": { "httpUrl": "https://mcp.airtreks.com/mcp", "headers": { "X-API-Key": "${k}" } } } }</pre>
<p><strong>Claude.ai, ChatGPT, and any app that only takes an address:</strong> add a custom connector and paste this address. Treat it like a password: it contains your key.</p>
<pre>https://mcp.airtreks.com/mcp?key=${k}</pre>
<p><strong>Grok</strong> works through the xAI API (its remote MCP tool), not the Grok app: add this to the request's <code>tools</code>.</p>
<pre>{ "type": "mcp", "server_label": "airtreks", "server_url": "https://mcp.airtreks.com/mcp", "headers": { "X-API-Key": "${k}" } }</pre>

<h2>What you get</h2>
<p>Live fares are free for one day${freeUntil ? ` (until ${escapeHtml(freeUntil)})` : ""}. Price ranges for any multi-stop trip are always free. After the free day the key has the same limits as using the service with no key, unless you buy searches: call <code>GET https://mcp.airtreks.com/balance</code> with your key to see the options.</p>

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
