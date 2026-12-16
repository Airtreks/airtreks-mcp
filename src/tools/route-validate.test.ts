import { test } from "node:test";
import assert from "node:assert/strict";
import { routeValidate } from "./route-validate.js";

// Asiana leaves Star Alliance after 2026-12-16 (merges into Korean Air, SkyTeam).
test("a route that uses Asiana is refused with the reason", () => {
  const result = routeValidate({ cities: ["LAX", "ICN", "BKK", "LAX"], carriers: ["OZ", "OZ", "UA"], alliance: "star" });
  assert.equal(result.isValid, false);
  assert.ok(result.errors.some((e) => e.startsWith("OZ (Asiana):") && e.includes("2026-12-16") && e.includes("Korean Air")), result.errors.join(" | "));
});

test("the same route on a Star carrier is not refused for its carrier", () => {
  const result = routeValidate({ cities: ["LAX", "ICN", "BKK", "LAX"], carriers: ["UA", "NH", "TG"], alliance: "star" });
  assert.ok(!result.errors.some((e) => /Asiana|OZ/.test(e)), result.errors.join(" | "));
});
