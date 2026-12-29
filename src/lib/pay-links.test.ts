import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PAY_LINKS, payLinks } from "./pay-links.js";

/** Cents per search a label implies: the first number is the searches, the dollar amount is the price. */
function centsPerSearch(label: string): number {
  const searches = Number(label.match(/^([\d,]+) searches/)![1].replace(/,/g, ""));
  const dollars = Number(label.match(/\$([\d,]+(?:\.\d+)?)/)![1].replace(/,/g, ""));
  return (dollars / searches) * 100;
}
const round = (n: number) => Math.round(n * 100) / 100;

const group = (word: RegExp) => DEFAULT_PAY_LINKS.filter((l) => word.test(l.label));

test("nine links: three packs, three monthly plans, three annual plans", () => {
  assert.equal(DEFAULT_PAY_LINKS.length, 9);
  assert.equal(group(/one time/).length, 3);
  assert.equal(group(/ a month$/).length, 3);
  assert.equal(group(/a year,/).length, 3);
  assert.equal(new Set(DEFAULT_PAY_LINKS.map((l) => l.url)).size, 9, "no link is listed twice");
});

test("packs cost 2.9, 2.75 and 2.5 cents a search", () => {
  assert.deepEqual(group(/one time/).map((l) => round(centsPerSearch(l.label))), [2.9, 2.75, 2.5]);
});

test("monthly plans cost the pack price and add a 10 percent bonus", () => {
  const monthly = group(/ a month$/);
  assert.deepEqual(monthly.map((l) => l.label.match(/^([\d,]+) searches a month/)![1]), ["1,100", "5,500", "22,000"]);
  for (const l of monthly) assert.match(l.label, /10% bonus/);
  const packPrices = group(/one time/).map((l) => l.label.match(/\$([\d,.]+)/)![1]);
  assert.deepEqual(monthly.map((l) => l.label.match(/\$([\d,.]+) a month/)![1]), packPrices);
});

test("annual plans cost 2.1, 2.0 and 1.9 cents a search", () => {
  assert.deepEqual(group(/a year,/).map((l) => round(centsPerSearch(l.label))), [2.1, 2, 1.9]);
});

test("the bigger the package, the lower the cost per search, in every kind", () => {
  for (const g of [group(/one time/), group(/ a month$/), group(/a year,/)]) {
    const per = g.map((l) => centsPerSearch(l.label));
    for (let i = 1; i < per.length; i++) assert.ok(per[i] < per[i - 1], g[i].label);
  }
});

test("a bigger kind is never dearer per search: annual beats monthly beats the pack at the same size", () => {
  const packs = group(/one time/).map((l) => centsPerSearch(l.label));
  const monthly = group(/ a month$/).map((l) => centsPerSearch(l.label));
  const annual = group(/a year,/).map((l) => centsPerSearch(l.label));
  for (let i = 0; i < 3; i++) {
    assert.ok(monthly[i] < packs[i], "monthly with its bonus is cheaper than the pack");
    assert.ok(annual[i] < monthly[i], "annual is cheaper than monthly");
  }
});

test("no search is sold below 1.9 cents, nearly double the 1 cent it costs us", () => {
  const lowest = Math.min(...DEFAULT_PAY_LINKS.map((l) => centsPerSearch(l.label)));
  assert.ok(lowest >= 1.9 - 1e-9, String(lowest));
});

test("every link is a live Stripe payment link", () => {
  for (const l of DEFAULT_PAY_LINKS) assert.match(l.url, /^https:\/\/buy\.stripe\.com\/[A-Za-z0-9]+$/);
  assert.deepEqual(payLinks(undefined), DEFAULT_PAY_LINKS);
});
