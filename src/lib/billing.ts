/**
 * Paid searches (AIR-1536).
 *
 * A key owner buys searches on a Stripe-hosted page (a Payment Link), so card
 * data never reaches this server. Stripe then calls POST /stripe/webhook, and
 * this module adds the searches to that key's balance. The spend ledger uses
 * the balance only after the key's free daily allowance is gone.
 *
 * What this module trusts, and why:
 *   - Only events whose signature checks out against STRIPE_WEBHOOK_SECRET.
 *   - The size of a pack comes from `metadata.searches` on the checkout session
 *     when there is one (set through the API), otherwise from the STRIPE_PACKS
 *     environment variable, a JSON map of Payment Link id to searches, for
 *     example {"plink_123":1000}. The dashboard cannot set metadata on a link.
 *   - Which key to credit comes from `client_reference_id`, which is the key's
 *     public id (keyIdOf), never the key itself, so the secret does not end up
 *     in Stripe's logs, receipts or a browser history.
 *
 * No Stripe secret key is used or needed: this only receives events.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readJson, writeJson } from "./store.js";
import { effectiveDailyLimit, listKeys, lookupKey, normalizeEmail, isPlausibleEmail, type ApiKey } from "./api-keys.js";
import { payLinks, type PayLink } from "./pay-links.js";
import { notify, oneLine } from "./notify.js";

const FILE = "balances.json";

/** Largest pack one event may add. A typo in Stripe must not mint a million searches. */
export const MAX_PACK_SEARCHES = 200_000;
/** Processed Stripe event ids kept to ignore redelivery. Stripe retries for about 3 days. */
const MAX_EVENTS_KEPT = 2000;
/** How far a signed timestamp may be from now. Stripe's own libraries use 5 minutes. */
const SIGNATURE_TOLERANCE_SECONDS = 300;

/** Requests a day a key with a balance may make. High, never unlimited. */
export const PAID_DAILY_REQUESTS = 5000;

export type CreditKind = "pack" | "plan" | "renewal";

interface CreditRecord {
  at: string;
  kind: CreditKind;
  searches: number;
  /** What the buyer paid, in the smallest currency unit. No key, email or name is kept here. */
  cents: number;
}

interface BalanceFile {
  /** Searches left per API key. */
  balances: Record<string, number>;
  /** When each key last paid. Used later to decide when a stacked balance may lapse. */
  lastPaidAt: Record<string, string>;
  /** Stripe event ids already applied. */
  events: string[];
  /** Subscriptions we have seen start: Stripe subscription id to the key and the searches added each period. */
  subs: Record<string, { key?: string; email?: string; searches: number }>;
  /** Searches bought by an address that has no key yet. They are added when it confirms its email. */
  pending: Record<string, Array<{ searches: number; at: string }>>;
  /** Recent credits, for the usage dashboard. */
  credits: CreditRecord[];
  /** Searches taken from balances, per UTC day. */
  spentByDay: Record<string, number>;
}

const MAX_CREDITS_KEPT = 2000;
const SPENT_DAYS_KEPT = 120;

function load(): BalanceFile {
  const f = readJson<Partial<BalanceFile>>(FILE, {});
  return {
    balances: f.balances ?? {},
    lastPaidAt: f.lastPaidAt ?? {},
    events: f.events ?? [],
    subs: f.subs ?? {},
    pending: f.pending ?? {},
    credits: f.credits ?? [],
    spentByDay: f.spentByDay ?? {},
  };
}

function save(f: BalanceFile) {
  const days = Object.keys(f.spentByDay).sort().slice(-SPENT_DAYS_KEPT);
  writeJson(FILE, {
    ...f,
    events: f.events.slice(-MAX_EVENTS_KEPT),
    credits: f.credits.slice(-MAX_CREDITS_KEPT),
    spentByDay: Object.fromEntries(days.map((d) => [d, f.spentByDay[d]])),
  });
}

/** A public id for a key: safe to put in a payment link, cannot be turned back into the key. */
export function keyIdOf(key: string): string {
  return "kid_" + createHash("sha256").update("airtreks-key-id|" + key).digest("hex").slice(0, 20);
}

function findKeyById(keyId: string): ApiKey | null {
  if (!/^kid_[0-9a-f]{20}$/.test(keyId)) return null;
  return listKeys().find((k) => k.enabled && keyIdOf(k.key) === keyId) ?? null;
}

export function balanceOf(key: string): number {
  const n = load().balances[key];
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/** Take `units` from a key's balance. Returns false, and takes nothing, if there is not enough. */
export function spendBalance(key: string, units: number): boolean {
  const cost = Math.max(1, Math.trunc(units));
  const f = load();
  const have = f.balances[key] ?? 0;
  if (!Number.isFinite(have) || have < cost) return false;
  f.balances[key] = have - cost;
  const day = new Date().toISOString().slice(0, 10);
  f.spentByDay[day] = (f.spentByDay[day] ?? 0) + cost;
  save(f);
  return true;
}

/** The request limit for a key: a key with paid searches gets the high ceiling, otherwise the tier limit. */
export function requestLimitFor(rec: ApiKey): number {
  return balanceOf(rec.key) > 0 ? Math.max(PAID_DAILY_REQUESTS, effectiveDailyLimit(rec)) : effectiveDailyLimit(rec);
}

// ---------------------------------------------------------------------------
// Stripe signature
// ---------------------------------------------------------------------------

/**
 * Check a `Stripe-Signature` header (`t=<unix>,v1=<hex>[,v1=<hex>]`) against the
 * raw request body. The signed text is `<t>.<body>` with HMAC-SHA256.
 */
export function verifyStripeSignature(
  rawBody: Buffer,
  header: string | undefined,
  secret: string,
  nowMs: number = Date.now(),
): boolean {
  if (!header || !secret) return false;
  let t = "";
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t") t = v;
    else if (k === "v1") v1.push(v);
  }
  if (!/^\d{1,12}$/.test(t) || v1.length === 0) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) return false;

  const expected = createHmac("sha256", secret).update(t + ".").update(rawBody).digest();
  return v1.some((sig) => {
    if (!/^[0-9a-f]{64}$/i.test(sig)) return false;
    return timingSafeEqual(expected, Buffer.from(sig, "hex"));
  });
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

/** Searches in the pack that was bought: session metadata first, then the STRIPE_PACKS map by Payment Link id. */
export function packSearches(session: any, packsEnv: string | undefined = process.env.STRIPE_PACKS): number {
  const fromMeta = session?.metadata?.searches;
  if (fromMeta !== undefined && fromMeta !== null && fromMeta !== "") return Number(fromMeta);
  const link = session?.payment_link;
  if (typeof link !== "string" || !packsEnv) return NaN;
  try {
    const map = JSON.parse(packsEnv);
    return Object.prototype.hasOwnProperty.call(map, link) ? Number(map[link]) : NaN;
  } catch {
    return NaN;
  }
}

const CHECKOUT_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);

const MAX_PENDING_EMAILS = 2000;
const MAX_PENDING_PER_EMAIL = 50;

/** The paying customer's email, as Stripe collected it at checkout (payment links always ask). */
function buyerEmail(obj: any): string {
  const raw = obj?.customer_details?.email ?? obj?.customer_email ?? "";
  const e = typeof raw === "string" ? normalizeEmail(raw) : "";
  return e && isPlausibleEmail(e) ? e : "";
}

/** The key that belongs to a confirmed email address, if it has one. */
function findKeyByEmail(email: string): ApiKey | null {
  if (!email) return null;
  return listKeys().find((k) => k.enabled && k.tier !== "internal" && normalizeEmail(k.email) === email) ?? null;
}

/** Record a sale in the numbers the dashboard reads. */
function recordSale(f: BalanceFile, searches: number, kind: CreditKind, cents: number, nowMs: number, buyer: string = "") {
  const paid = Number.isFinite(cents) && cents > 0 ? Math.trunc(cents) : 0;
  f.credits.push({ at: new Date(nowMs).toISOString(), kind, searches, cents: paid });
  const what = kind === "pack" ? "Pack sold" : kind === "plan" ? "Plan started" : "Plan renewed";
  notify(what + ": " + searches.toLocaleString("en-US") + " searches, $" + (paid / 100).toFixed(2) + (buyer ? " (" + oneLine(buyer, 120) + ")" : ""));
}

/** Add a credit to a key. The caller has already checked the key and the size. */
function applyCredit(f: BalanceFile, key: string, searches: number, kind: CreditKind, cents: number, nowMs: number) {
  f.balances[key] = (f.balances[key] ?? 0) + searches;
  f.lastPaidAt[key] = new Date(nowMs).toISOString();
  recordSale(f, searches, kind, cents, nowMs, lookupKey(key)?.email ?? "");
}

/** The buyer has no key yet: hold the searches under their email until they confirm it. False if the holding list is full. */
function holdForEmail(f: BalanceFile, email: string, searches: number, kind: CreditKind, cents: number, nowMs: number): boolean {
  const list = f.pending[email] ?? [];
  if (!f.pending[email] && Object.keys(f.pending).length >= MAX_PENDING_EMAILS) return false;
  if (list.length >= MAX_PENDING_PER_EMAIL) return false;
  list.push({ searches, at: new Date(nowMs).toISOString() });
  f.pending[email] = list;
  recordSale(f, searches, kind, cents, nowMs, email + ", no key yet");
  return true;
}

/**
 * A person who bought searches before they had a key gets them when their email is confirmed.
 * Returns how many searches were added to the key.
 */
export function claimPendingCredits(key: ApiKey, nowMs: number = Date.now()): number {
  const f = load();
  const email = normalizeEmail(key.email);
  const items = f.pending[email];
  if (!items?.length) return 0;
  const total = items.reduce((n, i) => n + i.searches, 0);
  f.balances[key.key] = (f.balances[key.key] ?? 0) + total;
  f.lastPaidAt[key.key] = new Date(nowMs).toISOString();
  delete f.pending[email];
  save(f);
  console.log(JSON.stringify({ evt: "pending_claimed", searches: total }));
  return total;
}

const validPack = (n: number) => Number.isInteger(n) && n >= 1 && n <= MAX_PACK_SEARCHES;

/** The Stripe subscription an invoice belongs to. The id moved between API versions, so look in both places. */
function invoiceSubscription(inv: any): string | null {
  const id = inv?.subscription ?? inv?.parent?.subscription_details?.subscription;
  return typeof id === "string" && id ? id : null;
}

/**
 * Handle one webhook delivery. Any verified event gets a 200 so Stripe stops
 * retrying, including ones we ignore; only a bad signature or a missing secret
 * is refused. A credit is applied once per Stripe event id.
 */
export function handleStripeWebhook(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string | undefined,
  nowMs: number = Date.now(),
): WebhookResult {
  if (!secret) return { status: 503, body: { error: "Payments are not set up on this server." } };
  if (!verifyStripeSignature(rawBody, signatureHeader, secret, nowMs)) {
    return { status: 400, body: { error: "Bad signature." } };
  }

  let event: any;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    return { status: 400, body: { error: "Bad JSON." } };
  }
  if (!event || typeof event.id !== "string" || typeof event.type !== "string") {
    return { status: 400, body: { error: "Not a Stripe event." } };
  }
  if (event.type === "invoice.paid") return handleInvoicePaid(event, nowMs);
  if (!CHECKOUT_EVENTS.has(event.type)) return { status: 200, body: { received: true, ignored: event.type } };

  const session = event.data?.object ?? {};
  if (session.payment_status !== "paid") {
    // An unpaid session (a delayed bank payment, say) is credited when async_payment_succeeded arrives.
    return { status: 200, body: { received: true, ignored: "not paid yet" } };
  }

  const f = load();
  if (f.events.includes(event.id)) return { status: 200, body: { received: true, duplicate: true } };

  const searches = packSearches(session);
  // Which key: the public id on the link if it has one, otherwise the key that belongs to the email the buyer
  // paid with. A buyer with no key yet has their searches held until they confirm that email.
  const email = buyerEmail(session);
  const rec = (typeof session.client_reference_id === "string" ? findKeyById(session.client_reference_id) : null) ?? findKeyByEmail(email);
  if (!validPack(searches) || (!rec && !email)) {
    // Paid but cannot be applied (unknown key, no pack size). Say so in the log so a person can fix it by hand;
    // answer 200 because retrying the same event will not make it work.
    // The link id is logged so a person can add it to STRIPE_PACKS and credit the buyer by hand.
    console.log(JSON.stringify({ evt: "payment_unapplied", event: event.id, haveKey: !!rec, searches: Number.isFinite(searches) ? searches : null, paymentLink: typeof session.payment_link === "string" ? session.payment_link : null }));
    f.events.push(event.id);
    save(f);
    return { status: 200, body: { received: true, applied: false } };
  }

  // A subscription link: this first payment adds one period. Remember which key and size the subscription
  // is for, because later renewals arrive as invoices that name only the subscription.
  const isPlan = session.mode === "subscription" && typeof session.subscription === "string";
  if (isPlan) f.subs[session.subscription] = { ...(rec ? { key: rec.key } : {}), ...(email ? { email } : {}), searches };
  const kind: CreditKind = isPlan ? "plan" : "pack";
  if (rec) {
    applyCredit(f, rec.key, searches, kind, Number(session.amount_total), nowMs);
  } else if (!holdForEmail(f, email, searches, kind, Number(session.amount_total), nowMs)) {
    console.log(JSON.stringify({ evt: "payment_unapplied", event: event.id, reason: "holding list full", searches }));
    f.events.push(event.id);
    save(f);
    return { status: 200, body: { received: true, applied: false } };
  }
  f.events.push(event.id);
  save(f);
  console.log(JSON.stringify({ evt: "payment_applied", event: event.id, kind, searches, held: !rec }));
  return { status: 200, body: { received: true, applied: true, ...(rec ? {} : { held: true }) } };
}

/**
 * A subscription renewed. The first invoice of a subscription is already credited by its checkout
 * session, so only renewals (billing_reason "subscription_cycle") add searches here.
 */
function handleInvoicePaid(event: any, nowMs: number): WebhookResult {
  const inv = event.data?.object ?? {};
  if (inv.billing_reason !== "subscription_cycle") {
    return { status: 200, body: { received: true, ignored: "not a renewal" } };
  }
  const f = load();
  if (f.events.includes(event.id)) return { status: 200, body: { received: true, duplicate: true } };

  const subId = invoiceSubscription(inv);
  const sub = subId ? f.subs[subId] : undefined;
  const paidCents = Number(inv.amount_paid);
  // The subscription's key, or if that key is gone or never existed, the key that belongs to its email.
  const subEmail = sub?.email ?? "";
  const rec = (sub?.key ? listKeys().find((k) => k.enabled && k.key === sub.key) : undefined) ?? findKeyByEmail(subEmail) ?? undefined;
  if (!sub || !validPack(sub.searches) || !(paidCents > 0) || (!rec && !subEmail)) {
    console.log(JSON.stringify({ evt: "renewal_unapplied", event: event.id, subscription: subId, known: !!sub, keyEnabled: !!rec, paidCents: Number.isFinite(paidCents) ? paidCents : null }));
    f.events.push(event.id);
    save(f);
    return { status: 200, body: { received: true, applied: false } };
  }
  if (rec) applyCredit(f, rec.key, sub.searches, "renewal", paidCents, nowMs);
  else holdForEmail(f, subEmail, sub.searches, "renewal", paidCents, nowMs);
  f.events.push(event.id);
  save(f);
  console.log(JSON.stringify({ evt: "payment_applied", event: event.id, kind: "renewal", searches: sub.searches, held: !rec }));
  return { status: 200, body: { received: true, applied: true } };
}

// ---------------------------------------------------------------------------
// Numbers for the dashboard
// ---------------------------------------------------------------------------

/** Sales and balances, with no key, email or name in it. */
export function getBillingStats() {
  const f = load();
  const byDay = new Map<string, { date: string; packs: number; plans: number; renewals: number; searchesSold: number; cents: number }>();
  for (const c of f.credits) {
    const date = c.at.slice(0, 10);
    const d = byDay.get(date) ?? { date, packs: 0, plans: 0, renewals: 0, searchesSold: 0, cents: 0 };
    if (c.kind === "pack") d.packs++;
    else if (c.kind === "plan") d.plans++;
    else d.renewals++;
    d.searchesSold += c.searches;
    d.cents += c.cents;
    byDay.set(date, d);
  }
  // Revoked keys no longer hold searches anyone can use.
  const enabled = new Set(listKeys().filter((k) => k.enabled).map((k) => k.key));
  const balances = Object.entries(f.balances).filter(([k, n]) => enabled.has(k) && Number.isFinite(n) && n > 0).map(([, n]) => n);
  return {
    days: Array.from(byDay.values()).sort((a, b) => b.date.localeCompare(a.date)),
    searchesSpentByDay: f.spentByDay,
    outstandingSearches: balances.reduce((a, b) => a + b, 0),
    keysWithBalance: balances.length,
    subscriptions: Object.keys(f.subs).length,
    /** Searches paid for by people who have not confirmed an email yet, and how many people. */
    pendingSearches: Object.values(f.pending).flat().reduce((n, i) => n + i.searches, 0),
    pendingBuyers: Object.keys(f.pending).length,
  };
}

// ---------------------------------------------------------------------------
// What a key owner sees
// ---------------------------------------------------------------------------

/** A key's balance and the links to add to it. Each link carries the key's public id, never the key. */
export function balanceView(
  key: string,
  payLink: string | undefined = process.env.PAY_LINK_URL,
  links: PayLink[] = payLinks(),
) {
  const rec = lookupKey(key);
  if (!rec) return null;
  const keyId = keyIdOf(rec.key);
  const forKey = (url: string) =>
    `${url}${url.includes("?") ? "&" : "?"}client_reference_id=${keyId}`;
  const options = links.map((l) => ({ label: l.label, url: forKey(l.url) }));
  const canBuy = options.length > 0 || !!payLink;
  return {
    searches: balanceOf(rec.key),
    keyId,
    buy: payLink ? forKey(payLink) : undefined,
    options,
    note: canBuy
      ? "Open one of the links to buy searches for this key. They are added within a minute of paying and stay on the key. All sales are final."
      : "Buying is not open yet. Email partnerships@airtreks.com to add searches to this key.",
  };
}

/** Test seam. */
export function _resetBillingForTests() {
  writeJson(FILE, { balances: {}, lastPaidAt: {}, events: [], subs: {}, pending: {}, credits: [], spentByDay: {} });
}
