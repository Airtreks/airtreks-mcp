/**
 * Draws a trip as an SVG that builds itself: each leg is drawn in order and each
 * stop appears as its leg lands. SMIL animation, so it plays in a browser, an
 * <img> tag or a markdown preview with no script. Zero dependencies.
 *
 * There is no basemap: the route is fitted to the frame, with a graticule for
 * scale, so the picture is only ever what the trip is.
 */
export interface DrawStop {
  code: string;
  lat: number;
  lon: number;
  overland: boolean;
}

const W = 1000;
const H = 560;
const PAD = 90;
const SECONDS_PER_LEG = 1.2;

/** Longitudes made continuous along the path, so a trip across the dateline does not wrap the long way. */
function unwrap(lons: number[]): number[] {
  const out: number[] = [];
  lons.forEach((lon, i) => {
    if (i === 0) return out.push(lon);
    let l = lon;
    while (l - out[i - 1] > 180) l -= 360;
    while (l - out[i - 1] < -180) l += 360;
    out.push(l);
  });
  return out;
}

const r1 = (n: number) => Math.round(n * 10) / 10;

export function renderTripSvg(stops: DrawStop[], opts: { animate: boolean }): string {
  const lons = unwrap(stops.map((s) => s.lon));
  const lats = stops.map((s) => s.lat);
  const minLon = Math.min(...lons), maxLon = Math.max(...lons);
  const minLat = Math.min(...lats), maxLat = Math.max(...lats);
  // Equal degrees on both axes, so shapes are not stretched; at least 20 degrees across.
  const span = Math.max(maxLon - minLon, (maxLat - minLat) * (W / H), 20);
  const scale = (W - 2 * PAD) / span;
  const cx = (minLon + maxLon) / 2, cy = (minLat + maxLat) / 2;
  const px = lons.map((l) => r1(W / 2 + (l - cx) * scale));
  const py = lats.map((l) => r1(H / 2 - (l - cy) * scale));

  const a: string[] = [];
  a.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Trip route: ${stops.map((s) => s.code).join(" to ")}">`);
  a.push(`<rect width="${W}" height="${H}" fill="#f6f9fb"/>`);

  // Graticule every 10 or 30 degrees, whichever keeps it quiet.
  const step = span > 120 ? 30 : span > 50 ? 10 : 5;
  for (let lon = Math.ceil((cx - W / 2 / scale) / step) * step; lon <= cx + W / 2 / scale; lon += step) {
    const x = r1(W / 2 + (lon - cx) * scale);
    a.push(`<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="#dbe5ec" stroke-width="1"/>`);
  }
  for (let lat = Math.ceil((cy - H / 2 / scale) / step) * step; lat <= cy + H / 2 / scale; lat += step) {
    const y = r1(H / 2 - (lat - cy) * scale);
    a.push(`<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="#dbe5ec" stroke-width="1"/>`);
  }

  // Legs: a gentle arc, bowed away from the chord.
  for (let i = 1; i < stops.length; i++) {
    const x1 = px[i - 1], y1 = py[i - 1], x2 = px[i], y2 = py[i];
    const dx = x2 - x1, dy = y2 - y1, len = Math.hypot(dx, dy);
    const bow = Math.min(len * 0.18, 60);
    const qx = r1((x1 + x2) / 2 + (dy / (len || 1)) * -bow);
    const qy = r1((y1 + y2) / 2 + (dx / (len || 1)) * bow);
    const t = (i - 1) * SECONDS_PER_LEG;
    const overland = stops[i].overland;
    const common = `d="M${x1} ${y1} Q${qx} ${qy} ${x2} ${y2}" fill="none" stroke="${overland ? "#8a6d3b" : "#d9452f"}" stroke-width="3" stroke-linecap="round"`;
    if (opts.animate) {
      a.push(`<path ${common} pathLength="1" stroke-dasharray="${overland ? "0.012 0.012" : "1 1"}" ${overland ? 'opacity="0"' : 'stroke-dashoffset="1"'}>` +
        (overland
          ? `<animate attributeName="opacity" from="0" to="1" begin="${r1(t)}s" dur="${SECONDS_PER_LEG}s" fill="freeze"/>`
          : `<animate attributeName="stroke-dashoffset" from="1" to="0" begin="${r1(t)}s" dur="${SECONDS_PER_LEG}s" fill="freeze"/>`) +
        `</path>`);
    } else {
      a.push(`<path ${common}${overland ? ' stroke-dasharray="6 6"' : ""}/>`);
    }
  }

  // Stops: each appears when its leg lands.
  stops.forEach((s, i) => {
    const begin = i === 0 ? 0 : i * SECONDS_PER_LEG;
    const label = `<circle cx="${px[i]}" cy="${py[i]}" r="6" fill="#00a2d9" stroke="#fff" stroke-width="2"/>` +
      `<text x="${px[i] + 10}" y="${py[i] - 10}" font-family="system-ui,sans-serif" font-size="15" font-weight="600" fill="#12313f">${s.code}</text>`;
    a.push(opts.animate
      ? `<g opacity="0"><animate attributeName="opacity" from="0" to="1" begin="${r1(begin)}s" dur="0.3s" fill="freeze"/>${label}</g>`
      : `<g>${label}</g>`);
  });

  a.push("</svg>");
  return a.join("\n");
}
