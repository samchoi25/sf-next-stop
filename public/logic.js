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
  const cmp = {
    distance: (a, b) => a.dist - b.dist,
    soonest: (a, b) => (soonest(a) === soonest(b) ? a.dist - b.dist : soonest(a) - soonest(b)),
  }[by];
  return [...stops].sort(cmp);
}

/**
 * Nearest first, only the stops that are the closest for some line and direction
 * with something due, each with just those lines.
 */
export function closestStops(stops) {
  const seen = new Set();
  return sortStops(stops, 'distance').map((s) => ({ ...s, lines: s.lines.filter((l) => {
    const k = `${l.route}|${l.dir}`;
    return !seen.has(k) && seen.add(k);
  }) })).filter((s) => s.lines.length);
}

/** The same, one entry per line and direction: by line, inbound before outbound. */
export function closestByLine(stops, nameOf) {
  const name = (s) => nameOf(s.lines[0].route);
  return closestStops(stops).flatMap((s) => s.lines.map((line) => ({ ...s, lines: [line] }))).sort((a, b) => name(a).localeCompare(name(b), 'en', { numeric: true }) || b.lines[0].dir - a.lines[0].dir);
}

/** Those entries as cards, one a line: [[route, entries]]. */
export function lineCards(list) {
  const cards = new Map();
  for (const s of list) cards.set(s.lines[0].route, [...(cards.get(s.lines[0].route) ?? []), s]);
  return [...cards];
}

/**
 * The stops worth asking about for those views: the nearest ones, plus the closest
 * stop on every other line in range. `serves` lists the lines each stop is on.
 */
export function stopsForLines(stops, origin, radius) {
  const inRange = nearby(stops, origin, radius, Infinity), seen = new Set();
  return inRange.filter((s, i) => {
    const fresh = s.serves.filter((k) => !seen.has(k));
    fresh.forEach((k) => seen.add(k));
    return i < 40 || fresh.length;
  });
}

/**
 * Walking directions in either maps app, plus an embeddable map when there's a key.
 * From a searched address we pass the start; from GPS the app uses its own, fresher fix.
 */
export function walkingUrls(origin, stop, key) {
  const from = `${origin.lat.toFixed(5)},${origin.lon.toFixed(5)}`, to = `${stop.lat},${stop.lon}`;
  const searched = Boolean(origin.label);
  return {
    apple: `https://maps.apple.com/?${new URLSearchParams({ ...(searched && { saddr: from }), daddr: to, dirflg: 'w' })}`,
    google: `https://www.google.com/maps/dir/?${new URLSearchParams({ api: '1', travelmode: 'walking', ...(searched && { origin: from }), destination: to })}`,
    embed: key ? `https://www.google.com/maps/embed/v1/directions?${new URLSearchParams({ key, origin: from, destination: to, mode: 'walking', units: 'imperial' })}` : null,
  };
}

/** Where a place falls on the map image, in the image's own units. */
export const onMap = (frame, { lat, lon }) => ({
  x: (lon - frame.west) * frame.perLon * frame.width,
  y: (frame.north - lat) * frame.perLat * frame.height,
});

/**
 * The part of the map to show in a w by h pixel box: everything within `radius`
 * metres, but never so close that it loses its surroundings.
 */
export function mapCrop(frame, origin, radius, w, h, maxScale = 1.7) {
  const c = onMap(frame, origin);
  if (!(c.x >= 0 && c.y >= 0 && c.x <= frame.width && c.y <= frame.height)) return null;
  const units = (radius / 111_195) * frame.perLat * frame.height; // metres -> degrees -> units
  const scale = Math.min(maxScale, Math.min(w, h) / (2 * units * 1.12));
  const round = (n) => Math.round(n * 10) / 10;
  return { x: round(c.x - w / scale / 2), y: round(c.y - h / scale / 2), w: round(w / scale), h: round(h / scale) };
}

/**
 * Zooms a map view { x, y, w, h } by `factor`, keeping the point at (fx, fy), as
 * fractions of the view, where it is. Width stays between `min` and `max`.
 */
export function zoomView(v, factor, fx, fy, min, max) {
  const w = Math.min(max, Math.max(min, v.w / factor)), h = v.h * (w / v.w);
  return { x: v.x + fx * (v.w - w), y: v.y + fy * (v.h - h), w, h };
}

/** The stop meant by a tap on the map: the nearest one within a fingertip. */
export function tappedStop(stops, gapTo) {
  let best = null, gap = 22;
  for (const s of stops) { const d = gapTo(s); if (d <= gap) { best = s; gap = d; } }
  return best;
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

/** Stops and places in one list. A corner that is also a stop's name is listed once. */
export function mergeMatches(query, stops, places) {
  const key = (name) => words(name).sort().join(' ');
  const named = new Set(stops.map((s) => key(s.name)));
  const extra = places.filter((p) => p.kind !== 'Corner' || !named.has(key(p.name)));
  const near = stops.map(({ name, lat, lon }) => ({ kind: 'Stop', name, lat, lon }));
  // "2300 mission" is an address; "24th & church" is more likely a stop
  return /^\s*\d+\s+\S/.test(query) ? [...extra, ...near.slice(0, 2)] : [...near.slice(0, extra.length ? 4 : 6), ...extra.slice(0, 4)];
}

/** "O'SHAUGHNESSY-18TH ST" -> "O'Shaughnessy-18th St" */
export const lineName = (s) => s.toLowerCase()
  .replace(/(^|[\s\-(']|\bmc)([a-z])/g, (_, a, b) => a + b.toUpperCase())
  .replace(/\bmc(?=[A-Z])/g, 'Mc').replace(/\bBart\b/g, 'BART');

/** Lines sorted the way people look for them, in named groups. */
export function groupLines(lines) {
  const groups = { 'Metro and streetcars': [], 'Cable cars': [], 'Rapid and express buses': [], Buses: [], 'Night and substitute buses': [] };
  const of = (l) => (l.type === 0 ? 'Metro and streetcars' : l.type === 5 ? 'Cable cars'
    : /OWL|BUS/.test(`${l.name} ${l.long}`) ? 'Night and substitute buses' : /\d[A-Z]+$/.test(l.name) ? 'Rapid and express buses' : 'Buses');
  for (const l of lines) groups[of(l)].push(l);
  for (const g of Object.values(groups)) g.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
  return Object.entries(groups).filter(([, g]) => g.length);
}

/** A line at a stop, as favorites and open rows are keyed. A stop alone is just its code. */
export const lineKey = (code, line) => `${code}|${line.route}|${line.dir}`;

/**
 * The favorites as stops to show, in the order they were starred. A starred stop has
 * all its lines; otherwise only its starred ones, with those not due soon in `idle`.
 */
export function favoriteStops(favorites, stopOf, linesAt) {
  const favs = new Set(favorites), codes = [...new Set([...favs].map((k) => k.split('|')[0]))];
  return codes.filter((c) => stopOf(c)).map((code) => {
    const whole = favs.has(code), due = linesAt(code);
    const lines = (due ?? []).filter((l) => whole || favs.has(lineKey(code, l)));
    const here = new Set(lines.map((l) => lineKey(code, l)));
    const idle = due ? [...favs].filter((k) => k.startsWith(`${code}|`) && !here.has(k)).map((k) => ({ route: k.split('|')[1], dir: Number(k.split('|')[2]) })) : [];
    return { ...stopOf(code), whole, known: Boolean(due), lines, idle };
  });
}

/** A whole line, as a favorite. */
export const wholeLine = (route) => `line:${route}`;
const starredLines = (favorites) => [...favorites].filter((k) => k.startsWith('line:')).map((k) => k.slice(5));

/**
 * What else to star, written as favorites are: the closest lines and stops that aren't
 * yet. There are spare lines, as some of them won't be running.
 */
export function suggestions(stops, origin, favorites, count = 5) {
  const fresh = (k) => !favs.has(k), favs = new Set(favorites);
  const close = nearby(stops, origin, 5000, Infinity);
  const lines = [...new Set(close.flatMap((s) => s.serves.map((k) => wholeLine(k.split('|')[0]))))];
  return [...lines.filter(fresh).slice(0, count * 2), ...close.map((s) => s.code).filter(fresh).slice(0, count)];
}
/** The first few suggested lines with something due. */
export const runningCards = (cards, count = 5) => cards.filter(([, rows]) => rows.some((s) => s.lines.length)).slice(0, count);

/** The few closest stops where you can board a line in one direction. */
const boardingStops = (stops, origin, route, dir) => {
  const here = stops.filter((s) => s.serves.includes(`${route}|${dir}`));
  return nearby(here, origin, Infinity, 3); // some stops are only on a line's rarer trips
};

/** Every stop to ask about for the starred lines. */
export const favoriteLineStops = (favorites, stops, origin) => [...new Set(starredLines(favorites)
  .flatMap((route) => [1, 0].flatMap((dir) => boardingStops(stops, origin, route, dir).map((s) => s.code))))];

/**
 * Each starred line inbound then outbound, at its closest stop with something due,
 * or the closest of all, with the line in `idle`, when nothing is.
 */
export function favoriteLines(favorites, stops, origin, linesAt) {
  return starredLines(favorites).flatMap((route) => [1, 0].flatMap((dir) => {
    const close = boardingStops(stops, origin, route, dir);
    if (!close.length || !close.every((s) => linesAt(s.code))) return []; // one-way, or still loading
    for (const s of close) {
      const line = linesAt(s.code).find((l) => l.route === route && l.dir === dir);
      if (line) return [{ ...s, lines: [line], idle: [] }];
    }
    return [{ ...close[0], lines: [], idle: [{ route, dir }] }];
  }));
}

/**
 * Every starred line as a card, in the order they were starred: a whole line at its
 * closest stops, plus any stops where it's starred alone, marked `starred`. Inbound
 * first. Leaves out what's still loading. [[route, entries]]
 */
export function favoriteCards(favorites, stops, origin, linesAt) {
  const cards = new Map(), dirOf = (s) => (s.lines[0] ?? s.idle[0]).dir;
  const add = (route, row) => {
    if (!cards.has(route)) cards.set(route, []);
    const same = cards.get(route).find((s) => s.code === row.code && dirOf(s) === dirOf(row));
    if (same) same.starred ||= row.starred; else cards.get(route).push(row);
  };
  for (const key of favorites) {
    if (key.startsWith('line:')) {
      if (origin) favoriteLines([key], stops, origin, linesAt).forEach((s) => add(key.slice(5), s));
      continue;
    }
    const [code, route, dir] = key.split('|'), stop = route && stops.find((s) => s.code === code), due = stop && linesAt(code);
    if (!due) continue;
    const line = due.find((l) => l.route === route && l.dir === Number(dir));
    add(route, { ...stop, dist: origin ? metres(origin.lat, origin.lon, stop.lat, stop.lon) : null, lines: line ? [line] : [], idle: line ? [] : [{ route, dir: Number(dir) }], starred: true });
  }
  return [...cards].map(([route, rows]) => [route, rows.sort((a, b) => dirOf(b) - dirOf(a))]);
}
