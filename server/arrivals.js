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
 * @param live Map of stopCode -> [{route, dir, dest, t}], or null when unavailable
 * @returns {{[stopCode]: {route, dir, times: {t, live, dest}[]}[]}} soonest line first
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
      if (v.t >= now - 30_000 && v.t <= now + WINDOW_MS) line(v.route, v.dir ?? usualDir(v.route)).live.push({ t: v.t, live: true, dest: v.dest });
    }
    for (const [pattern, service, secs] of tt.times[code]) {
      const [route, dir, dest] = tt.patterns[pattern];
      for (const d of days) {
        if (!d.services.has(service)) continue;
        for (const s of secs) {
          const t = d.start + s * 1000;
          if (t > now + WINDOW_MS) break;
          if (t >= now) line(route, dir).sched.push({ t, live: false, dest });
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
