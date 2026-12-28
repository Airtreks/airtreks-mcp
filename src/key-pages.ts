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
code,pre{background:#f4f4f4;border-radius:4px}code{padding:1px 5px}pre{padding:12px;overflow-x:auto;word-break:break-all;white-space:pre-wrap}
button{font-size:1em;padding:10px 18px;border:0;border-radius:6px;background:#1a5fb4;color:#fff;cursor:pointer}</style>
</head><body>${body}</body></html>`;

export function confirmPage(token: string): string {
  return shell("Get your AirTreks MCP key", `<h1>Get your AirTreks MCP key</h1>
<p>Your email address is confirmed. Press the button to see your key. It is shown once, so copy it somewhere safe.</p>
<form method="post" action="/register/confirm"><input type="hidden" name="token" value="${escapeHtml(token)}"><button type="submit">Show my key</button></form>`);
}

export function keyPage(key: string, freeUntil: string | undefined, existing: boolean): string {
  return shell("Your AirTreks MCP key", `<h1>Your AirTreks MCP key</h1>
<pre>${escapeHtml(key)}</pre>
<p>${existing ? "You already had a key for this address, so this is the same one." : "Copy it now and keep it private."}</p>
<p>Send it as the <code>X-API-Key</code> header, or add <code>?key=${escapeHtml(key.slice(0, 6))}...</code> to the MCP URL: <code>https://mcp.airtreks.com/mcp</code>.</p>
<p>Live fares are free for one day${freeUntil ? ` (until ${escapeHtml(freeUntil)})` : ""}. After that the key has the same limits as using the service with no key, unless you buy searches: call <code>GET /balance</code> with your key to see the options.</p>
<p>Lost it? Register again with the same address and we will email a new link.</p>`);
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
