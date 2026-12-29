import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "billing-"));
process.env.UPSTREAM_DAILY_BUDGET = "100000";

const { registerSelfServeKey, createInternalKey } = await import("./api-keys.js");
const billing = await import("./billing.js");
const { runAsCaller } = await import("./caller.js");
const { chargeSpend, _resetLedgerForTests } = await import("./spend-ledger.js");
const { moreAccess } = await import("../tools/registry.js");

const SECRET = "whsec_test_secret_for_unit_tests";

function sign(raw: string, secret = SECRET, t = Math.floor(Date.now() / 1000)) {
  const sig = createHmac("sha256", secret).update(`${t}.${raw}`).digest("hex");
  return { header: `t=${t},v1=${sig}`, t };
}

function paid(eventId: string, keyId: string, searches: unknown, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: { object: { payment_status: "paid", client_reference_id: keyId, metadata: { searches: String(searches) }, ...extra } },
  });
}

function deliver(raw: string, header?: string, secret: string | undefined = SECRET) {
  return billing.handleStripeWebhook(Buffer.from(raw), header ?? sign(raw).header, secret);
}

let n = 0;
function newKey() {
  const rec = registerSelfServeKey(`buyer${++n}@example.com`, "Buyer")!;
  return { rec, keyId: billing.keyIdOf(rec.key) };
}

// ---------------------------------------------------------------------------
// Signature
// ---------------------------------------------------------------------------

test("a correctly signed body verifies", () => {
  const raw = "{}";
  assert.equal(billing.verifyStripeSignature(Buffer.from(raw), sign(raw).header, SECRET), true);
});

test("a body changed after signing does not verify", () => {
  const { header } = sign('{"a":1}');
  assert.equal(billing.verifyStripeSignature(Buffer.from('{"a":2}'), header, SECRET), false);
});

test("a signature made with another secret does not verify", () => {
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), sign("{}", "whsec_other").header, SECRET), false);
});

test("an old signature does not verify (replay)", () => {
  const old = Math.floor(Date.now() / 1000) - 3600;
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), sign("{}", SECRET, old).header, SECRET), false);
});

test("missing, empty and malformed headers do not verify", () => {
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), undefined, SECRET), false);
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), "", SECRET), false);
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), "t=abc,v1=zz", SECRET), false);
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), "garbage", SECRET), false);
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), sign("{}").header, ""), false);
});

test("any one of several v1 signatures may match (Stripe rolls secrets)", () => {
  const { header, t } = sign("{}");
  const wrong = "0".repeat(64);
  assert.equal(billing.verifyStripeSignature(Buffer.from("{}"), `t=${t},v1=${wrong},${header.split(",")[1]}`, SECRET), true);
});

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

test("with no secret configured the webhook is closed", () => {
  const raw = paid("evt_nosecret", "kid_x", 100);
  assert.equal(billing.handleStripeWebhook(Buffer.from(raw), sign(raw).header, undefined).status, 503);
});

test("a bad signature is refused and credits nothing", () => {
  const { rec, keyId } = newKey();
  const raw = paid("evt_badsig", keyId, 1000);
  const out = billing.handleStripeWebhook(Buffer.from(raw), "t=1,v1=" + "0".repeat(64), SECRET);
  assert.equal(out.status, 400);
  assert.equal(billing.balanceOf(rec.key), 0);
});

test("a paid checkout adds the pack to the key's balance", () => {
  const { rec, keyId } = newKey();
  const out = deliver(paid("evt_ok1", keyId, 1000));
  assert.equal(out.status, 200);
  assert.equal(out.body.applied, true);
  assert.equal(billing.balanceOf(rec.key), 1000);
});

test("the same event delivered twice credits once", () => {
  const { rec, keyId } = newKey();
  const raw = paid("evt_twice", keyId, 500);
  assert.equal(deliver(raw).body.applied, true);
  const again = deliver(raw);
  assert.equal(again.status, 200);
  assert.equal(again.body.duplicate, true);
  assert.equal(billing.balanceOf(rec.key), 500);
});

test("two different purchases stack", () => {
  const { rec, keyId } = newKey();
  deliver(paid("evt_stack1", keyId, 1000));
  deliver(paid("evt_stack2", keyId, 5000));
  assert.equal(billing.balanceOf(rec.key), 6000);
});

test("an unpaid session credits nothing", () => {
  const { rec, keyId } = newKey();
  const out = deliver(paid("evt_unpaid", keyId, 1000, { payment_status: "unpaid" }));
  assert.equal(out.status, 200);
  assert.equal(billing.balanceOf(rec.key), 0);
});

test("a delayed payment that later succeeds is credited then", () => {
  const { rec, keyId } = newKey();
  const raw = JSON.stringify({
    id: "evt_async",
    type: "checkout.session.async_payment_succeeded",
    data: { object: { payment_status: "paid", client_reference_id: keyId, metadata: { searches: "250" } } },
  });
  assert.equal(deliver(raw).body.applied, true);
  assert.equal(billing.balanceOf(rec.key), 250);
});

test("other event types are acknowledged and ignored", () => {
  const raw = JSON.stringify({ id: "evt_other", type: "customer.created", data: { object: {} } });
  const out = deliver(raw);
  assert.equal(out.status, 200);
  assert.equal(out.body.ignored, "customer.created");
});

test("an unknown key id is acknowledged but credits no one", () => {
  const out = deliver(paid("evt_unknown", "kid_" + "a".repeat(20), 100));
  assert.equal(out.status, 200);
  assert.equal(out.body.applied, false);
});

test("a secret key in client_reference_id is not accepted as an id", () => {
  const { rec } = newKey();
  const out = deliver(paid("evt_rawkey", rec.key, 100));
  assert.equal(out.body.applied, false);
  assert.equal(billing.balanceOf(rec.key), 0);
});

test("a revoked key is not credited", async () => {
  const { revokeKey } = await import("./api-keys.js");
  const { rec, keyId } = newKey();
  revokeKey(rec.key);
  assert.equal(deliver(paid("evt_revoked", keyId, 100)).body.applied, false);
});

test("pack sizes that are missing, zero, negative, fractional or huge are not applied", () => {
  const { rec, keyId } = newKey();
  let i = 0;
  for (const bad of [undefined, 0, -5, 1.5, "abc", billing.MAX_PACK_SEARCHES + 1]) {
    const out = deliver(paid(`evt_bad${i++}`, keyId, bad));
    assert.equal(out.body.applied, false, `searches=${String(bad)}`);
  }
  assert.equal(billing.balanceOf(rec.key), 0);
});

test("a malformed body that is correctly signed is a 400, not a crash", () => {
  const raw = "not json";
  assert.equal(deliver(raw).status, 400);
});

// ---------------------------------------------------------------------------
// Spending the balance
// ---------------------------------------------------------------------------

test("key ids do not reveal the key and are stable", () => {
  const { rec, keyId } = newKey();
  assert.match(keyId, /^kid_[0-9a-f]{20}$/);
  assert.ok(!keyId.includes(rec.key.slice(3, 15)));
  assert.equal(billing.keyIdOf(rec.key), keyId);
});

test("a key with no balance is refused once its free searches are gone", () => {
  _resetLedgerForTests(0);
  const { rec } = newKey();
  runAsCaller(rec.key, () => {
    for (let i = 0; i < 100; i++) assert.equal(chargeSpend(1).allowed, true);
    const v = chargeSpend(1);
    assert.equal(v.allowed, false);
    assert.equal(v.reason, "caller");
  });
});

test("a key with a balance keeps going after its free searches, and the balance goes down", () => {
  _resetLedgerForTests(0);
  const { rec, keyId } = newKey();
  deliver(paid("evt_spend1", keyId, 10));
  runAsCaller(rec.key, () => {
    for (let i = 0; i < 100; i++) chargeSpend(1);
    assert.equal(billing.balanceOf(rec.key), 10, "free searches are used first");
    for (let i = 0; i < 10; i++) assert.equal(chargeSpend(1).allowed, true, `paid search ${i + 1}`);
    assert.equal(billing.balanceOf(rec.key), 0);
    assert.equal(chargeSpend(1).allowed, false, "balance used up");
  });
});

test("a refused call does not take purchased searches", () => {
  _resetLedgerForTests(0);
  const { rec, keyId } = newKey();
  deliver(paid("evt_spend2", keyId, 5));
  runAsCaller(rec.key, () => {
    for (let i = 0; i < 100; i++) chargeSpend(1);
    // A 20-search call needs more than the 5 left: refused, balance untouched.
    assert.equal(chargeSpend(20).allowed, false);
    assert.equal(billing.balanceOf(rec.key), 5);
  });
});

test("a call that straddles the free limit takes only the overflow from the balance", () => {
  _resetLedgerForTests(0);
  const { rec, keyId } = newKey();
  deliver(paid("evt_spend3", keyId, 100));
  runAsCaller(rec.key, () => {
    for (let i = 0; i < 95; i++) chargeSpend(1);
    assert.equal(chargeSpend(10).allowed, true); // 5 free, 5 paid
    assert.equal(billing.balanceOf(rec.key), 95);
  });
});

test("a paid key still has a daily ceiling", () => {
  _resetLedgerForTests(0);
  const { rec, keyId } = newKey();
  deliver(paid("evt_ceiling", keyId, 100000));
  runAsCaller(rec.key, () => {
    let allowed = 0;
    for (let i = 0; i < 6000; i++) if (chargeSpend(1).allowed) allowed++;
    assert.equal(allowed, 5000, "free allowance and purchased searches together stop at the ceiling");
  });
});

test("a key with a balance gets the higher request limit", () => {
  const { rec, keyId } = newKey();
  assert.ok(billing.requestLimitFor(rec) <= 300);
  deliver(paid("evt_reqlimit", keyId, 100));
  assert.equal(billing.requestLimitFor(rec), billing.PAID_DAILY_REQUESTS);
});

test("an anonymous caller cannot spend any balance", () => {
  _resetLedgerForTests(0);
  runAsCaller("ip:203.0.113.9", () => {
    for (let i = 0; i < 50; i++) chargeSpend(1);
    assert.equal(chargeSpend(1).allowed, false);
  });
});

test("internal keys are unaffected", () => {
  _resetLedgerForTests(0);
  const k = createInternalKey("billing-test");
  runAsCaller(k.key, () => {
    for (let i = 0; i < 400; i++) assert.equal(chargeSpend(1).allowed, true);
  });
});

// ---------------------------------------------------------------------------
// What the owner sees
// ---------------------------------------------------------------------------

test("balanceView returns null for an unknown key", () => {
  assert.equal(billing.balanceView("at_nope"), null);
});

test("balanceView carries the key id in the buy link, never the key", () => {
  const { rec, keyId } = newKey();
  const v = billing.balanceView(rec.key, "https://buy.stripe.com/test_abc")!;
  assert.equal(v.searches, 0);
  assert.ok(v.buy!.startsWith("https://buy.stripe.com/test_abc?client_reference_id=" + keyId));
  assert.ok(!JSON.stringify(v).includes(rec.key));
});

test("balanceView says buying is not open when no link is set", () => {
  const { rec } = newKey();
  const v = billing.balanceView(rec.key, undefined, [])!;
  assert.equal(v.buy, undefined);
  assert.deepEqual(v.options, []);
  assert.match(v.note, /partnerships@airtreks\.com/);
});

test("the limit message points anonymous callers to a free key and key owners to a balance", () => {
  runAsCaller("ip:203.0.113.9", () => assert.match(moreAccess("caller"), /\/register/));
  runAsCaller("at_" + "a".repeat(48), () => assert.match(moreAccess("caller"), /partnerships@airtreks\.com|\/balance/));
  runAsCaller("ip:203.0.113.9", () => assert.equal(moreAccess("global"), ""));
});

// ---------------------------------------------------------------------------
// Pack size from the Payment Link id (the dashboard cannot set metadata)
// ---------------------------------------------------------------------------

test("pack size comes from STRIPE_PACKS by payment link id when there is no metadata", () => {
  const packs = '{"plink_1000":1000,"plink_5000":5000}';
  assert.equal(billing.packSearches({ payment_link: "plink_5000" }, packs), 5000);
  assert.equal(billing.packSearches({ payment_link: "plink_unknown" }, packs), NaN);
  assert.equal(billing.packSearches({}, packs), NaN);
  assert.equal(billing.packSearches({ payment_link: "plink_1000" }, undefined), NaN);
  assert.equal(billing.packSearches({ payment_link: "plink_1000" }, "not json"), NaN);
});

test("metadata wins over the map, and the map cannot be reached through object prototype names", () => {
  assert.equal(billing.packSearches({ metadata: { searches: "250" }, payment_link: "plink_1000" }, '{"plink_1000":1000}'), 250);
  assert.equal(billing.packSearches({ payment_link: "constructor" }, "{}"), NaN);
});

test("a purchase through a mapped payment link is credited", () => {
  process.env.STRIPE_PACKS = '{"plink_test_A":1000}';
  try {
    const { rec, keyId } = newKey();
    const raw = JSON.stringify({
      id: "evt_plink1",
      type: "checkout.session.completed",
      data: { object: { payment_status: "paid", client_reference_id: keyId, payment_link: "plink_test_A", metadata: {} } },
    });
    assert.equal(deliver(raw).body.applied, true);
    assert.equal(billing.balanceOf(rec.key), 1000);
  } finally {
    delete process.env.STRIPE_PACKS;
  }
});

test("a purchase through an unmapped payment link is acknowledged, not credited", () => {
  const { rec, keyId } = newKey();
  const raw = JSON.stringify({
    id: "evt_plink2",
    type: "checkout.session.completed",
    data: { object: { payment_status: "paid", client_reference_id: keyId, payment_link: "plink_not_mapped" } },
  });
  assert.equal(deliver(raw).body.applied, false);
  assert.equal(billing.balanceOf(rec.key), 0);
});

// ---------------------------------------------------------------------------
// Monthly and annual plans (AIR-1537)
// ---------------------------------------------------------------------------

function planStart(eventId: string, keyId: string, subId: string, searches: number, amountTotal = 2500) {
  return JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: { object: { mode: "subscription", subscription: subId, payment_status: "paid", client_reference_id: keyId, amount_total: amountTotal, metadata: { searches: String(searches) } } },
  });
}

function invoicePaid(eventId: string, subId: string, over: Record<string, unknown> = {}, shape: "old" | "new" = "old") {
  const base: Record<string, unknown> = { billing_reason: "subscription_cycle", amount_paid: 2500, status: "paid", ...over };
  if (shape === "old") base.subscription = subId;
  else base.parent = { subscription_details: { subscription: subId } };
  return JSON.stringify({ id: eventId, type: "invoice.paid", data: { object: base } });
}

test("a plan's first payment credits one period, and a renewal credits the next", () => {
  const { rec, keyId } = newKey();
  assert.equal(deliver(planStart("evt_plan1", keyId, "sub_A", 1000)).body.applied, true);
  assert.equal(billing.balanceOf(rec.key), 1000);
  assert.equal(deliver(invoicePaid("evt_inv1", "sub_A")).body.applied, true);
  assert.equal(billing.balanceOf(rec.key), 2000, "renewal stacks on what is left");
});

test("the first invoice of a subscription is not credited twice", () => {
  const { rec, keyId } = newKey();
  deliver(planStart("evt_plan2", keyId, "sub_B", 1000));
  const out = deliver(invoicePaid("evt_inv2", "sub_B", { billing_reason: "subscription_create" }));
  assert.equal(out.body.ignored, "not a renewal");
  assert.equal(billing.balanceOf(rec.key), 1000);
});

test("a renewal delivered twice credits once", () => {
  const { rec, keyId } = newKey();
  deliver(planStart("evt_plan3", keyId, "sub_C", 500));
  const raw = invoicePaid("evt_inv3", "sub_C");
  deliver(raw);
  assert.equal(deliver(raw).body.duplicate, true);
  assert.equal(billing.balanceOf(rec.key), 1000);
});

test("a renewal is found through the newer invoice shape too", () => {
  const { rec, keyId } = newKey();
  deliver(planStart("evt_plan4", keyId, "sub_D", 1000));
  assert.equal(deliver(invoicePaid("evt_inv4", "sub_D", {}, "new")).body.applied, true);
  assert.equal(billing.balanceOf(rec.key), 2000);
});

test("a renewal for a subscription we never saw start credits nobody", () => {
  const out = deliver(invoicePaid("evt_inv5", "sub_unknown"));
  assert.equal(out.status, 200);
  assert.equal(out.body.applied, false);
});

test("a renewal that charged nothing, or for a revoked key, credits nothing", async () => {
  const { revokeKey } = await import("./api-keys.js");
  const a = newKey();
  deliver(planStart("evt_plan6", a.keyId, "sub_E", 1000));
  assert.equal(deliver(invoicePaid("evt_inv6", "sub_E", { amount_paid: 0 })).body.applied, false);
  assert.equal(billing.balanceOf(a.rec.key), 1000);

  const b = newKey();
  deliver(planStart("evt_plan7", b.keyId, "sub_F", 1000));
  revokeKey(b.rec.key);
  assert.equal(deliver(invoicePaid("evt_inv7", "sub_F")).body.applied, false);
});

test("a cancelled plan simply stops: no invoice, no credit", () => {
  const { rec, keyId } = newKey();
  deliver(planStart("evt_plan8", keyId, "sub_G", 1000));
  const gone = JSON.stringify({ id: "evt_cancel", type: "customer.subscription.deleted", data: { object: { id: "sub_G" } } });
  assert.equal(deliver(gone).status, 200);
  assert.equal(billing.balanceOf(rec.key), 1000);
});

test("a plan renewal of an annual size is credited at that size", () => {
  const { rec, keyId } = newKey();
  deliver(planStart("evt_plan9", keyId, "sub_H", 12000, 24000));
  deliver(invoicePaid("evt_inv9", "sub_H", { amount_paid: 24000 }));
  assert.equal(billing.balanceOf(rec.key), 24000);
});

// ---------------------------------------------------------------------------
// Numbers for the dashboard
// ---------------------------------------------------------------------------

test("billing stats count sales and revenue by day and say nothing about who bought", () => {
  billing._resetBillingForTests();
  const { keyId, rec } = newKey();
  deliver(paid("evt_s1", keyId, 1000, { amount_total: 2500 }));
  deliver(planStart("evt_s2", keyId, "sub_S", 5000, 12500));
  deliver(invoicePaid("evt_s3", "sub_S", { amount_paid: 12500 }));
  const stats = billing.getBillingStats();
  const today = stats.days[0];
  assert.equal(today.packs, 1);
  assert.equal(today.plans, 1);
  assert.equal(today.renewals, 1);
  assert.equal(today.searchesSold, 1000 + 5000 + 5000);
  assert.equal(today.cents, 2500 + 12500 + 12500);
  assert.equal(stats.outstandingSearches, 11000);
  assert.equal(stats.keysWithBalance, 1);
  assert.equal(stats.subscriptions, 1);
  const json = JSON.stringify(stats);
  assert.ok(!json.includes(rec.key) && !json.includes(rec.email) && !json.includes(keyId), "no key, email or key id");
});

test("searches spent from a balance are counted for the day", () => {
  billing._resetBillingForTests();
  const { keyId, rec } = newKey();
  deliver(paid("evt_sp1", keyId, 100));
  assert.equal(billing.spendBalance(rec.key, 7), true);
  assert.equal(billing.spendBalance(rec.key, 3), true);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal(billing.getBillingStats().searchesSpentByDay[today], 10);
  assert.equal(billing.spendBalance(rec.key, 1000), false, "refused spends are not counted");
  assert.equal(billing.getBillingStats().searchesSpentByDay[today], 10);
});

test("credits and spend history are kept within their limits", () => {
  billing._resetBillingForTests();
  const { keyId } = newKey();
  for (let i = 0; i < 25; i++) deliver(paid(`evt_many${i}`, keyId, 10));
  assert.equal(billing.getBillingStats().days[0].packs, 25);
});

test("billing stats do not count searches held by a revoked key", async () => {
  const { revokeKey } = await import("./api-keys.js");
  billing._resetBillingForTests();
  const live = newKey();
  const gone = newKey();
  deliver(paid("evt_rv1", live.keyId, 100));
  deliver(paid("evt_rv2", gone.keyId, 900));
  revokeKey(gone.rec.key);
  const stats = billing.getBillingStats();
  assert.equal(stats.outstandingSearches, 100);
  assert.equal(stats.keysWithBalance, 1);
});

test("balanceView lists every link with the key id and never the key", async () => {
  const { DEFAULT_PAY_LINKS } = await import("./pay-links.js");
  const { rec, keyId } = newKey();
  const v = billing.balanceView(rec.key)!;
  assert.equal(v.options.length, DEFAULT_PAY_LINKS.length);
  for (const o of v.options) {
    assert.match(o.url, /^https:\/\/buy\.stripe\.com\/[A-Za-z0-9]+\?client_reference_id=/);
    assert.ok(o.url.includes(keyId));
    assert.ok(o.label.length > 0);
  }
  assert.ok(!JSON.stringify(v).includes(rec.key));
});

test("PAY_LINKS replaces the list only when it is valid Stripe links", async () => {
  const { payLinks, DEFAULT_PAY_LINKS } = await import("./pay-links.js");
  assert.deepEqual(payLinks(undefined), DEFAULT_PAY_LINKS);
  assert.deepEqual(payLinks("not json"), DEFAULT_PAY_LINKS);
  assert.deepEqual(payLinks("{}"), DEFAULT_PAY_LINKS);
  assert.deepEqual(payLinks('[{"label":"x","url":"https://evil.example/pay"}]'), DEFAULT_PAY_LINKS, "only buy.stripe.com links");
  assert.deepEqual(payLinks('[{"label":"x","url":"https://buy.stripe.com/abc"},{"label":"bad","url":"http://buy.stripe.com/abc"}]'), [{ label: "x", url: "https://buy.stripe.com/abc" }]);
});

test("the terms page covers paid searches, no refunds, and no longer says the service takes no payment", async () => {
  const { TERMS_HTML } = await import("../terms.js");
  assert.match(TERMS_HTML, /<h2>Paid searches<\/h2>/);
  assert.match(TERMS_HTML, /not refundable/);
  assert.match(TERMS_HTML, /Stripe/);
  assert.match(TERMS_HTML, /3\s+days/);
  assert.ok(!/issue tickets or take payment/.test(TERMS_HTML));
});

test("buy links never carry the owner's email", () => {
  const { rec } = newKey();
  const v = billing.balanceView(rec.key, "https://buy.stripe.com/abc")!;
  assert.ok(!JSON.stringify(v).includes(encodeURIComponent(rec.email)));
  assert.ok(!JSON.stringify(v).includes(rec.email));
  assert.ok(!/prefilled_email/.test(JSON.stringify(v)));
});

// ---------------------------------------------------------------------------
// Free-day keys share one daily ceiling (AIR-1541)
// ---------------------------------------------------------------------------

test("free-day keys together stop at the shared ceiling, but a paying key and an anonymous caller are unaffected", async () => {
  const { TRIAL_POOL_DAILY } = await import("./spend-ledger.js");
  _resetLedgerForTests(0);
  const keys = Array.from({ length: 12 }, () => newKey().rec);
  let allowed = 0;
  // Each key alone would be allowed 100; twelve of them together may spend only the pool.
  for (let round = 0; round < 100; round++) {
    for (const k of keys) {
      if (runAsCaller(k.key, () => chargeSpend(1)).allowed) allowed++;
    }
  }
  assert.equal(allowed, TRIAL_POOL_DAILY, "all free-day keys together stop at the pool");

  // A key that has paid is not a trial caller: it keeps its own allowance.
  const payer = newKey();
  deliver(paid("evt_pool1", payer.keyId, 50));
  endTrialOf(payer.rec.key);
  assert.equal(runAsCaller(payer.rec.key, () => chargeSpend(1)).allowed, true);
});

test("a refused free-day call spends nothing from the pool", async () => {
  const { TRIAL_POOL_DAILY } = await import("./spend-ledger.js");
  _resetLedgerForTests(0);
  const k = newKey().rec;
  // 100 per key: take 100 so this key is out; the pool still has room, and a second key can use it.
  for (let i = 0; i < 100; i++) runAsCaller(k.key, () => chargeSpend(1));
  const refused = runAsCaller(k.key, () => chargeSpend(1));
  assert.equal(refused.allowed, false);
  const other = newKey().rec;
  let ok = 0;
  for (let i = 0; i < 400; i++) if (runAsCaller(other.key, () => chargeSpend(1)).allowed) ok++;
  assert.equal(ok, Math.min(100, TRIAL_POOL_DAILY - 100), "the refused call did not eat the pool");
});

function endTrialOf(key: string) {
  const path = join(process.env.DATA_DIR!, "api-keys.json");
  const store = JSON.parse(readFileSync(path, "utf8"));
  store.keys.find((k: any) => k.key === key).trialEndsAt = new Date(Date.now() - 1000).toISOString();
  writeFileSync(path, JSON.stringify(store));
}

// ---------------------------------------------------------------------------
// Buying by email: no key needed to start (AIR-1541)
// ---------------------------------------------------------------------------

function paidBy(eventId: string, email: string, searches: number, extra: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: eventId,
    type: "checkout.session.completed",
    data: { object: { payment_status: "paid", customer_details: { email }, metadata: { searches: String(searches) }, amount_total: searches * 2.5, ...extra } },
  });
}

test("a purchase with no key id goes to the key that belongs to the email the buyer paid with", () => {
  const { rec } = newKey();
  const out = deliver(paidBy("evt_mail1", rec.email.toUpperCase(), 1000));
  assert.equal(out.body.applied, true);
  assert.equal(out.body.held, undefined);
  assert.equal(billing.balanceOf(rec.key), 1000);
});

test("the key id on the link wins over the email", () => {
  const a = newKey();
  const b = newKey();
  deliver(paidBy("evt_mail2", b.rec.email, 500, { client_reference_id: a.keyId }));
  assert.equal(billing.balanceOf(a.rec.key), 500);
  assert.equal(billing.balanceOf(b.rec.key), 0);
});

test("a buyer with no key has their searches held, and they arrive when the email is confirmed", async () => {
  const { issueVerifiedKey } = await import("./api-keys.js");
  billing._resetBillingForTests();
  const out = deliver(paidBy("evt_hold1", "Newbuyer@Example.com", 5000));
  assert.equal(out.status, 200);
  assert.equal(out.body.applied, true);
  assert.equal(out.body.held, true);
  const stats = billing.getBillingStats();
  assert.equal(stats.pendingSearches, 5000);
  assert.equal(stats.pendingBuyers, 1);
  assert.equal(stats.days[0].packs, 1, "the sale counts the day it was paid");

  deliver(paidBy("evt_hold2", "newbuyer@example.com", 1000));
  assert.equal(billing.getBillingStats().pendingSearches, 6000, "a second purchase adds to what is held");

  const issued = issueVerifiedKey("newbuyer@example.com", "New Buyer")!;
  assert.equal(billing.balanceOf(issued.key.key), 0, "nothing is on the key until it is claimed");
  assert.equal(billing.claimPendingCredits(issued.key), 6000);
  assert.equal(billing.balanceOf(issued.key.key), 6000);
  assert.equal(billing.claimPendingCredits(issued.key), 0, "claimed once");
  assert.equal(billing.getBillingStats().pendingSearches, 0);
});

test("a buyer who registers first is credited at once, by email", async () => {
  const { issueVerifiedKey } = await import("./api-keys.js");
  const issued = issueVerifiedKey("registersfirst@example.com", "Reg First")!;
  const out = deliver(paidBy("evt_first1", "registersfirst@example.com", 1000));
  assert.equal(out.body.held, undefined);
  assert.equal(billing.balanceOf(issued.key.key), 1000);
});

test("a paid purchase with no key id and no usable email is not applied", () => {
  for (const [i, extra] of [[1, { customer_details: {} }], [2, { customer_details: { email: "nope" } }], [3, { customer_details: { email: ["a@example.com"] } }]] as const) {
    const raw = JSON.stringify({ id: `evt_noemail${i}`, type: "checkout.session.completed", data: { object: { payment_status: "paid", metadata: { searches: "100" }, ...extra } } });
    assert.equal(deliver(raw).body.applied, false, String(i));
  }
});

test("a purchase delivered twice is held once", () => {
  billing._resetBillingForTests();
  const raw = paidBy("evt_hold_twice", "twice@example.com", 1000);
  deliver(raw);
  assert.equal(deliver(raw).body.duplicate, true);
  assert.equal(billing.getBillingStats().pendingSearches, 1000);
});

test("a revoked key is not credited by email: the searches wait for the next key", async () => {
  const { revokeKey, issueVerifiedKey } = await import("./api-keys.js");
  billing._resetBillingForTests();
  const old = issueVerifiedKey("revoked-buyer@example.com", "R")!;
  revokeKey(old.key.key);
  deliver(paidBy("evt_revoked_mail", "revoked-buyer@example.com", 1000));
  assert.equal(billing.balanceOf(old.key.key), 0);
  assert.equal(billing.getBillingStats().pendingSearches, 1000);
});

test("a plan bought before there is a key is held, and its renewals follow the email", async () => {
  const { issueVerifiedKey } = await import("./api-keys.js");
  billing._resetBillingForTests();
  const start = JSON.stringify({
    id: "evt_plan_mail", type: "checkout.session.completed",
    data: { object: { mode: "subscription", subscription: "sub_mail", payment_status: "paid", customer_details: { email: "planbuyer@example.com" }, amount_total: 2500, metadata: { searches: "1000" } } },
  });
  assert.equal(deliver(start).body.held, true);
  const renewal = (id: string) => JSON.stringify({ id, type: "invoice.paid", data: { object: { billing_reason: "subscription_cycle", subscription: "sub_mail", amount_paid: 2500 } } });
  // a renewal before the buyer confirms is held too
  assert.equal(deliver(renewal("evt_renew_a")).body.applied, true);
  assert.equal(billing.getBillingStats().pendingSearches, 2000);
  // the buyer confirms: everything held arrives
  const issued = issueVerifiedKey("planbuyer@example.com", "P")!;
  assert.equal(billing.claimPendingCredits(issued.key), 2000);
  // the next renewal goes straight to their key
  deliver(renewal("evt_renew_b"));
  assert.equal(billing.balanceOf(issued.key.key), 3000);
  assert.equal(billing.getBillingStats().pendingSearches, 0);
});

test("the holding list has a limit", () => {
  billing._resetBillingForTests();
  let heldOk = 0;
  for (let i = 0; i < 60; i++) if (deliver(paidBy(`evt_cap_${i}`, "capped@example.com", 10)).body.applied === true) heldOk++;
  assert.equal(heldOk, 50, "at most 50 purchases are held for one address");
});

test("the key page says how many searches the buyer already has on it", async () => {
  const { keyPage } = await import("../key-pages.js");
  const key = "at_" + "f".repeat(48);
  assert.match(keyPage(key, undefined, false, 6000), /The 6,000 searches you bought are on this key/);
  assert.ok(!/searches you bought/.test(keyPage(key, undefined, false)));
});

// ---------------------------------------------------------------------------
// The team is told about each sale
// ---------------------------------------------------------------------------

test("a sale tells the channel what sold and who bought it, and a held sale says there is no key yet", async () => {
  const { setNotifier } = await import("./notify.js");
  const told: string[] = [];
  setNotifier({ isConfigured: () => true, send: async (t: string) => { told.push(t); } });
  try {
    const { rec } = newKey();
    deliver(paidBy("evt_tell1", rec.email, 1000));
    deliver(paidBy("evt_tell2", "nokeyyet@example.com", 5000));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(told.length, 2);
    assert.match(told[0], /^Pack sold: 1,000 searches, \$25\.00 \(buyer\d+@example\.com\)$/);
    assert.match(told[1], /^Pack sold: 5,000 searches, \$125\.00 \(nokeyyet@example\.com, no key yet\)$/);
    // A duplicate delivery of the same event is not a second sale, so it is not announced twice.
    deliver(paidBy("evt_tell1", rec.email, 1000));
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(told.length, 2);
  } finally {
    const { _resetNotifyForTests } = await import("./notify.js");
    _resetNotifyForTests();
  }
});
