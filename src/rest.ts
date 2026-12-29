import { z } from "zod";
import { IncomingMessage, ServerResponse } from "node:http";
import { runAsCaller } from "./lib/caller.js";
import { TOOLS, normalizeCityArgs, costsUpstream } from "./tools/registry.js";
import { checkRateLimit, getRateLimitHeaders } from "./lib/rate-limit.js";
import { matchPlatform } from "./lib/cidr.js";
import { lookupKey, apiKeyFromRequest } from "./lib/api-keys.js";
import { requestLimitFor } from "./lib/billing.js";
import { trackRequest, trackToolCall, trackError, trackRateLimitHit } from "./lib/stats.js";
import { callerGroup, hashId, recordToolCall, clientFromUserAgent } from "./lib/usage.js";

// Parallel REST surface for the MCP tools (AIR-461). Many agent frameworks
// consume REST, not MCP — same tools, same rate limits, plain JSON in/out.

const HOST = "https://mcp.airtreks.com";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-API-Key, Authorization",
};

/**
 * CORS headers for one tool.
 *
 * The wildcard is right for the bundled-data tools: they cost nothing to serve
 * and browser callers are welcome. It is wrong for a tool that spends a provider
 * search per call. Dispatch here is a dynamic lookup over TOOLS, so a wildcard
 * makes every new tool callable from any web page — and the anonymous quota is
 * per visitor IP, so one popular page fans paid calls across as many fresh
 * 100/day buckets as it has readers. Withholding the wildcard means a browser
 * cannot read the response cross-origin; server-side agent frameworks, which are
 * the real consumers of this surface, are unaffected.
 *
 * Set CORS_ALLOW_ORIGIN to permit a specific origin if a browser client ever
 * needs one of these.
 */
const SPENDING_TOOL_ORIGIN = process.env.CORS_ALLOW_ORIGIN || "";

function corsFor(toolName: string): Record<string, string> {
  const tool = TOOLS.find((t) => t.name === toolName);
  if (!tool || !costsUpstream(tool)) return CORS_HEADERS;
  const { "Access-Control-Allow-Origin": _wildcard, ...rest } = CORS_HEADERS;
  return SPENDING_TOOL_ORIGIN
    ? { ...rest, "Access-Control-Allow-Origin": SPENDING_TOOL_ORIGIN, Vary: "Origin" }
    : { ...rest, Vary: "Origin" };
}

export interface RestResult {
  status: number;
  body: unknown;
}

export async function executeRestTool(name: string, args: unknown, hasApiKey: boolean): Promise<RestResult> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) {
    return {
      status: 404,
      body: { error: `Unknown tool '${name}'`, available: TOOLS.map((t) => `/api/${t.name}`) },
    };
  }
  if (tool.requiresKey && !hasApiKey) {
    return {
      status: 401,
      body: {
        error: `'${name}' requires an API key. Include header: X-API-Key: <key> (or Authorization: Bearer <key>)`,
        register: `POST ${HOST}/register with {"email": "you@example.com", "name": "Your Name"}`,
      },
    };
  }
  const parsed = z.object(tool.schema).safeParse(args ?? {});
  if (!parsed.success) {
    return {
      status: 400,
      body: {
        error: "Invalid arguments",
        issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      },
    };
  }
  trackToolCall(name, parsed.data);
  try {
    const result = await tool.fn(normalizeCityArgs(parsed.data));
    recordToolCall(name, result);
    return { status: 200, body: result };
  } catch (err: any) {
    trackError();
    recordToolCall(name, undefined, true);
    return { status: 500, body: { error: err.message } };
  }
}

const MAX_BODY_BYTES = 64 * 1024;

let openApiDoc: object | null = null;

export function buildOpenApiDoc(): object {
  const paths: Record<string, any> = {};
  for (const tool of TOOLS) {
    const schema: any = z.toJSONSchema(z.object(tool.schema));
    delete schema.$schema; // implied by the OpenAPI 3.1 document
    paths[`/api/${tool.name}`] = {
      post: {
        operationId: tool.name,
        summary: tool.title,
        description: tool.description,
        tags: [tool.readOnly ? "routing" : "booking"],
        // security: [] = explicitly public (free tier, rate-limited by IP)
        security: tool.requiresKey ? [{ ApiKeyAuth: [] }] : [],
        requestBody: {
          required: true,
          content: { "application/json": { schema } },
        },
        responses: {
          "200": {
            description: "Tool result — JSON object, shape varies by tool.",
            content: { "application/json": { schema: { type: "object", additionalProperties: true } } },
          },
          "400": { description: "Invalid arguments (body lists the failing fields)." },
          ...(tool.requiresKey ? { "401": { description: "Missing or invalid X-API-Key." } } : {}),
          "429": { description: "Rate limit exceeded. Free tier: 100 requests/day per IP." },
        },
      },
    };
  }
  paths["/register"] = {
    post: {
      operationId: "register",
      summary: "Register for an API key",
      description: "Get an API key. We email a confirmation link to the address; a person opens it and the key is shown once. The key is free for 3 days, 100 live searches a day, then live fares need bought searches (or a submitted trip, which opens 3 more free days).",
      tags: ["auth"],
      security: [],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                email: { type: "string" },
                name: { type: "string" },
              },
              required: ["email"],
            },
          },
        },
      },
      responses: {
        "202": { description: "A confirmation link was emailed. The key is shown once on the page it opens." },
        "200": { description: "API key issued (partner registration with a secret)." },
        "429": { description: "Too many attempts from this address, or too many links to this email today." },
        "503": { description: "Email keys are not open yet." },
        "403": { description: "A wrong partner secret was sent." },
      },
    },
  };
  return {
    openapi: "3.1.0",
    info: {
      title: "AirTreks Routing API",
      version: "1.0.0",
      description:
        "Multi-stop flight API for AI agents — the REST twin of the AirTreks MCP server (https://mcp.airtreks.com/mcp). Plan, validate, and price complex multi-city and round-the-world (RTW) itineraries: alliance feasibility, carrier recommendations, hub connections, fare product matching, and consultant handoff. Built by AirTreks, multi-stop flight specialists since 1987.",
      contact: { name: "AirTreks partnerships", email: "partnerships@airtreks.com", url: "https://airtreks.com" },
      license: { name: "AGPL-3.0-only", identifier: "AGPL-3.0-only" },
    },
    servers: [{ url: HOST }],
    externalDocs: { description: "AirTreks developer docs", url: "https://airtreks.com/developers" },
    components: {
      securitySchemes: {
        ApiKeyAuth: { type: "apiKey", in: "header", name: "X-API-Key" },
      },
    },
    paths,
  };
}

/** Handles GET /openapi.json and POST /api/{tool}. Returns false if the URL is not REST-surface. */
export async function handleRest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname === "/openapi.json") {
    openApiDoc ??= buildOpenApiDoc();
    res.writeHead(200, { "Content-Type": "application/json", ...CORS_HEADERS });
    res.end(JSON.stringify(openApiDoc, null, 2));
    return true;
  }

  if (!url.pathname.startsWith("/api/")) return false;
  const name = url.pathname.slice("/api/".length);

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsFor(name));
    res.end();
    return true;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { "Content-Type": "application/json", ...corsFor(name) });
    res.end(JSON.stringify({ error: "Use POST with a JSON body of tool arguments.", spec: `${HOST}/openapi.json` }));
    return true;
  }

  // Auth + rate limiting — same buckets and limits as the /mcp transport
  const apiKey = apiKeyFromRequest(req.headers as Record<string, unknown>, url);
  const keyRecord = apiKey ? lookupKey(apiKey) : null;
  const ip = (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim()
    || req.socket.remoteAddress || "unknown";
  trackRequest(keyRecord?.email || ip);

  const platform = keyRecord ? null : matchPlatform(ip);
  const bucketKey = keyRecord ? keyRecord.key : platform ? `platform:${platform.name}` : `ip:${ip}`;
  const dailyLimit = keyRecord ? requestLimitFor(keyRecord) : platform ? platform.dailyLimit : 100;
  const rl = checkRateLimit(bucketKey, dailyLimit);

  if (!rl.allowed) {
    trackRateLimitHit();
    res.writeHead(429, { "Content-Type": "application/json", ...corsFor(name), ...getRateLimitHeaders(rl) });
    res.end(JSON.stringify({
      error: "Rate limit exceeded",
      limit: rl.limit,
      resetAt: new Date(rl.resetAt).toISOString(),
      register: keyRecord ? undefined : `POST ${HOST}/register with {"email": "you@example.com", "name": "Your Name"}`,
    }));
    return true;
  }

  // No tool argument set is anywhere near this large (AIR-1311).
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY_BYTES) {
      res.writeHead(413, { "Content-Type": "application/json", ...corsFor(name), ...getRateLimitHeaders(rl) });
      res.end(JSON.stringify({ error: "Request body too large." }));
      req.destroy();
      return true;
    }
  }
  let args: unknown;
  try {
    args = body ? JSON.parse(body) : {};
  } catch {
    res.writeHead(400, { "Content-Type": "application/json", ...corsFor(name), ...getRateLimitHeaders(rl) });
    res.end(JSON.stringify({ error: "Invalid JSON body.", spec: `${HOST}/openapi.json` }));
    return true;
  }

  const result = await runAsCaller(
    bucketKey,
    () => executeRestTool(name, args, !!keyRecord),
    {
      group: callerGroup(keyRecord, matchPlatform(ip)?.name),
      client: `rest:${clientFromUserAgent(req.headers["user-agent"])}`,
      ipHash: hashId(ip),
    },
  );
  res.writeHead(result.status, { "Content-Type": "application/json", ...corsFor(name), ...getRateLimitHeaders(rl) });
  res.end(JSON.stringify(result.body, null, 2));
  return true;
}
