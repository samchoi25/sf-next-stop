import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { load, save, download, FORMAT } from './gtfs.js';
import { arrivalsFor, stopsAhead, allLines, lineStops, linesByStop } from './arrivals.js';
import { buildMap, themed } from './map.js';
import { createSearch, downloadPlaces } from './places.js';
import { createLive, createAlerts, alertsFor, wideAlerts } from './live.js';

const PORT = Number(process.env.PORT) || 8080;
const DATA_FILE = process.env.DATA_FILE || 'data/timetable.json.gz';
const PLACES_FILE = process.env.PLACES_FILE || 'data/places.json.gz';
const MAP_FILE = process.env.MAP_FILE || 'data/map.json.gz';
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
// Visible to browsers by design: restrict it to this site and the Maps Embed API.
const MAPS_KEY = process.env.GOOGLE_MAPS_EMBED_KEY || '';
const MAX_STOPS = 40;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
};

const asset = (body, type, cache) => ({
  body, gz: zlib.gzipSync(body), type, cache,
  etag: `"${createHash('sha1').update(body).digest('base64url')}"`,
});

const files = new Map();
for (const f of fs.readdirSync(PUBLIC)) {
  files.set(`/${f}`, asset(fs.readFileSync(path.join(PUBLIC, f)), TYPES[path.extname(f)] ?? 'application/octet-stream', 'no-cache'));
}
files.set('/', files.get('/index.html'));

let tt, stopsAsset, mapAsset = null, darkMapAsset = null, mapFrame = null;
function useMap(map) {
  [mapAsset, darkMapAsset] = [false, true].map((dark) => asset(Buffer.from(themed(map.svg, dark)), TYPES['.svg'], 'no-cache'));
  mapFrame = map.frame;
}
/** The map is a bonus: if it can't be drawn, the timetable still updates. */
async function redraw(zip, timetable) {
  try {
    const map = await buildMap(zip, timetable);
    useMap(map);
    await save(MAP_FILE, map);
  } catch (e) {
    console.error(`Couldn't draw the map: ${e.message}`);
  }
}
function use(timetable) {
  tt = timetable;
  const { lines, at } = linesByStop(tt);
  const stops = tt.stops.map((x) => [...x, [...(at[x[0]] ?? [])]]);
  stopsAsset = asset(Buffer.from(JSON.stringify({ stops, lines, routes: tt.routes, mapsKey: MAPS_KEY, mapFrame })), 'application/json', 'no-cache');
}

await load(MAP_FILE).then((map) => { if (map.frame.height) useMap(map); }, () => {}); // else redrawn below
try {
  if (!mapAsset) throw new Error('no map');
  const saved = await load(DATA_FILE);
  if (saved.v !== FORMAT) throw new Error('old format');
  use(saved);
} catch {
  console.log('No usable saved data, downloading it…');
  const fresh = await download('', redraw);
  use(fresh);
  await save(DATA_FILE, fresh);
}

async function refresh() {
  try {
    const fresh = await download(tt.etag, redraw);
    if (!fresh) return;
    use(fresh);
    await save(DATA_FILE, fresh);
    console.log('Timetable updated');
  } catch (e) {
    console.error(`Timetable refresh failed, keeping the current one: ${e.message}`);
  }
}
setTimeout(refresh, 30_000).unref();
setInterval(refresh, 12 * 3600_000).unref();

// Address search is a bonus: if its data can't load, the rest still works.
let searchPlaces = () => [];
(async () => {
  let places;
  try {
    places = await load(PLACES_FILE);
  } catch {
    places = await downloadPlaces();
    await save(PLACES_FILE, places);
  }
  searchPlaces = createSearch(places);
})().catch((e) => console.error(`Address search is off: ${e.message}`));

const live = createLive(process.env.API_511_KEY);
const alerts = createAlerts(process.env.API_511_KEY);

function send(req, res, status, a) {
  const headers = {
    'Content-Type': a.type, 'Cache-Control': a.cache, Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(self)',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-src https://www.google.com; frame-ancestors 'none'; base-uri 'none'",
  };
  if (a.etag) {
    headers.ETag = a.etag;
    if (req.headers['if-none-match'] === a.etag) return res.writeHead(304, headers).end();
  }
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  const body = gzip ? (a.gz ?? zlib.gzipSync(a.body)) : a.body;
  if (gzip) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers).end(req.method === 'HEAD' ? undefined : body);
}
const json = (req, res, status, obj) =>
  send(req, res, status, { body: Buffer.from(JSON.stringify(obj)), type: 'application/json', cache: 'no-store' });

async function readBody(req, max = 500) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > max) return null;
  }
  return body;
}

const server = http.createServer(async (req, res) => {
  try {
    // POST so that searches stay out of URLs, and so out of logs and history.
    if (req.url === '/api/places' && req.method === 'POST') {
      const q = await readBody(req);
      return q === null ? json(req, res, 413, { error: 'Search is too long' }) : json(req, res, 200, { places: searchPlaces(q) });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(req, res, 405, { error: 'Method not allowed' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return json(req, res, 200, { ok: true });
    if (url.pathname === '/api/stops') return send(req, res, 200, stopsAsset);
    if (url.pathname === '/api/arrivals') {
      const codes = [...new Set((url.searchParams.get('stops') ?? '').split(',').filter((c) => /^\w{1,10}$/.test(c)))];
      if (!codes.length || codes.length > MAX_STOPS) return json(req, res, 400, { error: `Pass 1 to ${MAX_STOPS} stop codes` });
      const [predictions, notices] = await Promise.all([live.get(), alerts.get()]);
      const now = Date.now();
      const stops = arrivalsFor(tt, codes, predictions?.byStop, now);
      return json(req, res, 200, {
        now, live: Boolean(predictions), livePending: !predictions && live.pending,
        stops, alerts: alertsFor(notices, Object.values(stops).flat().map((l) => l.route), codes, now),
      });
    }
    if (url.pathname === '/map.svg' && mapAsset) return send(req, res, 200, mapAsset);
    if (url.pathname === '/map-dark.svg' && darkMapAsset) return send(req, res, 200, darkMapAsset);
    if (url.pathname === '/api/lines') return json(req, res, 200, { lines: allLines(tt, (await live.get())?.byStop) });
    if (url.pathname === '/api/alerts') {
      const notices = await alerts.get();
      return json(req, res, 200, { alerts: notices && wideAlerts(notices), pending: !notices && alerts.pending });
    }
    if (url.pathname === '/api/line') {
      const route = url.searchParams.get('route') ?? '';
      if (!Object.hasOwn(tt.routes, route)) return json(req, res, 404, { error: 'No such line' });
      const [predictions, notices] = await Promise.all([live.get(), alerts.get()]);
      const now = Date.now();
      const directions = lineStops(tt, route, predictions?.byStop, now);
      const own = alertsFor(notices, [route], directions.flatMap((d) => d.stops.map((s) => s.code)), now)
        .filter((a) => a.routes.includes(route)); // other lines share these stops
      return json(req, res, 200, { now, directions, alerts: own });
    }
    if (url.pathname === '/api/ahead') {
      const q = Object.fromEntries(url.searchParams);
      const at = { stop: q.stop, route: q.route, dir: Number(q.dir), t: Number(q.t), trip: q.trip, pattern: q.pattern ? Number(q.pattern) : undefined };
      if (!at.stop || !at.route || !Number.isSafeInteger(at.t) || Math.abs(at.t - Date.now()) > 6 * 3600_000) return json(req, res, 400, { error: 'Bad request' });
      return json(req, res, 200, { stops: stopsAhead(tt, (await live.get())?.trips, at) });
    }
    const file = files.get(url.pathname);
    return file ? send(req, res, 200, file) : json(req, res, 404, { error: 'Not found' });
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(req, res, 500, { error: 'Something went wrong' });
  }
});
server.listen(PORT, () => console.log(`SF Next Stop on http://localhost:${PORT} (live predictions ${live.configured ? 'on' : 'off, no API_511_KEY'})`));
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, () => { server.close(() => process.exit(0)); server.closeAllConnections(); });
