/**
 * Trip-Pipe: the one-line language trip_build reads.
 *
 *   LAX | NRT 4n | BKK 3n | ~HAN 2n | SGN | SYD | LAX
 *
 * Stops are separated by `|` (or a newline). A stop is an IATA code, optionally
 * prefixed `~` for "reached overland, not flown", optionally followed by the
 * nights spent there (`4n`). Metro codes (TYO, LON) resolve to the airport we
 * would ticket through, as everywhere else in the server.
 */
import { normalizeCode } from "../data/city-aliases.js";

export interface PipeStop {
  /** 1-based position in the trip. */
  n: number;
  /** Airport code after metro resolution. */
  code: string;
  /** The code as the caller wrote it, when it was a metro code that got resolved. */
  written?: string;
  /** True when the leg INTO this stop is travelled overland. */
  overland: boolean;
  nights?: number;
}

export type PipeResult = { ok: true; stops: PipeStop[] } | { ok: false; error: string };

const STOP = /^(~)?([A-Za-z]{3})(?:\s+(\d{1,3})\s*n(?:ights?)?)?$/;

export const MAX_STOPS = 14;

export function parseTripPipe(input: string): PipeResult {
  const parts = input.split(/[|\n]/).map((p) => p.trim()).filter((p) => p.length > 0);
  if (parts.length < 2) return { ok: false, error: "A trip needs at least two stops, e.g. 'LAX | NRT | LAX'." };
  if (parts.length > MAX_STOPS) return { ok: false, error: `A trip can have at most ${MAX_STOPS} stops; this one has ${parts.length}.` };

  const stops: PipeStop[] = [];
  for (let i = 0; i < parts.length; i++) {
    const m = STOP.exec(parts[i]);
    if (!m) {
      return { ok: false, error: `Stop ${i + 1} ("${parts[i]}") is not a stop. Write a 3-letter code, optionally '~' before it for overland and '4n' after it for nights: '~HAN 2n'.` };
    }
    if (i === 0 && m[1]) return { ok: false, error: "The first stop has no leg into it, so it cannot be overland ('~')." };
    const written = m[2].toUpperCase();
    const code = normalizeCode(written);
    stops.push({
      n: i + 1,
      code,
      ...(code !== written ? { written } : {}),
      overland: !!m[1],
      ...(m[3] !== undefined ? { nights: Number(m[3]) } : {}),
    });
  }
  return { ok: true, stops };
}

/** TripPlanner deep link: hyphen = flight, underscore = overland. */
export function tripPlannerRoute(stops: PipeStop[]): string {
  return stops.map((s, i) => (i === 0 ? s.code : (s.overland ? "_" : "-") + s.code)).join("");
}
