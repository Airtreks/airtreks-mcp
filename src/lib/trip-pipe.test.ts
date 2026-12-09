import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTripPipe, tripPlannerRoute } from "./trip-pipe.js";

test("parses stops, nights and overland legs", () => {
  const r = parseTripPipe("LAX | nrt 4n | ~HAN 2 nights | SGN");
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.deepEqual(r.stops.map((s) => [s.code, s.overland, s.nights]), [
    ["LAX", false, undefined], ["NRT", false, 4], ["HAN", true, 2], ["SGN", false, undefined],
  ]);
});

test("resolves metro codes and remembers what was written", () => {
  const r = parseTripPipe("LAX | TYO | LAX");
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.stops[1].code, "NRT");
  assert.equal(r.stops[1].written, "TYO");
});

test("accepts newlines as separators", () => {
  const r = parseTripPipe("LAX\nNRT\nLAX");
  assert.ok(r.ok);
});

test("rejects a one-stop trip, junk, an overland start and too many stops", () => {
  assert.equal(parseTripPipe("LAX").ok, false);
  const junk = parseTripPipe("LAX | N1RT");
  assert.equal(junk.ok, false);
  if (!junk.ok) assert.match(junk.error, /Stop 2/);
  assert.equal(parseTripPipe("~LAX | NRT").ok, false);
  assert.equal(parseTripPipe(Array(15).fill("LAX").join("|")).ok, false);
});

test("builds the TripPlanner link: hyphen flies, underscore is overland", () => {
  const r = parseTripPipe("LAX | AKL | ~CHC | SYD");
  assert.ok(r.ok);
  if (r.ok) assert.equal(tripPlannerRoute(r.stops), "LAX-AKL_CHC-SYD");
});
