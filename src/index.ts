#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { checkRateLimit, peekRateLimit, getRateLimitHeaders } from "./lib/rate-limit.js";
import { matchPlatform, refreshOpenAIRanges, PLATFORM_SESSION_DAILY_LIMIT } from "./lib/cidr.js";
import { registerLimitFor } from "./lib/register-limit.js";
import { getMailer } from "./lib/mailer.js";
import { confirmSecret, signConfirmToken, verifyConfirmToken, consumeConfirmToken, rememberNotes, takeNotes, cleanText } from "./lib/key-confirm.js";
import { issueVerifiedKey, normalizeEmail } from "./lib/api-keys.js";
import { confirmPage, keyPage, messagePage, registerPage, PAGE_CSP } from "./key-pages.js";
import { createHash } from "node:crypto";
import { PRIVACY_HTML } from "./privacy.js";
import { TERMS_HTML } from "./terms.js";

// Single version source: package.json (works from both src/ via tsx and dist/).
const PKG_VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8")
).version || "0.0.0";
import { trackRequest, trackToolCall, trackError, trackRateLimitHit, getStats } from "./lib/stats.js";
import { handleStripeWebhook, balanceView, requestLimitFor, claimPendingCredits } from "./lib/billing.js";
import { lookupKey, registerKey, registerSelfServeKey, trialEnded, isPlausibleEmail, createInternalKey, listKeys, revokeKey, revokeKeysByEmail, apiKeyFromRequest } from "./lib/api-keys.js";
import { safeEqual } from "./lib/secure.js";
import { checkAdmin, weakSecretWarning } from "./lib/admin-auth.js";
import { runAsCaller, type CallerContext } from "./lib/caller.js";
import { callerGroup, hashId, recordToolCall, sanitizeClient, clientFromUserAgent } from "./lib/usage.js";
import { TOOLS, normalizeCityArgs, toolAnnotations, toolMeta } from "./tools/registry.js";
import { handleRest } from "./rest.js";
import { handleFavicon } from "./favicon.js";
import { handleOpenAIChallenge } from "./openai-challenge.js";

// Served at /.well-known/mcp/server.json for Registry auto-discovery. Read once
// at startup; ../server.json resolves to the repo root (dev) and /app (Docker).
let serverManifest = "{}";
try {
  serverManifest = readFileSync(fileURLToPath(new URL("../server.json", import.meta.url)), "utf8");
} catch {
  console.warn("[server.json] manifest not found next to app root; serving empty {}");
}

function tracked(name: string, fn: (args: any) => any) {
  return async (args: any) => {
    args = normalizeCityArgs(args);
    trackToolCall(name, args);
    try {
      const result = await fn(args);
      recordToolCall(name, result);
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    } catch (err: any) {
      trackError();
      recordToolCall(name, undefined, true);
      return { content: [{ type: "text" as const, text: JSON.stringify({ error: err.message }) }] };
    }
  };
}

function registerTools(server: McpServer, includeLeadTools = false) {
  for (const tool of TOOLS) {
    if (tool.requiresKey && !includeLeadTools) continue;
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.schema,
        annotations: toolAnnotations(tool),
        _meta: toolMeta(tool),
      },
      tracked(tool.name, tool.fn)
    );
  }
}

// --- Stdio mode (local / Claude Code) ---

async function startStdio() {
  const server = new McpServer({ name: "airtreks", version: PKG_VERSION });
  registerTools(server, true); // local dev gets all tools
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("AirTreks MCP server running on stdio");
}

// --- HTTP mode (Railway / remote) ---

async function startHttp() {
  const PORT = parseInt(process.env.PORT || "3000", 10);

  // Session store: sessionId -> { transport, server, lastUsed, hasApiKey }
  /** Open MCP conversations at once. Idle ones are dropped after 10 minutes. */
  const MAX_OPEN_SESSIONS = parseInt(process.env.MAX_OPEN_SESSIONS || "2000", 10);
  const sessions = new Map<string, { transport: StreamableHTTPServerTransport; server: McpServer; lastUsed: number; hasApiKey: boolean; client?: string }>();

  // Clean up stale sessions every 5 minutes
  setInterval(() => {
    const now = Date.now();
    for (const [sid, session] of sessions) {
      if (now - session.lastUsed > 10 * 60 * 1000) { // 10 min TTL
        session.transport.close().catch(() => {});
        session.server.close().catch(() => {});
        sessions.delete(sid);
      }
    }
  }, 5 * 60 * 1000);

  function createSession(hasApiKey: boolean): { sid: string; transport: StreamableHTTPServerTransport; server: McpServer } {
    const sid = randomUUID();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => sid,
    });
    const mcpServer = new McpServer({ name: "airtreks", version: PKG_VERSION });
    registerTools(mcpServer, hasApiKey);

    transport.onclose = () => sessions.delete(sid);
    sessions.set(sid, { transport, server: mcpServer, lastUsed: Date.now(), hasApiKey });

    // The client announces its name in the handshake ("claude-ai", "openai-mcp", ...).
    // Keep it so every later call in this session can be counted by client (AIR-1401).
    mcpServer.server.oninitialized = () => {
      const s = sessions.get(sid);
      if (s) s.client = sanitizeClient(mcpServer.server.getClientVersion()?.name);
    };

    return { sid, transport, server: mcpServer };
  }

  // The admin routes (/stats, /keys): secret in the X-Stats-Key header only, failed guesses counted per address.
  for (const name of ["STATS_SECRET", "REGISTER_SECRET"]) {
    const warning = weakSecretWarning(name, process.env[name]);
    if (warning) console.warn(warning);
  }
  function adminOk(req: IncomingMessage, res: ServerResponse): boolean {
    const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
    const verdict = checkAdmin(req.headers["x-stats-key"], process.env.STATS_SECRET || "", ip);
    if (verdict === "ok") return true;
    res.writeHead(verdict === "locked" ? 429 : 401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: verdict === "locked" ? "Too many failed attempts. Try again tomorrow." : "Unauthorized. Send the secret in the X-Stats-Key header." }));
    return false;
  }

  const httpServer = createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://localhost:${PORT}`);

    // Safe defaults on every response. writeHead keeps these.
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");

    // Health check
    if (url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", server: "airtreks-mcp", version: PKG_VERSION, sessions: sessions.size, rateLimit: "100/day per IP" }));
      return;
    }

    // MCP Registry auto-discovery: serve the server.json manifest.
    if (url.pathname === "/.well-known/mcp/server.json") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(serverManifest);
      return;
    }

    // Favicon — the Claude directory reads a listing's icon from here (AIR-742)
    if (handleFavicon(req, res, url)) return;

    // OpenAI plugin domain verification token (AIR-1108)
    if (handleOpenAIChallenge(req, res, url)) return;

    // Parallel REST surface: GET /openapi.json + POST /api/{tool} (AIR-461)
    if (await handleRest(req, res, url)) return;

    // The page the emailed link opens, and the button on it that shows the key (AIR-1541).
    // Opening the link only shows a button, so a mail scanner that fetches the link cannot use it up.
    if (url.pathname === "/register/confirm" && (req.method === "GET" || req.method === "POST")) {
      const page = (status: number, html: string) => {
        res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": PAGE_CSP });
        res.end(html);
      };
      const secretForLinks = confirmSecret();
      if (!secretForLinks) return page(503, messagePage("Not open yet", "Email keys are being set up. Try again later."));
      if (req.method === "GET") {
        const token = url.searchParams.get("token") || "";
        return verifyConfirmToken(token, secretForLinks)
          ? page(200, confirmPage(token))
          : page(400, messagePage("This link has expired", "Links work for 15 minutes and once. Register again to get a new one."));
      }
      const cIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
      if (!checkRateLimit(`confirm:${cIp}`, 20).allowed) return page(429, messagePage("Too many attempts", "Try again tomorrow."));
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 4 * 1024) { req.destroy(); return; }
      }
      const payload = consumeConfirmToken(new URLSearchParams(raw).get("token"), secretForLinks);
      if (!payload) return page(400, messagePage("This link has expired", "Links work for 15 minutes and once. Register again to get a new one."));
      const issued = issueVerifiedKey(payload.email, payload.name, takeNotes(payload.email));
      if (!issued) return page(409, messagePage("This address already has a key", "It was issued by AirTreks directly. Email partnerships@airtreks.com if you need help with it."));
      console.log(JSON.stringify({ evt: "register_confirmed", existing: issued.existing }));
      // Searches bought before this address had a key are added now.
      const bought = claimPendingCredits(issued.key);
      return page(200, keyPage(issued.key.key, issued.key.trialEndsAt, issued.existing, bought));
    }

    // The form people use to ask for a key. It posts to the same endpoint as the API.
    if (url.pathname === "/register" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": PAGE_CSP });
      res.end(registerPage());
      return;
    }

    // Register endpoint — get an API key
    if (url.pathname === "/register" && req.method === "POST") {
      const regSecret = process.env.REGISTER_SECRET || "";
      // A browser form posts url-encoded fields and wants a page back; the API posts JSON and gets JSON.
      // For a form, every answer below is turned into a small page here, and the partner secret is never read.
      const isForm = String(req.headers["content-type"] || "").toLowerCase().startsWith("application/x-www-form-urlencoded");
      if (isForm) {
        const head = res.writeHead.bind(res);
        const finish = res.end.bind(res);
        let formStatus = 200;
        (res as any).writeHead = (code: number) => {
          formStatus = code;
          return head(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": PAGE_CSP });
        };
        (res as any).end = (chunk?: any) => {
          let text = "";
          try { const j = JSON.parse(String(chunk)); text = String(j.message || j.error || ""); } catch { /* keep empty */ }
          return finish(messagePage(formStatus === 202 ? "Check your email" : "We could not send that", text));
        };
      }
      const regIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
      const regRl = checkRateLimit(`register:${regIp}`, registerLimitFor(regIp));
      if (!regRl.allowed) {
        res.writeHead(429, { "Content-Type": "application/json", ...getRateLimitHeaders(regRl) });
        res.end(JSON.stringify({ error: "Too many registration attempts. Try again tomorrow." }));
        return;
      }
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 8 * 1024) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Request body too large." }));
          req.destroy();
          return;
        }
      }
      try {
        const parsed: any = isForm ? Object.fromEntries(new URLSearchParams(body)) : JSON.parse(body);
        if (isForm) delete parsed.secret;
        const { email, name, secret, notes } = parsed;
        if (!email || typeof email !== "string" || email.length > 254 || (name !== undefined && typeof name !== "string")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "email is required" }));
          return;
        }
        // With the partner secret: the original path, which returns an existing key for the email.
        // Without one: self-serve (AIR-1535). It never returns an existing key, because an email
        // address alone must not be enough to read one.
        if (secret !== undefined) {
          if (!regSecret || typeof secret !== "string" || !safeEqual(secret, regSecret)) {
            res.writeHead(403, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid registration secret. Leave it out to register with just your email." }));
            return;
          }
        } else {
          if (!isPlausibleEmail(email.trim())) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "That does not look like an email address." }));
            return;
          }
          // A name is required, and what they are trying to accomplish is welcome (AIR-1541).
          const personName = cleanText(name, 100);
          if (!personName) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "A name is required. Send {\"email\": \"you@example.com\", \"name\": \"Your Name\"}, and optionally \"notes\": what you are trying to accomplish." }));
            return;
          }
          // The address must be proved before it gets a key (AIR-1541): a signed link is emailed and the key
          // is shown only on the page it opens. Never skipped: with no mail sender or secret this refuses.
          const secretForLinks = confirmSecret();
          if (!secretForLinks || !getMailer().isConfigured()) {
            res.writeHead(503, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Email keys are being set up and are not open yet. Try again later, or email partnerships@airtreks.com." }));
            return;
          }
          const addr = normalizeEmail(email);
          // Each address may be sent only a few links a day, so this cannot be used to flood someone's inbox.
          const perEmail = checkRateLimit("confirmmail:" + createHash("sha256").update(addr).digest("hex").slice(0, 24), 3);
          if (!perEmail.allowed) {
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "A link was already sent to that address several times today. Check its inbox and spam folder, or try tomorrow." }));
            return;
          }
          const base = (process.env.PUBLIC_BASE_URL || "https://mcp.airtreks.com").replace(/\/+$/, "");
          const link = `${base}/register/confirm?token=${signConfirmToken(addr, personName, secretForLinks)}`;
          rememberNotes(addr, cleanText(notes, 500));
          try {
            await getMailer().sendConfirmation(addr, link);
          } catch {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "We could not send the confirmation email just now. Try again in a few minutes." }));
            return;
          }
          console.log(JSON.stringify({ evt: "register_link_sent" }));
          // The same answer whether or not the address already has a key, so this cannot be used to find out who has one.
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            status: "check_your_email",
            message: "We emailed a confirmation link to that address. It works for 15 minutes. Open it, press the button, and your key is shown once. A person has to do this step, so give the key to your agent afterwards.",
            note: "Free for one day, then the no-key limits apply until you buy a plan. For a trip itself, call trip_idea_create and AirTreks will email a bookable itinerary.",
          }));
          return;
        }
        const key = registerKey(email, name || "");
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          apiKey: key.key,
          email: key.email,
          tier: key.tier,
          dailyLimit: key.dailyLimit,
          usage: "Include header: X-API-Key: " + key.key,
          mcpEndpoint: "https://mcp.airtreks.com/mcp",
        }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON body. Send {\"email\": \"you@example.com\", \"name\": \"Your Name\"}" }));
      }
      return;
    }

    // Key management (admin)
    // Stripe tells us a payment went through (AIR-1536). Verified against the raw bytes, so read them as a Buffer.
    if (url.pathname === "/stripe/webhook" && req.method === "POST") {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 256 * 1024) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Request body too large." }));
          req.destroy();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const out = handleStripeWebhook(Buffer.concat(chunks), req.headers["stripe-signature"] as string | undefined, process.env.STRIPE_WEBHOOK_SECRET);
      res.writeHead(out.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.body));
      return;
    }

    // A key owner's balance and how to add to it.
    if (url.pathname === "/balance" && req.method === "GET") {
      const balIp = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() || req.socket.remoteAddress || "unknown";
      const balRl = checkRateLimit(`balance:${balIp}`, 300);
      if (!balRl.allowed) {
        res.writeHead(429, { "Content-Type": "application/json", ...getRateLimitHeaders(balRl) });
        res.end(JSON.stringify({ error: "Too many requests. Try again tomorrow." }));
        return;
      }
      const view = balanceView(apiKeyFromRequest(req.headers as Record<string, unknown>, url));
      res.writeHead(view ? 200 : 401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(view ?? { error: "Send your API key in the X-API-Key header, or as Authorization: Bearer <key>." }));
      return;
    }

    if (url.pathname === "/keys") {
      if (!adminOk(req, res)) return;
      // POST /keys with {"name": "..."} mints an internal key for our own testing and tooling (AIR-1401).
      // Only internal keys can be made here. The key is shown once; list and revoke work as before.
      if (req.method === "POST") {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4 * 1024) {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Request body too large." }));
            req.destroy();
            return;
          }
        }
        try {
          const { name } = JSON.parse(body);
          if (typeof name !== "string" || !name.trim() || name.length > 60) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Provide \"name\" (1 to 60 characters), for example the person or tool this key is for" }));
            return;
          }
          const created = createInternalKey(name.trim());
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({
            apiKey: created.key,
            name: created.name,
            tier: created.tier,
            usage: "Send as header X-API-Key, or add ?key=... to the MCP URL. Calls with this key count as internal in /stats.",
          }));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body. Send {\"name\": \"sean-claude-code\"}" }));
        }
        return;
      }
      // DELETE /keys with {"key": "at_..."} or {"email": "..."} revokes (AIR-458)
      if (req.method === "DELETE") {
        let body = "";
        for await (const chunk of req) body += chunk;
        try {
          const { key, email } = JSON.parse(body);
          if (!key && !email) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Provide \"key\" or \"email\" in the JSON body" }));
            return;
          }
          const revoked = key ? (revokeKey(key) ? 1 : 0) : revokeKeysByEmail(email);
          if (revoked === 0) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "No matching key" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ revoked }));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body. Send {\"key\": \"at_...\"} or {\"email\": \"user@example.com\"}" }));
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(listKeys(), null, 2));
      return;
    }

    // MCP endpoint
    if (url.pathname === "/mcp") {
      if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
        res.writeHead(405, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }

      // Who to charge paid searches to, for the per-caller spend cap (AIR-1311)
      let callerKey = "";
      // Who is calling, for usage stats (AIR-1401): group and hashes only
      let usageCtx: CallerContext | undefined;

      // Auth + rate limiting on POST requests
      if (req.method === "POST") {
        const apiKey = apiKeyFromRequest(req.headers as Record<string, unknown>, url);
        const keyRecord = apiKey ? lookupKey(apiKey) : null;
        const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim()
          || req.socket.remoteAddress || "unknown";

        // Track by key email or IP
        trackRequest(keyRecord?.email || ip);

        // Rate limit: API key uses key's limit; known AI-platform egress ranges
        // (all users behind a few IPs) share one big platform bucket; other
        // anonymous traffic uses IP-based 100/day
        const platform = keyRecord ? null : matchPlatform(ip);
        const bucketKey = keyRecord ? keyRecord.key : platform ? `platform:${platform.name}` : `ip:${ip}`;
        const dailyLimit = keyRecord ? requestLimitFor(keyRecord) : platform ? platform.dailyLimit : 100;
        const hdrSession = req.headers["mcp-session-id"] as string | undefined;
        callerKey = platform && hdrSession ? `sess:${hdrSession}` : bucketKey;
        usageCtx = {
          group: callerGroup(keyRecord, matchPlatform(ip)?.name),
          ipHash: hashId(ip),
          sessionHash: hdrSession ? hashId(hdrSession) : undefined,
        };
        // On a shared platform pool, check this conversation's own share FIRST —
        // peeked, not charged, so a request that is about to be refused does not
        // also spend from the pool everyone else is drawing on.
        if (platform) {
          const sessionId = req.headers["mcp-session-id"] as string | undefined;
          if (sessionId) {
            const sessionRl = peekRateLimit(`sess:${sessionId}`, PLATFORM_SESSION_DAILY_LIMIT);
            if (!sessionRl.allowed) {
              trackRateLimitHit();
              res.writeHead(429, { "Content-Type": "application/json", ...getRateLimitHeaders(sessionRl) });
              res.end(JSON.stringify({
                error: "Rate limit exceeded for this conversation",
                limit: sessionRl.limit,
                resetAt: new Date(sessionRl.resetAt).toISOString(),
                message: `This conversation has used its ${sessionRl.limit} requests/day. Starting a new conversation resets it, or register for an API key for a higher limit: POST https://mcp.airtreks.com/register`,
              }));
              return;
            }
            checkRateLimit(`sess:${sessionId}`, PLATFORM_SESSION_DAILY_LIMIT);
          }
        }

        const rl = checkRateLimit(bucketKey, dailyLimit);

        if (!rl.allowed) {
          trackRateLimitHit();
          const upgradeMsg = keyRecord
            ? trialEnded(keyRecord)
              ? `Your free day has ended, so this key is on the no-key limit of ${rl.limit} requests/day. To get more, call GET https://mcp.airtreks.com/balance with your key, or email partnerships@airtreks.com.`
              : `${keyRecord.tier} tier: ${rl.limit} requests/day. Contact partnerships@airtreks.com for higher limits.`
            : `Free tier: ${rl.limit} requests/day. Register for an API key for higher limits: POST https://mcp.airtreks.com/register`;
          res.writeHead(429, { "Content-Type": "application/json", ...getRateLimitHeaders(rl) });
          res.end(JSON.stringify({
            error: "Rate limit exceeded",
            limit: rl.limit,
            resetAt: new Date(rl.resetAt).toISOString(),
            message: upgradeMsg,
            register: keyRecord ? undefined : "POST https://mcp.airtreks.com/register with {\"email\": \"you@example.com\"}",
          }));
          return;
        }
      }

      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      // Existing session
      if (sessionId && sessions.has(sessionId)) {
        const session = sessions.get(sessionId)!;
        session.lastUsed = Date.now();
        await runAsCaller(callerKey, () => session.transport.handleRequest(req, res), usageCtx && { ...usageCtx, client: session.client });
        return;
      }

      // New session (POST without session ID = initialization)
      if (req.method === "POST" && !sessionId) {
        // Tool visibility follows the presented key (header or ?key=) —
        // claude.ai connectors can only pass it in the URL.
        const sessionKey = apiKeyFromRequest(req.headers as Record<string, unknown>, url);
        const hasKey = !!(sessionKey && lookupKey(sessionKey));
        // A flood of new conversations from many addresses must not fill memory.
        if (sessions.size >= MAX_OPEN_SESSIONS) {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "60" });
          res.end(JSON.stringify({ error: "The server is busy. Try again in a minute." }));
          return;
        }
        const { sid, transport, server: mcpServer } = createSession(hasKey);
        await mcpServer.connect(transport);
        // The session id is minted here, so hash it now: this first request carries no header yet.
        await runAsCaller(callerKey, () => transport.handleRequest(req, res), usageCtx && { ...usageCtx, sessionHash: hashId(sid), client: clientFromUserAgent(req.headers["user-agent"]) });
        return;
      }

      // MCP spec: 404 for unknown/expired sessions tells clients to silently
      // re-initialize; 400 surfaces as a hard tool error mid-conversation (AIR-497)
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid or expired session. Send an initialize request without a session ID to start a new session." }));
      return;
    }

    // Stats dashboard (protected)
    if (url.pathname === "/stats") {
      if (!adminOk(req, res)) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(getStats(), null, 2));
      return;
    }

    // Privacy policy (required for AI connector directory listings)
    if (url.pathname === "/privacy") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(PRIVACY_HTML);
      return;
    }

    // Terms of use (required for the OpenAI plugin directory, AIR-1108)
    if (url.pathname === "/terms") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(TERMS_HTML);
      return;
    }

    // Root — info page
    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        name: "AirTreks MCP Server",
        version: PKG_VERSION,
        description: "Complex flight routing intelligence for AI agents",
        mcp_endpoint: "/mcp",
        rest_api: "POST /api/{tool} with a JSON body of tool arguments",
        openapi: "https://mcp.airtreks.com/openapi.json",
        free_tools: ["plan_route", "route_estimate", "fare_quote", "itinerary_quote", "itinerary_quote_status", "route_validate", "route_suggest", "hub_check", "fare_product_match", "custom_route_build", "trip_idea_create"],
        rate_limit: "100 requests/day (free), higher with API key",
        register: "POST /register with {\"email\": \"you@example.com\"}",
        docs: "https://github.com/Airtreks/airtreks-mcp",
        privacy: "https://mcp.airtreks.com/privacy",
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  httpServer.listen(PORT, () => {
    console.log(`AirTreks MCP server running on http://0.0.0.0:${PORT}`);
    console.log(`MCP endpoint: http://0.0.0.0:${PORT}/mcp`);
    console.log(`Health check: http://0.0.0.0:${PORT}/health`);
  });

  // OpenAI rotates its published egress ranges; keep the openai bucket current
  void refreshOpenAIRanges();
  setInterval(() => void refreshOpenAIRanges(), 24 * 60 * 60 * 1000).unref();
}

// --- Entry point ---

const mode = process.env.MCP_TRANSPORT || (process.env.PORT ? "http" : "stdio");

if (mode === "http") {
  startHttp().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
} else {
  startStdio().catch((err) => {
    console.error("Fatal error:", err);
    process.exit(1);
  });
}
