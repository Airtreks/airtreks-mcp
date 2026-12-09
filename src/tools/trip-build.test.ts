import { test } from "node:test";
import assert from "node:assert/strict";
import { tripBuild } from "./trip-build.js";
import { renderTripSvg } from "../lib/trip-render.js";
import { TRIP_PLANNER_URL } from "../lib/links.js";

test("builds a trip: steps, distances, round trip, link", () => {
  const r: any = tripBuild({ pipe: "LAX | NRT 4n | BKK 3n | ~HAN 2n | SGN | SYD | LAX" });
  assert.equal(r.error, undefined);
  assert.equal(r.route, "LAX -> NRT -> BKK -> HAN -> SGN -> SYD -> LAX");
  assert.equal(r.stops, 7);
  assert.equal(r.flights, 5);
  assert.equal(r.overlandLegs, 1);
  assert.equal(r.isRoundTrip, true);
  assert.equal(r.totalNights, 9);
  assert.equal(r.steps[0].leg, "start");
  assert.equal(r.steps[3].leg, "overland");
  assert.equal(r.steps[6].totalKm, r.totalKm);
  // LAX-NRT is about 8,800 km.
  assert.ok(r.steps[1].legKm > 8500 && r.steps[1].legKm < 9100, String(r.steps[1].legKm));
  assert.equal(r.planYourTrip, `${TRIP_PLANNER_URL}route/LAX-NRT-BKK_HAN-SGN-SYD-LAX`);
});

test("draws an animated SVG by default, a static one on request, none when asked", () => {
  const anim: any = tripBuild({ pipe: "LAX | NRT | LAX" });
  assert.match(anim.svg, /^<svg /);
  assert.match(anim.svg, /<animate /);
  const still: any = tripBuild({ pipe: "LAX | NRT | LAX", render: "static" });
  assert.doesNotMatch(still.svg, /<animate /);
  const none: any = tripBuild({ pipe: "LAX | NRT | LAX", render: "none" });
  assert.equal(none.svg, undefined);
});

test("is strict: one unknown code draws nothing and says which stop", () => {
  const r: any = tripBuild({ pipe: "LAX | ZZZ | NRT" });
  assert.match(r.error, /stop 2 \(ZZZ\)/);
  assert.equal(r.svg, undefined);
});

test("surfaces parse errors", () => {
  assert.match((tripBuild({ pipe: "LAX" }) as any).error, /at least two stops/);
});

test("notes a metro code that was resolved, a very short flight, and a repeated stop", () => {
  const r: any = tripBuild({ pipe: "LAX | TYO | SGN | HAN | HAN" });
  assert.match(r.steps[1].notes[0], /TYO read as NRT/);
  assert.equal(r.steps[3].notes, undefined); // SGN-HAN is ~1,150 km: nothing to say
  assert.match(r.steps[4].notes[0], /Same place/);
  const short: any = tripBuild({ pipe: "LAX | SAN" });
  assert.match(short.steps[1].notes[0], /often easier overland/);
});

test("a trip across the dateline is drawn the short way", () => {
  // SYD (151E) to LAX (-118W) via AKL (175E): unwrapped, no leg spans the whole frame width.
  const svg = renderTripSvg(
    [
      { code: "SYD", lat: -33.9, lon: 151.2, overland: false },
      { code: "AKL", lat: -37, lon: 174.8, overland: false },
      { code: "LAX", lat: 33.9, lon: -118.4, overland: false },
    ],
    { animate: false },
  );
  const xs = [...svg.matchAll(/<circle cx="([\d.-]+)"/g)].map((m) => Number(m[1]));
  assert.equal(xs.length, 3);
  assert.ok(xs.every((x) => x >= 0 && x <= 1000), xs.join(","));
});

test("backtracking and direction come from the same detector plan_route uses", () => {
  const r: any = tripBuild({ pipe: "LAX | NRT | BKK | DEL | LHR | JFK | LAX" });
  assert.equal(r.direction, "westbound");
  assert.equal(r.backtracking, false);
});
