// Pure helpers, shared by the page and the tests.
export function metres(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2
    + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return 12_742_000 * Math.asin(Math.sqrt(a));
}

export function distanceText(m) {
  const ft = m * 3.28084;
  if (ft < 1000) return `${Math.max(10, Math.round(ft / 10) * 10)} ft`;
  return `${(m / 1609.344).toFixed(1)} mi`;
}

/** Streets don't run straight, so pad the straight-line distance by 25%. */
export const walkMinutes = (m) => Math.max(1, Math.round((m * 1.25) / 80));

export function nearby(stops, origin, radius, max = 40) {
  return stops
    .map((s) => ({ ...s, dist: metres(origin.lat, origin.lon, s.lat, s.lon) }))
    .sort((a, b) => a.dist - b.dist)
    .filter((s) => s.dist <= radius)
    .slice(0, max);
}

/** Drop departed vehicles so the countdown stays right between refreshes. */
export const upcoming = (lines, now) => (lines ?? [])
  .map((l) => ({ ...l, times: l.times.filter((x) => x.t > now - 30_000) }))
  .filter((l) => l.times.length)
  .sort((a, b) => a.times[0].t - b.times[0].t);

export function sortStops(stops, by) {
  const soonest = (s) => s.lines[0]?.times[0].t ?? Infinity;
  const name = (a, b) => a.name.localeCompare(b.name, 'en', { numeric: true });
  const cmp = {
    distance: (a, b) => a.dist - b.dist,
    soonest: (a, b) => (soonest(a) === soonest(b) ? a.dist - b.dist : soonest(a) - soonest(b)),
    name: (a, b) => name(a, b) || a.dist - b.dist,
  }[by];
  return [...stops].sort(cmp);
}

const words = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ')
  .filter((w) => w && !['and', 'at', 'st', 'street', 'ave', 'avenue'].includes(w));

export function searchStops(stops, query, limit = 6) {
  const q = words(query);
  if (!q.length) return [];
  const seen = new Set(), out = [];
  for (const s of stops) {
    const have = words(s.name);
    if (!(s.code === query.trim() || q.every((w) => have.some((h) => h.startsWith(w))))) continue;
    if (seen.has(s.name)) continue;
    seen.add(s.name);
    out.push(s);
    if (out.length === limit) break;
  }
  return out;
}
