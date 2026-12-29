import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { load, save, download } from './gtfs.js';
import { arrivalsFor } from './arrivals.js';
import { createLive } from './live.js';

const PORT = Number(process.env.PORT) || 8080;
const DATA_FILE = process.env.DATA_FILE || 'data/timetable.json.gz';
const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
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

let tt, stopsAsset;
function use(timetable) {
  tt = timetable;
  stopsAsset = asset(Buffer.from(JSON.stringify({ stops: tt.stops, routes: tt.routes })), 'application/json', 'no-cache');
}

try {
  use(await load(DATA_FILE));
} catch {
  console.log('No saved timetable, downloading one from SFMTA…');
  const fresh = await download();
  use(fresh);
  await save(DATA_FILE, fresh);
}

async function refresh() {
  try {
    const fresh = await download(tt.etag);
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

const live = createLive(process.env.API_511_KEY);

function send(req, res, status, a) {
  const headers = {
    'Content-Type': a.type, 'Cache-Control': a.cache, Vary: 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'geolocation=(self)',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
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

const server = http.createServer(async (req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(req, res, 405, { error: 'Method not allowed' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return json(req, res, 200, { ok: true });
    if (url.pathname === '/api/stops') return send(req, res, 200, stopsAsset);
    if (url.pathname === '/api/arrivals') {
      const codes = [...new Set((url.searchParams.get('stops') ?? '').split(',').filter((c) => /^\w{1,10}$/.test(c)))];
      if (!codes.length || codes.length > MAX_STOPS) return json(req, res, 400, { error: `Pass 1 to ${MAX_STOPS} stop codes` });
      const predictions = await live.get();
      const now = Date.now();
      return json(req, res, 200, {
        now, live: Boolean(predictions), livePending: !predictions && live.pending,
        stops: arrivalsFor(tt, codes, predictions, now),
      });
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
