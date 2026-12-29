// Upcoming departures per stop: live predictions first, timetable after them.
const TZ = 'America/Los_Angeles';
const fmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const local = (ms) => Object.fromEntries(fmt.formatToParts(ms).map((p) => [p.type, Number(p.value)]));

/** GTFS "midnight": noon local minus 12 h, which stays right across DST changes. */
export function serviceDay(nowMs, offsetDays = 0) {
  const n = local(nowMs);
  const noonGuess = Date.UTC(n.year, n.month - 1, n.day + offsetDays, 12);
  const l = local(noonGuess);
  const tzOffset = Date.UTC(l.year, l.month - 1, l.day, l.hour, l.minute, l.second) - noonGuess;
  const d = new Date(noonGuess);
  return {
    date: d.toISOString().slice(0, 10).replaceAll('-', ''),
    weekday: d.getUTCDay(),
    start: noonGuess - tzOffset - 12 * 3600_000,
  };
}

export function activeServices(tt, day) {
  const on = new Set();
  for (const [id, c] of Object.entries(tt.calendar)) {
    if (c.days[day.weekday] && c.start <= day.date && day.date <= c.end) on.add(id);
  }
  for (const [id, added] of Object.entries(tt.exceptions[day.date] ?? {})) {
    if (added) on.add(id); else on.delete(id);
  }
  return on;
}

const PER_LINE = 3;
const WINDOW_MS = 90 * 60_000;
// Scheduled trips this close behind the last live one are probably the same vehicle.
const LIVE_GAP_MS = 6 * 60_000;

/**
 * @param live Map of stopCode -> [{route, dir, dest, t, trip}], or null when unavailable
 * @returns {{[stopCode]: {route, dir, times: {t, live, dest, trip?, pattern?}[]}[]}} soonest line first
 */
export function arrivalsFor(tt, codes, live, now = Date.now()) {
  // After midnight, yesterday's service day is still running (times past 24:00).
  const days = [-1, 0, 1].map((o) => {
    const d = serviceDay(now, o);
    return { ...d, services: activeServices(tt, d) };
  });
  const out = {};
  for (const code of codes) {
    if (!Object.hasOwn(tt.times, code)) continue;
    const lines = new Map();
    const line = (route, dir) => {
      const k = `${route}|${dir}`;
      if (!lines.has(k)) lines.set(k, { route, dir, live: [], sched: [] });
      return lines.get(k);
    };
    const usualDir = (route) => {
      const hit = tt.times[code].find(([p]) => tt.patterns[p][0] === route);
      return hit ? tt.patterns[hit[0]][1] : 0;
    };
    for (const v of live?.get(code) ?? []) {
      if (v.t >= now - 30_000 && v.t <= now + WINDOW_MS) line(v.route, v.dir ?? usualDir(v.route)).live.push({ t: v.t, live: true, dest: v.dest, trip: v.trip });
    }
    for (const [pattern, service, secs] of tt.times[code]) {
      const [route, dir, dest] = tt.patterns[pattern];
      for (const d of days) {
        if (!d.services.has(service)) continue;
        for (const s of secs) {
          const t = d.start + s * 1000;
          if (t > now + WINDOW_MS) break;
          if (t >= now) line(route, dir).sched.push({ t, live: false, dest, pattern });
        }
      }
    }
    out[code] = [...lines.values()].map(({ route, dir, live: l, sched }) => {
      l.sort((a, b) => a.t - b.t);
      sched.sort((a, b) => a.t - b.t);
      const after = l.length ? l.at(-1).t + LIVE_GAP_MS : 0;
      return { route, dir, times: [...l, ...sched.filter((x) => x.t > after)].slice(0, PER_LINE) };
    }).filter((x) => x.times.length).sort((a, b) => a.times[0].t - b.times[0].t);
  }
  return out;
}

/** Every line, and whether it has anything due in the next 90 minutes. */
export function allLines(tt, live, now = Date.now()) {
  const running = new Set();
  for (const visits of live?.values() ?? []) for (const v of visits) running.add(v.route);
  const starts = [...new Set(tt.patterns.map((p) => p[3][0]))];
  for (const lines of Object.values(arrivalsFor(tt, starts, null, now))) for (const l of lines) running.add(l.route);
  return Object.entries(tt.routes).filter(([id]) => tt.patterns.some((p) => p[0] === id))
    .map(([id, r]) => ({ id, name: r.name, long: r.long, type: r.type, running: running.has(id) }));
}

/** One line's stops in order for each direction, with the next departure at each. */
export function lineStops(tt, route, live, now = Date.now()) {
  const trips = new Map(); // pattern -> trips today, so the usual full route wins over odd ones
  const today = activeServices(tt, serviceDay(now));
  tt.patterns.forEach((p, i) => {
    if (p[0] !== route) return;
    const at = tt.times[p[3][0]] ?? [];
    const count = (ok) => at.filter(([q, s]) => q === i && ok(s)).reduce((n, x) => n + x[2].length, 0);
    trips.set(i, count((s) => today.has(s)) * 1000 + count(() => true));
  });
  return [1, 0].flatMap((dir) => {
    const own = [...trips].filter(([i]) => tt.patterns[i][1] === dir).sort((a, b) => b[1] - a[1]);
    if (!own.length) return [];
    const [, , dest, codes] = tt.patterns[own[0][0]];
    const due = arrivalsFor(tt, codes, live, now);
    return [{ dir, dest, stops: codes.map((code) => {
      const [name, lat, lon] = tt.names[code];
      const next = due[code]?.find((l) => l.route === route && l.dir === dir)?.times[0];
      return { code, name, lat, lon, t: next?.t ?? null, live: next?.live ?? false };
    }) }];
  });
}

/**
 * The stops one vehicle still has ahead of it after `stop`, with times.
 * @param trips live trip -> [{stop, t}], or null
 * @param at {stop, route, dir, t, trip?, pattern?} an entry from arrivalsFor
 */
export function stopsAhead(tt, trips, at) {
  const named = (code, t, live) => {
    const [name, lat, lon] = tt.names[code];
    return { code, name, lat, lon, t, live };
  };
  const own = (at.trip && trips?.get(at.trip)) || [];
  const ahead = own.filter((s) => s.t > at.t && s.stop !== at.stop && Object.hasOwn(tt.names, s.stop)).sort((a, b) => a.t - b.t);
  if (ahead.length) return ahead.map((s) => named(s.stop, s.t, true));

  // Scheduled, or a vehicle whose later stops aren't predicted: use the timetable.
  const here = (Object.hasOwn(tt.times, at.stop) ? tt.times[at.stop] : [])
    .filter(([p]) => tt.patterns[p][0] === at.route && tt.patterns[p][1] === at.dir);
  if (!here.length) return [];
  const exact = here.filter(([p]) => p === at.pattern);
  const pool = exact.length ? exact : here;
  const [p] = pool.reduce((best, x) => (x[2].length > best[2].length ? x : best));
  const [, , , codes, offsets] = tt.patterns[p];
  const from = codes.indexOf(at.stop);

  // Same pattern, same service, same place in the queue: the same trip further along.
  const day = [-1, 0].map((o) => serviceDay(at.t, o).start);
  let slot = null;
  for (const [, service, secs] of exact) {
    for (const start of day) {
      const n = secs.indexOf((at.t - start) / 1000);
      if (n >= 0) slot ??= { service, n, start, size: secs.length };
    }
  }
  let last = at.t;
  return codes.slice(from + 1).map((code, i) => {
    const secs = slot && tt.times[code]?.find(([q, service]) => q === p && service === slot.service)?.[2];
    const own = secs && secs.length === slot.size ? slot.start + secs[slot.n] * 1000 : NaN;
    // Not found, or one trip passes another here: step on by the usual gap.
    const t = own >= last ? own : last + (offsets[from + 1 + i] - offsets[from + i]) * 1000;
    last = t;
    return named(code, t, false);
  });
}

/** Which lines you can board at each stop, as indexes into `lines` ("route|dir"). */
export function linesByStop(tt) {
  const lines = [...new Set(tt.patterns.map(([route, dir]) => `${route}|${dir}`))];
  const index = new Map(lines.map((k, i) => [k, i])), at = {};
  for (const [route, dir, , codes] of tt.patterns) {
    for (const code of codes.slice(0, -1)) (at[code] ??= new Set()).add(index.get(`${route}|${dir}`)); // nobody boards at the last stop
  }
  return { lines, at };
}
