import { z } from "zod";
import { parseTripPipe, tripPlannerRoute, MAX_STOPS } from "../lib/trip-pipe.js";
import { renderTripSvg } from "../lib/trip-render.js";
import { AIRPORT_COORDS } from "../data/airport-coords.js";
import { detectDirection } from "./plan-route.js";
import { TRIP_PLANNER_URL } from "../lib/links.js";

export const tripBuildSchema = {
  pipe: z
    .string()
    .max(600)
    .describe(
      "The trip as a Trip-Pipe line: stops separated by '|'. A stop is a 3-letter code, '~' before it if you get there overland, nights after it. " +
        `Example: 'LAX | NRT 4n | BKK 3n | ~HAN 2n | SGN | SYD | LAX'. Up to ${MAX_STOPS} stops.`,
    ),
  render: z
    .enum(["animated", "static", "none"])
    .optional()
    .describe("'animated' (default) returns an SVG that draws the trip leg by leg; 'static' the finished map; 'none' skips the picture."),
};

/** Great-circle distance in km. */
function haversineKm(a: [number, number], b: [number, number]): number {
  const rad = Math.PI / 180;
  const dLat = (b[0] - a[0]) * rad, dLon = (b[1] - a[1]) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

export function tripBuild(args: { pipe: string; render?: "animated" | "static" | "none" }) {
  const parsed = parseTripPipe(args.pipe);
  if (!parsed.ok) return { error: parsed.error };

  // Strict, like a compiler: one unknown code and nothing is drawn.
  const unknown = parsed.stops.filter((s) => !AIRPORT_COORDS[s.code]);
  if (unknown.length > 0) {
    return { error: `Unknown airport code at stop ${unknown.map((s) => `${s.n} (${s.written ?? s.code})`).join(", ")}. Use 3-letter IATA airport or metro codes.` };
  }

  let totalKm = 0;
  let totalNights = 0;
  const steps = parsed.stops.map((s, i) => {
    const here = AIRPORT_COORDS[s.code];
    const legKm = i === 0 ? 0 : Math.round(haversineKm(AIRPORT_COORDS[parsed.stops[i - 1].code], here));
    totalKm += legKm;
    totalNights += s.nights ?? 0;
    const notes: string[] = [];
    if (s.written) notes.push(`${s.written} read as ${s.code}, the airport we ticket through.`);
    if (i > 0 && parsed.stops[i - 1].code === s.code) notes.push("Same place as the stop before it.");
    if (i > 0 && !s.overland && legKm > 0 && legKm < 250) notes.push(`A ${legKm} km flight; this is often easier overland (put '~' before ${s.code}).`);
    if (i > 0 && s.overland && legKm > 1500) notes.push(`${legKm} km is a long way overland.`);
    return {
      n: s.n,
      code: s.code,
      leg: i === 0 ? "start" : s.overland ? "overland" : "flight",
      ...(i > 0 ? { legKm } : {}),
      totalKm,
      ...(s.nights !== undefined ? { nights: s.nights } : {}),
      ...(notes.length ? { notes } : {}),
    };
  });

  const codes = parsed.stops.map((s) => s.code);
  const { direction, backtracking } = detectDirection(codes);
  const mode = args.render ?? "animated";

  return {
    route: codes.join(" -> "),
    stops: codes.length,
    flights: parsed.stops.filter((s) => s.n > 1 && !s.overland).length,
    overlandLegs: parsed.stops.filter((s) => s.overland).length,
    totalKm,
    ...(totalNights > 0 ? { totalNights } : {}),
    isRoundTrip: codes[0] === codes[codes.length - 1],
    direction,
    backtracking,
    steps,
    ...(mode === "none"
      ? {}
      : {
          svg: renderTripSvg(
            parsed.stops.map((s) => ({ code: s.code, lat: AIRPORT_COORDS[s.code][0], lon: AIRPORT_COORDS[s.code][1], overland: s.overland })),
            { animate: mode === "animated" },
          ),
        }),
    planYourTrip: `${TRIP_PLANNER_URL}route/${tripPlannerRoute(parsed.stops)}`,
    next: "route_estimate gives a price range for these cities; trip_idea_create hands the trip to AirTreks.",
  };
}
