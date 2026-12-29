// Live predictions from 511.org. The free key allows 60 requests an hour, so one
// citywide request is shared by every visitor, and only made while someone is looking.
const POLL_MS = 65_000;
const STALE_MS = 4 * 60_000;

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

export function createLive(key, { fetchImpl = fetch, log = console.error } = {}) {
  let data = null, fetchedAt = 0, attemptedAt = 0, inFlight = null;

  async function poll() {
    try {
      const url = `https://api.511.org/transit/StopMonitoring?api_key=${encodeURIComponent(key)}&agency=SF&format=json`;
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(50_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = await parseStopMonitoring(res.body.pipeThrough(new TextDecoderStream()));
      fetchedAt = Date.now();
    } catch (e) {
      log(`511 poll failed: ${e.message}`); // never log the URL, it holds the key
    }
  }

  return {
    configured: Boolean(key),
    get pending() { return Boolean(inFlight); },
    /** Current predictions, or null when there are none fresh enough to trust. */
    async get() {
      if (!key) return null;
      if (!inFlight && Date.now() - attemptedAt >= POLL_MS) {
        attemptedAt = Date.now();
        inFlight = poll().finally(() => { inFlight = null; });
      }
      const fresh = () => data && Date.now() - fetchedAt < STALE_MS;
      if (!fresh() && inFlight) await Promise.race([inFlight, new Promise((r) => setTimeout(r, 1000))]); // then show the timetable while it loads
      return fresh() ? data : null;
    },
  };
}
