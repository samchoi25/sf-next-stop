// Draws every stop and line as one fixed SVG image, from SFMTA's stop and route
// shapes over the city's street centrelines (public domain, data.sf.gov).
import { rows } from './gtfs.js';

const STREETS = 'https://data.sf.gov/resource/3psu-pn9h.json?$select=line&$where=active=true&$limit=50000';
export const WIDTH = 1200;
const PAD = 26;

export async function downloadStreets() {
  const res = await fetch(STREETS, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`Street download failed: HTTP ${res.status}`);
  return (await res.json()).flatMap((r) => (r.line?.type === 'MultiLineString' ? r.line.coordinates : r.line ? [r.line.coordinates] : []));
}

/** Each route's most used shape per direction and headsign, as [lon, lat] lists. */
export async function routeShapes(zip) {
  const uses = new Map(), points = new Map();
  for await (const g of rows(zip, 'trips.txt')) {
    const line = `${g('route_id')}|${g('direction_id')}|${g('trip_headsign')}`, shape = g('shape_id');
    if (!uses.has(line)) uses.set(line, new Map());
    uses.get(line).set(shape, (uses.get(line).get(shape) ?? 0) + 1);
  }
  const wanted = new Map();
  for (const [line, shapes] of uses) {
    const [best] = [...shapes].sort((a, b) => b[1] - a[1])[0];
    wanted.set(best, line.split('|')[0]);
  }
  for await (const g of rows(zip, 'shapes.txt')) {
    const id = g('shape_id');
    if (!wanted.has(id)) continue;
    if (!points.has(id)) points.set(id, []);
    points.get(id).push([Number(g('shape_pt_sequence')), Number(g('shape_pt_lon')), Number(g('shape_pt_lat'))]);
  }
  return [...points].map(([id, p]) => ({ route: wanted.get(id), points: p.sort((a, b) => a[0] - b[0]).map((x) => [x[1], x[2]]) }));
}

/** Straight-line projection; the page uses `frame` to place the "you are here" pin. */
export function projection(stops) {
  const lats = stops.map((s) => s[2]), lons = stops.map((s) => s[3]);
  const north = Math.max(...lats), south = Math.min(...lats), west = Math.min(...lons), east = Math.max(...lons);
  const squash = Math.cos((((north + south) / 2) * Math.PI) / 180);
  const k = (WIDTH - 2 * PAD) / ((east - west) * squash);
  const height = Math.round((north - south) * k + 2 * PAD);
  return {
    height,
    xy: (lon, lat) => [PAD + (lon - west) * squash * k, PAD + (north - lat) * k],
    frame: { west: west - PAD / (squash * k), north: north + PAD / k, perLon: (squash * k) / WIDTH, perLat: k / height, width: WIDTH, height },
  };
}

/** Douglas-Peucker: drop points that don't change the line by more than `tol`. */
export function simplify(pts, tol) {
  if (pts.length < 3) return pts;
  const [ax, ay] = pts[0], [bx, by] = pts.at(-1), len = Math.hypot(bx - ax, by - ay);
  let far = 0, at = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const [x, y] = pts[i];
    const d = len ? Math.abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / len : Math.hypot(x - ax, y - ay);
    if (d > far) { far = d; at = i; }
  }
  return far <= tol ? [pts[0], pts.at(-1)] : [...simplify(pts.slice(0, at + 1), tol).slice(0, -1), ...simplify(pts.slice(at), tol)];
}

const n = (v) => String(Math.round(v * 10) / 10);
const path = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${n(x)} ${n(y)}`).join('');
const esc = (s) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

export function drawMap(tt, shapes, streets) {
  const { height, xy } = projection(tt.stops);
  const inside = ([x, y]) => x > -20 && x < WIDTH + 20 && y > -20 && y < height + 20;
  const roads = streets.map((l) => simplify(l.map(([lon, lat]) => xy(lon, lat)), 0.4)).filter((l) => l.some(inside));

  // Rail and cable cars go on top, then rapid buses, then the rest.
  const rank = (r) => (tt.routes[r].type !== 3 ? 2 : /R$|X$/.test(r) ? 1 : 0);
  const lines = shapes.filter((s) => tt.routes[s.route])
    .map((s) => ({ route: s.route, pts: simplify(s.points.map(([lon, lat]) => xy(lon, lat)), 0.5) }))
    .sort((a, b) => rank(a.route) - rank(b.route));

  // One badge per route (two for long ones), at the first spot along it that is free.
  const taken = [], badges = [];
  const longest = new Map();
  const length = (pts) => pts.slice(1).reduce((s, p, i) => s + Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1]), 0);
  for (const l of lines) if (length(l.pts) > (longest.get(l.route)?.len ?? 0)) longest.set(l.route, { len: length(l.pts), pts: l.pts });
  const along = (pts, d) => {
    for (let i = 1; i < pts.length; i++) {
      const s = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      if (d <= s && s) return [pts[i - 1][0] + ((pts[i][0] - pts[i - 1][0]) * d) / s, pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * d) / s];
      d -= s;
    }
    return pts.at(-1);
  };
  for (const [route, { len, pts }] of [...longest].sort((a, b) => a[1].len - b[1].len)) {
    const { name, color, text } = tt.routes[route];
    if (/OWL$|BUS$/.test(name)) continue; // night and substitute buses follow lines already labelled
    const w = 9 + name.length * 7.2, h = 15;
    for (const start of len > 500 ? [0, 0.6] : [0]) {
      for (let f = start; f <= 1; f += 0.02) {
        const [x, y] = along(pts, len * f);
        const cx = Math.min(WIDTH - w / 2 - 2, Math.max(w / 2 + 2, x)), cy = Math.min(height - h / 2 - 2, Math.max(h / 2 + 2, y));
        if (taken.some((t) => Math.abs(t[0] - cx) < (t[2] + w) / 2 + 2 && Math.abs(t[1] - cy) < h + 2)) continue;
        taken.push([cx, cy, w]);
        badges.push(`<rect x="${n(cx - w / 2)}" y="${n(cy - h / 2)}" width="${n(w)}" height="${h}" rx="4" fill="#${color}" class="b"/><text x="${n(cx)}" y="${n(cy + 4)}" fill="#${text}">${esc(name)}</text>`);
        break;
      }
    }
  }

  const width = (r) => [2, 2.6, 4][rank(r)];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}">
<style>.bg{fill:#f3f5f4}.r{stroke:#d5dcda}.b{stroke:#f3f5f4}.s{stroke:#172124}.i{stroke:#fff}path{fill:none;stroke-linecap:round;stroke-linejoin:round}text{font:700 11.5px Avenir Next,Segoe UI,Roboto,sans-serif;text-anchor:middle}@media(prefers-color-scheme:dark){.bg{fill:#12191b}.r{stroke:#2a373a}.b{stroke:#12191b}.s{stroke:#e9efed}.i{stroke:#12191b}}</style>
<rect class="bg" width="100%" height="100%"/>
<path class="r" stroke-width=".9" d="${roads.map(path).join('')}"/>
${lines.map((l) => `<path stroke="#${tt.routes[l.route].color}" stroke-width="${width(l.route)}" d="${path(l.pts)}"/>`).join('\n')}
<path class="s" stroke-width="3.6" d="${tt.stops.map((s) => `M${xy(s[3], s[2]).map(n).join(' ')}h0`).join('')}"/>
<path class="i" stroke-width="1.7" d="${tt.stops.map((s) => `M${xy(s[3], s[2]).map(n).join(' ')}h0`).join('')}"/>
${badges.join('')}
</svg>`;
}

export async function buildMap(zip, tt) {
  const [streets, shapes] = await Promise.all([downloadStreets(), routeShapes(zip)]);
  return { svg: drawMap(tt, shapes, streets), frame: projection(tt.stops).frame };
}
