import { test } from "node:test";
import assert from "node:assert/strict";
import { starAlliance, oneworld, excludedCarriers, findCarrier } from "./alliances.js";

// Star Alliance has 26 members. SAS (SK) left on 2024-08-31 for SkyTeam; ITA Airways (AZ) joined on 2026-04-01.
test("Star Alliance roster: 26 members, ITA Airways in, SAS out", () => {
  const codes = starAlliance.carriers.map((c) => c.code);
  assert.equal(codes.length, 26);
  assert.equal(new Set(codes).size, codes.length, "no duplicate codes");
  assert.ok(codes.includes("AZ"));
  assert.ok(!codes.includes("SK"));
  assert.equal(findCarrier("az")?.alliance.name, "Star Alliance");
  assert.equal(findCarrier("SK"), null);
});

test("oneworld roster has no duplicates and does not include LATAM (left 2020)", () => {
  const codes = oneworld.carriers.map((c) => c.code);
  assert.equal(new Set(codes).size, codes.length);
  assert.ok(!codes.includes("LA"));
  assert.ok(excludedCarriers.some((c) => c.code === "LA"));
});
