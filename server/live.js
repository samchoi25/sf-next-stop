// Live predictions from 511.org. The free key allows 60 requests an hour, so one
// citywide request is shared by every visitor, and only made while someone is looking.

const DIRECTIONS = { IB: 1, OB: 0 };

function addVisit({ byStop, trips }, visit) {
  const j = visit.MonitoredVehicleJourney ?? {};
  const call = j.MonitoredCall ?? {};
  const stop = String(call.StopPointRef ?? visit.MonitoringRef ?? '');
  const t = Date.parse(call.ExpectedDepartureTime ?? call.ExpectedArrivalTime ?? '');
  if (!stop || !j.LineRef || Number.isNaN(t)) return;
  const trip = String(j.FramedVehicleJourneyRef?.DatedVehicleJourneyRef ?? '');
  if (trip) {
    if (!trips.has(trip)) trips.set(trip, []);
    trips.get(trip).push({ stop, t });
  }
  if (String(j.DestinationRef ?? '') === stop) return; // ends here, can't board
  if (!byStop.has(stop)) byStop.set(stop, []);
  byStop.get(stop).push({
    route: String(j.LineRef),
    dir: DIRECTIONS[j.DirectionRef] ?? null, // some lines say N/S; the timetable settles those
    dest: call.DestinationDisplay || j.DestinationName || '',
    t,
    trip,
  });
}

/**
 * The citywide feed is over 30 MB of JSON, too big to parse whole on a small
 * machine. This walks the text and parses one visit at a time.
 * @param chunks (async) iterable of strings
 * @returns byStop: stop -> vehicles due; trips: vehicle's trip -> its stops ahead
 */
export async function parseStopMonitoring(chunks) {
  const START = /"MonitoredStopVisit"\s*:\s*\[/;
  const found = { byStop: new Map(), trips: new Map() };
  let buf = '', inList = false, seenList = false, complete = false;
  let i = 0, depth = 0, quoted = false, begin = -1;
  for await (const chunk of chunks) {
    buf += chunk;
    if (!inList) {
      const m = START.exec(buf);
      if (!m) { if (seenList) buf = buf.slice(-64); continue; }
      buf = buf.slice(m.index + m[0].length);
      inList = seenList = true;
      i = 0;
    }
    for (; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (quoted) {
        if (c === 92) i++; // backslash: skip the escaped character
        else if (c === 34) quoted = false;
      } else if (c === 34) quoted = true;
      else if (c === 123) { if (depth++ === 0) begin = i; }
      else if (c === 125) {
        if (--depth === 0) { addVisit(found, JSON.parse(buf.slice(begin, i + 1))); begin = -1; }
      } else if (c === 93 && depth === 0) { inList = false; complete = true; break; }
    }
    // Keep only the unfinished visit. i may sit one past the end after an escape.
    const keep = !inList ? i : begin >= 0 ? begin : Math.min(i, buf.length);
    buf = buf.slice(keep);
    i = inList ? i - keep : 0;
    if (begin >= 0) begin = 0;
  }
  if (!complete) throw new Error(seenList ? 'Feed was cut off' : 'Unexpected 511 response');
  return found;
}

const translated = (t) => {
  const all = t?.Translations ?? [];
  return ((all.find((x) => /^en/i.test(x.Language ?? '')) ?? all[0])?.Text ?? '').trim();
};

/** 511's service alerts, reduced to text, dates and the lines and stops affected. */
export function parseAlerts(json) {
  if (!Array.isArray(json.Entities)) throw new Error('Unexpected 511 response');
  return json.Entities.flatMap(({ Id, Alert: a }) => {
    const text = translated(a?.HeaderText) || translated(a?.DescriptionText);
    if (!text) return [];
    const detail = translated(a.DescriptionText);
    const on = (a.InformedEntities ?? []).filter(Boolean).map((e) => [e.RouteId ? String(e.RouteId) : null, e.StopId ? String(e.StopId) : null]);
    return [{ id: String(Id), text, detail: detail === text ? '' : detail, periods: (a.ActivePeriods ?? []).map((p) => [(p.Start || 0) * 1000, p.End ? p.End * 1000 : Infinity]), on }];
  });
}

const current = (alerts, now) => (alerts ?? []).filter((a) => !a.periods.length || a.periods.some(([from, to]) => from <= now && now <= to));

/** What an alert covers. `general` ones are about the whole system, not a few lines. */
function reach({ on }) {
  const named = new Set(on.map(([, stop]) => stop).filter(Boolean));
  const routes = [...new Set(on.map(([route]) => route).filter(Boolean))];
  // More than a few stops means a stretch of the line, not a stop notice.
  const wide = named.size === 0 || named.size > 6;
  return { named, routes, wide, general: wide && (!routes.length || routes.length > 4) };
}

/** Every current alert wider than a stop or two, for the Alerts tab: lines first, then the system. */
export function wideAlerts(alerts, now = Date.now()) {
  const seen = new Set();
  return current(alerts, now)
    .map((a) => ({ id: a.id, text: a.text, detail: a.detail, ...reach(a) }))
    .filter((a) => a.wide && !seen.has(a.text) && seen.add(a.text))
    .sort((x, y) => x.general - y.general)
    .map(({ id, text, detail, routes, general }) => ({ id, text, detail, routes, general }));
}

/**
 * Current alerts for the stops on the page. An alert that names stops counts only
 * if one of them is shown; one that names none counts by its line.
 */
export function alertsFor(alerts, routes, stops, now = Date.now()) {
  const r = new Set(routes), s = new Set(stops);
  return current(alerts, now)
    .flatMap(({ id, text, detail, on }) => {
      const { named, routes: lines, wide, general } = reach({ on });
      if (general) return []; // the Alerts tab has these
      // A stretch of a line matters only to riders of that line, not to others at its stops.
      const here = [...new Set(on.filter(([route, stop]) => s.has(stop) && (!wide || !route || r.has(route))).map(([, stop]) => stop))];
      const shown = named.size ? here.length : lines.some((x) => r.has(x));
      return shown ? [{ id, text, detail, routes: lines, stops: here, wide }] : [];
    });
}

/** Fetches at most once per `every` ms, only when asked, and shares the answer. */
function createPoller({ name, path, key, every, stale, parse, fetchImpl, log }) {
  let data = null, fetchedAt = 0, attemptedAt = 0, inFlight = null;

  async function poll() {
    try {
      const url = `https://api.511.org/transit/${path}?api_key=${encodeURIComponent(key)}&agency=SF&format=json`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(50_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await parse(res);
      fetchedAt = Date.now();
    } catch (e) {
      log(`511 ${name} failed: ${e.message}`); // never log the URL, it holds the key
    }
  }

  return {
    configured: Boolean(key),
    get pending() { return Boolean(inFlight); },
    /** The current data, or null when there is none fresh enough to trust. */
    async get() {
      if (!key) return null;
      if (!inFlight && Date.now() - attemptedAt >= every) {
        attemptedAt = Date.now();
        inFlight = poll().finally(() => { inFlight = null; });
      }
      const fresh = () => data && Date.now() - fetchedAt < stale;
      if (!fresh() && inFlight) await Promise.race([inFlight, new Promise((r) => setTimeout(r, 1000))]); // then carry on without it
      return fresh() ? data : null;
    },
  };
}

// 48 + 6 requests an hour, within the key's 60 with room for restarts.
export const createLive = (key, { fetchImpl = fetch, log = console.error } = {}) => createPoller({
  name: 'predictions', path: 'StopMonitoring', key, fetchImpl, log, every: 75_000, stale: 4 * 60_000,
  parse: (res) => parseStopMonitoring(res.body.pipeThrough(new TextDecoderStream())),
});
export const createAlerts = (key, { fetchImpl = fetch, log = console.error } = {}) => createPoller({
  name: 'alerts', path: 'servicealerts', key, fetchImpl, log, every: 10 * 60_000, stale: 60 * 60_000,
  parse: async (res) => parseAlerts(JSON.parse((await res.text()).replace(/^\uFEFF/, ''))),
});
