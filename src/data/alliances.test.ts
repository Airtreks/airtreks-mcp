import { test } from "node:test";
import assert from "node:assert/strict";
import { starAlliance, oneworld, excludedCarriers, findCarrier } from "./alliances.js";

// Star Alliance has 25 members. SAS (SK) left on 2024-08-31 for SkyTeam; ITA Airways (AZ) joined on 2026-04-01;
// Asiana (OZ) left after 2026-12-16 (see the test below).
test("Star Alliance roster: 25 members, ITA Airways in, SAS out", () => {
  const codes = starAlliance.carriers.map((c) => c.code);
  assert.equal(codes.length, 25);
  assert.equal(new Set(codes).size, codes.length, "no duplicate codes");
  assert.ok(codes.includes("AZ"));
  assert.ok(!codes.includes("SK"));
  assert.equal(findCarrier("az")?.alliance.name, "Star Alliance");
  assert.equal(findCarrier("SK"), null);
});

// oneworld lists 15 members on oneworld.com/members, Fiji Airways included.
test("oneworld roster: 15 members with Fiji Airways, no duplicates, no LATAM (left 2020)", () => {
  const codes = oneworld.carriers.map((c) => c.code);
  assert.equal(codes.length, 15);
  assert.ok(codes.includes("FJ"));
  assert.equal(findCarrier("fj")?.alliance.name, "oneworld");
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(!codes.includes("LA"));
  assert.ok(excludedCarriers.some((c) => c.code === "LA"));
});

// Asiana leaves Star Alliance at 23:59 KST on 2026-12-16 and merges into Korean Air (SkyTeam).
test("Asiana (OZ) is out of Star Alliance and listed as excluded with the reason", () => {
  assert.ok(!starAlliance.carriers.some((c) => c.code === "OZ"));
  assert.equal(findCarrier("oz"), null);
  const oz = excludedCarriers.find((c) => c.code === "OZ");
  assert.ok(oz, "OZ must be in excludedCarriers so route_validate can say why");
  assert.match(oz.reason, /2026-12-16/);
  assert.match(oz.reason, /Korean Air/);
});
