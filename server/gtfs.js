// Turns SFMTA's GTFS zip into a compact in-memory timetable.
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';

export const GTFS_URL = 'https://muni-gtfs.apps.sfmta.com/data/muni_gtfs-current.zip';

/** Raise when the saved shape changes, so old files get rebuilt. */
export const FORMAT = 2;

/** Locate a file in a zip and return a stream of its contents. */
function zipEntry(zip, wanted) {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('Not a zip file');
  let p = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    const method = zip.readUInt16LE(p + 10);
    const size = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const name = zip.toString('utf8', p + 46, p + 46 + nameLen);
    if (name === wanted) {
      const local = zip.readUInt32LE(p + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      if (method !== 8) throw new Error(`Unsupported zip method ${method}`);
      const inflate = zlib.createInflateRaw();
      inflate.end(zip.subarray(start, start + size));
      return inflate;
    }
    p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  throw new Error(`${wanted} missing from GTFS zip`);
}

export function splitCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = [];
  let cur = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c !== '"') cur += c;
      else if (line[i + 1] === '"') { cur += '"'; i++; }
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

/** Yields a function get(columnName) per row, streaming so 65 MB files stay cheap. */
export async function* rows(zip, file) {
  const stream = zipEntry(zip, file);
  stream.setEncoding('utf8');
  let rest = '', cols = null;
  let cells;
  const get = (c) => (cells[cols[c]] ?? '').trim();
  const take = (raw) => {
    const line = raw.trimEnd();
    if (!line) return false;
    cells = splitCsv(line);
    if (cols) return true;
    cols = Object.fromEntries(cells.map((c, i) => [c.replace(/^\uFEFF/, '').trim(), i]));
    return false;
  };
  for await (const chunk of stream) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop();
    for (const l of lines) if (take(l)) yield get;
  }
  if (take(rest)) yield get;
}

const secs = (s) => {
  const [h, m, x] = s.split(':').map(Number);
  return h * 3600 + m * 60 + x;
};

export async function parseGtfs(zip, etag = '') {
  const routes = {}, stops = [], calendar = {}, exceptions = {}, patterns = [];

  for await (const g of rows(zip, 'routes.txt')) {
    routes[g('route_id')] = {
      name: g('route_short_name') || g('route_id'),
      long: g('route_long_name'),
      type: Number(g('route_type')),
      color: g('route_color') || '444444',
      text: g('route_text_color') || 'FFFFFF',
    };
  }
  for await (const g of rows(zip, 'calendar.txt')) {
    calendar[g('service_id')] = {
      days: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map((d) => g(d) === '1'),
      start: g('start_date'),
      end: g('end_date'),
    };
  }
  for await (const g of rows(zip, 'calendar_dates.txt')) {
    (exceptions[g('date')] ??= {})[g('service_id')] = g('exception_type') === '1';
  }

  const trips = new Map();
  for await (const g of rows(zip, 'trips.txt')) {
    trips.set(g('trip_id'), { head: [g('route_id'), Number(g('direction_id')), g('trip_headsign')], service: g('service_id') });
  }
  const code = new Map(), info = new Map(), names = {};
  for await (const g of rows(zip, 'stops.txt')) {
    const c = g('stop_code') || g('stop_id');
    code.set(g('stop_id'), c);
    names[c] = [g('stop_name'), Number(g('stop_lat')), Number(g('stop_lon'))]; // includes drop-off-only stops
    info.set(c, [c, ...names[c]]);
  }

  // A pattern is a route, direction, headsign and exact list of stops, so short
  // turns stay separate. board: stop -> "pattern|service" -> departures. A trip's
  // final stop is skipped there: nobody can board.
  const patternIds = new Map(), board = new Map();
  const finish = (id, seq) => {
    const trip = trips.get(id);
    if (!trip || seq.length < 2) return;
    const key = `${trip.head.join('|')}|${seq.map((x) => x[0]).join()}`;
    let p = patternIds.get(key);
    if (p === undefined) {
      p = patterns.length;
      patternIds.set(key, p);
      patterns.push([...trip.head, seq.map((x) => x[0]), seq.map((x) => x[1] - seq[0][1])]);
    }
    const slot = `${p}|${trip.service}`;
    for (const [stop, t] of seq.slice(0, -1)) {
      let byStop = board.get(stop);
      if (!byStop) board.set(stop, (byStop = new Map()));
      const list = byStop.get(slot);
      if (list) list.push(t); else byStop.set(slot, [t]);
    }
  };
  // GTFS lists each trip's stops together, in order.
  let current = null, seq = [];
  for await (const g of rows(zip, 'stop_times.txt')) {
    const trip = g('trip_id');
    if (trip !== current) { finish(current, seq); current = trip; seq = []; }
    seq.push([code.get(g('stop_id')), secs(g('departure_time') || g('arrival_time'))]);
  }
  finish(current, seq);

  const times = {};
  for (const [c, byStop] of board) {
    if (!info.has(c)) continue;
    stops.push(info.get(c));
    times[c] = [...byStop].map(([key, list]) => {
      const [p, service] = key.split('|');
      return [Number(p), service, list.sort((x, y) => x - y)];
    });
  }
  if (!stops.length) throw new Error('GTFS contained no served stops');
  return { v: FORMAT, etag, routes, stops, names, calendar, exceptions, patterns, times };
}

export async function download(currentEtag, onZip) {
  const res = await fetch(GTFS_URL, {
    headers: currentEtag ? { 'If-None-Match': currentEtag } : {},
    signal: AbortSignal.timeout(120_000),
  });
  if (res.status === 304) return null;
  if (!res.ok) throw new Error(`GTFS download failed: HTTP ${res.status}`);
  const etag = res.headers.get('etag') ?? '';
  if (etag && etag === currentEtag) return null;
  const zip = Buffer.from(await res.arrayBuffer());
  const data = await parseGtfs(zip, etag);
  await onZip?.(zip, data);
  return data;
}

export async function save(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.tmp`, zlib.gzipSync(JSON.stringify(data)));
  await fs.rename(`${file}.tmp`, file);
}

export const load = async (file) => JSON.parse(zlib.gunzipSync(await fs.readFile(file)));
