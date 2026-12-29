// Address, intersection and landmark completion from San Francisco's own open data
// (public domain, data.sf.gov). Bundled, so searches never go to a third party.
import { splitCsv } from './gtfs.js';

const API = 'https://data.sf.gov/resource';
const SOURCES = {
  addresses: `${API}/3mea-di5p.csv?$limit=1000000&$select=address_number,street_name,street_type,latitude,longitude,complete_landmark_name`,
  intersections: `${API}/gmfx-8h6i.csv?$limit=100000&$select=cnn,st_name,st_type,the_geom`,
};
const TYPES = {
  street: 'st', avenue: 'ave', av: 'ave', boulevard: 'blvd', drive: 'dr', terrace: 'ter', court: 'ct', lane: 'ln',
  place: 'pl', road: 'rd', circle: 'cir', highway: 'hwy', alley: 'aly', plaza: 'plz', stairway: 'stwy', hill: 'hl',
};
const ORDINALS = { first: '1st', second: '2nd', third: '3rd', fourth: '4th', fifth: '5th', sixth: '6th', seventh: '7th', eighth: '8th', ninth: '9th', tenth: '10th' };

const unpad = (name) => name.replace(/^0+(?=\d)/, ''); // the city writes 03RD ST
const title = (s) => s.toLowerCase()
  .replace(/(^|[\s-])([a-z])/g, (_, a, b) => a + b.toUpperCase())
  .replace(/\bO(farrell|shaughnessy|reilly)\b/g, "O'$1") // the city drops the apostrophe
  .replace(/\b(Mc|O')([a-z])/g, (_, a, b) => a + b.toUpperCase());
const tokens = (s) => s.toLowerCase().replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
  .map((t) => ORDINALS[t] ?? t);
const round = (n) => Math.round(Number(n) * 1e5) / 1e5;

function* csv(text) {
  let cols = null;
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd();
    if (!line) continue;
    const cells = splitCsv(line);
    if (!cols) { cols = cells; continue; }
    yield Object.fromEntries(cols.map((c, i) => [c, cells[i] ?? '']));
  }
}

/** @returns {{streets: string[][], addresses: number[][], corners: [number, number, number[]][], landmarks: any[][]}} */
export function buildPlaces(addressCsv, intersectionCsv) {
  const streets = [], addresses = [], ids = new Map(), landmarks = [];
  const street = (name, type) => {
    const key = `${unpad(name)}|${type}`;
    if (!ids.has(key)) { ids.set(key, streets.length); streets.push([title(unpad(name)), title(type)]); addresses.push([]); }
    return ids.get(key);
  };
  const seen = new Set();
  for (const r of csv(addressCsv)) {
    const n = Number(r.address_number), lat = round(r.latitude), lon = round(r.longitude);
    if (!lat || !lon || !r.street_name) continue;
    if (r.complete_landmark_name) landmarks.push([r.complete_landmark_name, lat, lon]);
    if (!n) continue;
    const id = street(r.street_name, r.street_type);
    if (seen.has(`${id}|${n}`)) continue; // 12A and 12B share a doorstep
    seen.add(`${id}|${n}`);
    addresses[id].push(n, lat, lon);
  }
  const nodes = new Map();
  for (const r of csv(intersectionCsv)) {
    const p = /POINT \((-?[\d.]+) (-?[\d.]+)\)/.exec(r.the_geom);
    if (!p || !r.st_name || r.st_type === 'RAMP' || /UNNAMED|RAMP/.test(r.st_name)) continue;
    if (!nodes.has(r.cnn)) nodes.set(r.cnn, [round(p[2]), round(p[1]), []]);
    const on = nodes.get(r.cnn)[2], id = street(r.st_name, r.st_type);
    if (!on.includes(id)) on.push(id);
  }
  const corners = [...nodes.values()].filter((n) => n[2].length > 1);
  if (streets.length === 0 || corners.length === 0) throw new Error('No places in city data');
  return { streets, addresses, corners, landmarks };
}

export async function downloadPlaces() {
  const [a, b] = await Promise.all(Object.values(SOURCES).map(async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`City address download failed: HTTP ${res.status}`);
    return res.text();
  }));
  return buildPlaces(a, b);
}

export function createSearch({ streets, addresses, corners, landmarks }) {
  const index = streets.map(([name, type]) => ({ name: tokens(name).filter((w) => w !== 'the'), type: type.toLowerCase(), full: [name, type].filter(Boolean).join(' ') }));
  const cornersOf = new Map();
  for (const c of corners) for (const id of c[2]) cornersOf.has(id) ? cornersOf.get(id).push(c) : cornersOf.set(id, [c]);
  const marks = landmarks.map(([name, lat, lon]) => ({ name, lat, lon, words: tokens(name) }));

  /** Street ids matching typed words, best first. Every word may be unfinished. */
  function findStreets(typed) {
    const words = typed.filter((w) => w !== 'the');
    if (!words.length) return [];
    const hits = [];
    index.forEach((s, id) => {
      const target = s.type ? [...s.name, s.type] : s.name;
      if (words.length > target.length) return;
      const ok = words.every((w, i) => {
        if (i > 0 && i === s.name.length && s.type) {
          return s.type.startsWith(TYPES[w] ?? w) || Object.keys(TYPES).some((k) => TYPES[k] === s.type && k.startsWith(w));
        }
        return target[i].startsWith(w);
      });
      if (!ok) return;
      const exact = s.name.every((w, i) => words[i] === w);
      hits.push([exact ? 1 : 0, addresses[id].length, id]);
    });
    return hits.sort((a, b) => b[0] - a[0] || b[1] - a[1]).map((h) => h[2]);
  }

  function findAddresses(number, words, limit) {
    const sorted = (l) => l.sort((x, y) => x[0] - y[0]).map((x) => x[1]);
    const typed = String(number), exact = [], partial = [], close = [];
    const ids = findStreets(words).slice(0, 12);
    const perStreet = Math.ceil(limit / ids.length);
    for (const id of ids) {
      const a = addresses[id], starts = [];
      let near = null;
      for (let i = 0; i < a.length; i += 3) {
        const hit = { kind: 'Address', name: `${a[i]} ${index[id].full}`, lat: a[i + 1], lon: a[i + 2] };
        if (a[i] === number) exact.push(hit);
        else if (String(a[i]).startsWith(typed)) starts.push([a[i], hit]);
        const gap = Math.abs(a[i] - number);
        if (a[i] % 2 === number % 2 && gap <= 40 && (!near || gap < near[0])) near = [gap, hit];
      }
      partial.push(...sorted(starts).slice(0, perStreet));
      if (near) close.push(near);
    }
    // No such number: offer the closest door on that side of the street.
    const found = exact.length || partial.length ? [...exact, ...partial] : sorted(close);
    return found.slice(0, limit);
  }

  function findCorners(left, right, limit) {
    const b = new Set(findStreets(right)), out = new Map();
    for (const id of findStreets(left)) {
      for (const [lat, lon, on] of cornersOf.get(id) ?? []) {
        for (const other of on) {
          if (other === id || !b.has(other)) continue;
          const key = [id, other].sort().join('|');
          if (!out.has(key)) out.set(key, { kind: 'Corner', name: `${index[id].full} & ${index[other].full}`, lat, lon });
        }
      }
      if (out.size >= limit) break;
    }
    return [...out.values()].slice(0, limit);
  }

  return function search(query, limit = 5) {
    // Drop the unit and city, as pasted addresses often have both.
    const q = query.slice(0, 100).toLowerCase()
      .replace(/(#|\b(apt|unit|suite|ste)\b).*$/, '')
      .replace(/,?\s*\b(san francisco|sf)\b.*$/, '').replace(/,?\s*\b(ca|california)?\s*941\d\d.*$/, '')
      .trim();
    if (q.length < 2) return [];
    const parts = q.split(/\s*[&@/]\s*|\s+(?:and|at)\s+/).map(tokens).filter((p) => p.length);
    if (parts.length === 2) return findCorners(parts[0], parts[1], limit);
    const m = /^(\d+)\s*[a-z]?(?:\s*-\s*\d+)?\s+(.+)$/.exec(q);
    if (m) {
      const found = findAddresses(Number(m[1]), tokens(m[2]), limit);
      if (found.length) return found;
    }
    const words = tokens(q);
    if (!words.length) return [];
    const out = marks.filter((p) => words.every((w) => p.words.some((x) => x.startsWith(w))))
      .map(({ name, lat, lon }) => ({ kind: 'Place', name, lat, lon }));
    // "church 24th" with no joining word
    for (let i = 1; i < words.length && out.length < limit; i++) out.push(...findCorners(words.slice(0, i), words.slice(i), limit));
    return out.slice(0, limit);
  };
}
