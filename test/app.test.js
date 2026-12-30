import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceDay, activeServices, arrivalsFor, stopsAhead, allLines, lineStops, linesByStop } from '../server/arrivals.js';
import { parseStopMonitoring, createLive, parseAlerts, alertsFor, wideAlerts } from '../server/live.js';
import { buildPlaces, createSearch } from '../server/places.js';
import { projection, simplify, drawMap } from '../server/map.js';
import { splitCsv } from '../server/gtfs.js';
import { metres, sortStops, searchStops, upcoming, walkingUrls, mergeMatches, lineName, groupLines, onMap, mapCrop, zoomView, tappedStop, closestStops, closestByLine, lineCards, stopsForLines, favoriteStops, favoriteLines, favoriteCards, favoriteLineStops, suggestions, runningCards } from '../public/logic.js';

const at = (iso) => Date.parse(iso);
const tt = {
  calendar: { WK: { days: [false, true, true, true, true, true, false], start: '20260101', end: '20271231' } },
  exceptions: { 20261225: { WK: false, SUN: true } },
  patterns: [['38', 0, 'Ocean Beach'], ['N', 1, 'Downtown']],
  times: { 100: [[0, 'WK', [36000, 36600, 37200, 37800, 90000]], [1, 'WK', [36300]]] },
};

test('service day starts at local midnight, and survives DST', () => {
  assert.equal(serviceDay(at('2026-12-29T10:00:00-08:00')).start, at('2026-12-29T00:00:00-08:00'));
  assert.equal(serviceDay(at('2026-12-29T23:30:00-08:00')).date, '20261229');
  // Spring forward: GTFS time zero is 23:00 the night before
  assert.equal(serviceDay(at('2027-03-14T12:00:00-07:00')).start, at('2027-03-14T00:00:00-07:00'));
});
test('holiday exceptions replace normal service', () => {
  assert.deepEqual([...activeServices(tt, serviceDay(at('2026-12-25T10:00:00-08:00')))], ['SUN']);
});
test('scheduled arrivals, soonest line first', () => {
  const lines = arrivalsFor(tt, ['100', 'nope', '__proto__'], null, at('2026-12-29T10:02:00-08:00'));
  assert.deepEqual(Object.keys(lines), ['100']);
  assert.deepEqual(lines[100].map((l) => l.route), ['N', '38']);
  assert.equal(lines[100][1].times[0].t, at('2026-12-29T10:10:00-08:00'));
});
test("after midnight, yesterday's late trips still show", () => {
  const lines = arrivalsFor(tt, ['100'], null, at('2026-12-30T00:50:00-08:00'));
  assert.equal(lines[100][0].times[0].t, at('2026-12-30T01:00:00-08:00'));
});
test('live predictions replace overlapping scheduled trips', () => {
  const live = new Map([['100', [{ route: '38', dir: 0, dest: 'Beach', t: at('2026-12-29T10:13:00-08:00') }]]]);
  const l = arrivalsFor(tt, ['100'], live, at('2026-12-29T10:02:00-08:00'))[100].find((x) => x.route === '38');
  assert.deepEqual(l.times.map((x) => [x.t, x.live]), [
    [at('2026-12-29T10:13:00-08:00'), true], [at('2026-12-29T10:20:00-08:00'), false], [at('2026-12-29T10:30:00-08:00'), false],
  ]);
});

const visit = (o, call) => ({ MonitoringRef: '100', MonitoredVehicleJourney: { LineRef: '38', DirectionRef: 'IB', DestinationName: 'Downtown', ...o,
  MonitoredCall: { StopPointRef: '100', ExpectedArrivalTime: '2026-12-29T18:10:00Z', ExpectedDepartureTime: null, ...call } } });
const feed = { ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: [visit({}), visit({ DestinationRef: '100' }), visit({}, { ExpectedArrivalTime: null })] } } };
test('511 feed: skips trips ending here and visits without a prediction', async () => {
  assert.deepEqual((await parseStopMonitoring([JSON.stringify(feed)])).byStop.get('100'), [{ route: '38', dir: 1, dest: 'Downtown', t: at('2026-12-29T18:10:00Z'), trip: '' }]);
});
test('511 is polled once for simultaneous visitors; failures fall back and hide the key', async () => {
  let calls = 0;
  const ok = createLive('k', { fetchImpl: async () => { calls++; return new Response('\uFEFF' + JSON.stringify(feed)); } });
  const [a] = await Promise.all([ok.get(), ok.get(), ok.get()]);
  assert.equal(calls, 1);
  assert.equal(a.byStop.size, 1);
  const logs = [];
  const bad = createLive('sekrit', { fetchImpl: async () => new Response('', { status: 429 }), log: (m) => logs.push(m) });
  assert.equal(await bad.get(), null);
  assert.equal(await bad.get(), null);
  assert.equal(logs.length, 1);
  assert.ok(!logs[0].includes('sekrit'));
});
test('csv quoting', () => assert.deepEqual(splitCsv('a,"b, ""c""",d'), ['a', 'b, "c"', 'd']));
test('sorting, distance and search', () => {
  assert.ok(Math.abs(metres(37.7599, -122.4148, 37.7689, -122.4148) - 1001) < 3);
  const s = (code, name, dist, t) => ({ code, name, dist, lines: t ? [{ times: [{ t }] }] : [] });
  const stops = [s('1', '24th St & Church', 50, 900), s('2', '4th St & King', 90, 100), s('3', 'Aa St', 10, 0)];
  const order = (by) => sortStops(stops, by).map((x) => x.code).join('');
  assert.equal(order('distance'), '312');
  assert.equal(order('soonest'), '213');
  assert.equal(searchStops(stops, 'church and 24th')[0].code, '1');
  assert.deepEqual(upcoming([{ times: [{ t: 0 }] }], 100_000), []);
});
test('511 feed parses the same however it is chunked, and rejects bad feeds', async () => {
  const tricky = JSON.stringify({ ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: [
    visit({ DestinationName: 'A "}]{ \\\\' }), visit({ LineRef: 'T', DirectionRef: 'N' })] } } });
  const whole = await parseStopMonitoring([tricky]);
  assert.equal(whole.byStop.get('100').length, 2);
  assert.equal(whole.byStop.get('100')[1].dir, null);
  for (let n = 1; n < 60; n++) {
    assert.deepEqual(await parseStopMonitoring(tricky.match(new RegExp(`[^]{1,${n}}`, 'g'))), whole);
  }
  await assert.rejects(parseStopMonitoring([tricky.slice(0, -40)]), /cut off/);
  await assert.rejects(parseStopMonitoring(['{"error":1}']), /Unexpected/);
});
test('north/south lines take the direction their stop serves', () => {
  const live = new Map([['100', [{ route: 'N', dir: null, dest: 'X', t: at('2026-12-29T10:04:00-08:00') }]]]);
  const n = arrivalsFor(tt, ['100'], live, at('2026-12-29T10:02:00-08:00'))[100].filter((l) => l.route === 'N');
  assert.deepEqual(n.map((l) => [l.dir, l.times[0].live]), [[1, true]]);
});
test('walking directions for Apple Maps, Google Maps and the embedded map', () => {
  const gps = { lat: 37.76512345, lon: -122.41971234, label: null }, to = { lat: 37.7, lon: -122.4 };
  const params = (u) => Object.fromEntries(new URL(u).searchParams);
  const a = walkingUrls(gps, to, '');
  assert.deepEqual(params(a.apple), { daddr: '37.7,-122.4', dirflg: 'w' });
  assert.deepEqual(params(a.google), { api: '1', travelmode: 'walking', destination: '37.7,-122.4' });
  assert.equal(a.embed, null);
  const b = walkingUrls({ ...gps, label: '2300 Mission St' }, to, 'k');
  assert.equal(params(b.apple).saddr, '37.76512,-122.41971');
  assert.equal(params(b.google).origin, '37.76512,-122.41971');
  assert.deepEqual(params(b.embed), { key: 'k', origin: '37.76512,-122.41971', destination: '37.7,-122.4', mode: 'walking', units: 'imperial' });
});

const search = createSearch(buildPlaces(
  `"address_number","street_name","street_type","latitude","longitude","complete_landmark_name"
"2300","MISSION","ST","37.7601","-122.4193",
"2304","MISSION","ST","37.7602","-122.4193",
"230","MISSISSIPPI","ST","37.7633","-122.3949",
"500","03RD","ST","37.7800","-122.3950",
"500","03RD","AVE","37.7790","-122.4600",
"100","OFARRELL","ST","37.7860","-122.4070",
"1","THE EMBARCADERO",,"37.7930","-122.3920","Big, Tall Pier"
"9","NOWHERE","ST",,,`,
  `"cnn","st_name","st_type","the_geom"
"1","MISSION","ST","POINT (-122.419 37.765)"
"1","16TH","ST","POINT (-122.419 37.765)"
"2","MISSION","ST","POINT (-122.41 37.75)"
"2","101 OFF","RAMP","POINT (-122.41 37.75)"`,
));
const names = (q) => search(q).map((p) => p.name);
test('address completion', () => {
  assert.deepEqual(search('2300 mission'), [{ kind: 'Address', name: '2300 Mission St', lat: 37.7601, lon: -122.4193 }]);
  assert.deepEqual(names('2300 Mission Street #4, San Francisco, CA 94110'), ['2300 Mission St']);
  assert.deepEqual(names('500 3rd').sort(), ['500 3rd Ave', '500 3rd St']);
  assert.deepEqual(names('500 third avenue'), ['500 3rd Ave']);
  assert.deepEqual(names('23 miss'), ['2300 Mission St', '2304 Mission St', '230 Mississippi St']);
  assert.deepEqual(names('2306 mission'), ['2304 Mission St'], 'closest door when the number does not exist');
  assert.deepEqual(names("100 o'farrell"), ["100 O'Farrell St"]);
  assert.deepEqual(names('1 embarcadero'), ['1 The Embarcadero']);
  assert.deepEqual(names('tall pier'), ['Big, Tall Pier']);
});
test('intersections in any order and wording', () => {
  for (const q of ['mission & 16th', 'Mission St and 16th St', 'mission/16', 'mission 16th']) assert.deepEqual(names(q), ['Mission St & 16th St'], q);
  assert.deepEqual(names('16th at mission'), ['16th St & Mission St']);
  for (const q of ['', '&', 'zz', '9 nowhere', '((((', '5 & 5 & 5']) assert.deepEqual(names(q), [], q);
});
test('stops and corners merge without duplicates', () => {
  const stop = { name: 'Church St & 24th St', lat: 1, lon: 2 }, corner = { kind: 'Corner', name: '24th St & Church St' };
  assert.deepEqual(mergeMatches('24th church', [stop], [corner]).map((m) => m.kind), ['Stop']);
  assert.deepEqual(mergeMatches('24 church', [stop], [{ kind: 'Address', name: '24 Church St' }]).map((m) => m.kind), ['Address', 'Stop']);
});

const line = {
  names: { 1: ['First', 0, 0], 2: ['Second', 0, 0], 3: ['Third', 0, 0], 4: ['Last', 0, 0] },
  patterns: [['9', 0, 'Last', ['1', '2', '3', '4'], [0, 60, 180, 240]], ['9', 0, 'Third', ['1', '2', '3'], [0, 60, 180]]],
  times: {
    1: [[0, 'WK', [36000, 39600]], [1, 'WK', [37000]]],
    2: [[0, 'WK', [36060, 39800]], [1, 'WK', [37060]]], // the later trip is slower
    3: [[0, 'WK', [36180, 40100]]],
  },
};
const ahead = (o, trips = null) => stopsAhead(line, trips, { stop: '1', route: '9', dir: 0, ...o }).map((s) => [s.name, s.t, s.live]);
const day0 = at('2026-12-29T00:00:00-08:00');
test('stops ahead of a scheduled trip use its own times and its own last stop', () => {
  assert.deepEqual(ahead({ pattern: 0, t: day0 + 39600e3 }), [
    ['Second', day0 + 39800e3, false], ['Third', day0 + 40100e3, false], ['Last', day0 + 40160e3, false]]);
  assert.deepEqual(ahead({ pattern: 1, t: day0 + 37000e3 }).map((s) => s[0]), ['Second', 'Third']);
  assert.deepEqual(ahead({ stop: '99', t: day0 }), []);
  assert.deepEqual(ahead({ stop: '__proto__', t: day0 }), []);
});
test('stops ahead of a live vehicle come from its own predictions', () => {
  const trips = new Map([['x', [{ stop: '3', t: 900 }, { stop: '1', t: 500 }, { stop: '2', t: 700 }]]]);
  assert.deepEqual(ahead({ trip: 'x', t: 500 }, trips), [['Second', 700, true], ['Third', 900, true]]);
  assert.deepEqual(ahead({ trip: 'gone', t: day0 }, trips).map((s) => s[0]), ['Second', 'Third', 'Last'], 'falls back to the usual route');
});

test('map: the pin frame agrees with where stops are drawn', () => {
  const stops = [['1', 'A', 37.70, -122.50], ['2', 'B', 37.80, -122.38], ['3', 'C', 37.76, -122.42]];
  const { xy, frame, height } = projection(stops);
  for (const [, , lat, lon] of stops) {
    const [x, y] = xy(lon, lat);
    assert.ok(Math.abs((lon - frame.west) * frame.perLon * 1200 - x) < 0.01);
    assert.ok(Math.abs((frame.north - lat) * frame.perLat * height - y) < 0.01);
    assert.ok(x > 0 && x < 1200 && y > 0 && y < height);
  }
  const route = { name: '<9>', color: '005B95', text: 'FFFFFF', type: 3 };
  const svg = drawMap({ stops, routes: { 9: route } }, [{ route: '9', points: [[-122.5, 37.7], [-122.38, 37.8]] }], []);
  assert.ok(svg.includes(`stroke="#${route.color}"`) && !svg.includes('NaN'), 'the line is drawn');
  assert.ok(!svg.includes('<text') && !svg.includes(route.name), 'without its name');
  assert.ok(!svg.includes('prefers-color-scheme'), 'it never picks its own colours');
});
test('simplify keeps corners and drops points on a straight line', () => {
  assert.deepEqual(simplify([[0, 0], [5, 0.1], [10, 0], [10, 10]], 0.5), [[0, 0], [10, 0], [10, 10]]);
});

test('browsing lines: usual route, next departures, and whether it is running', () => {
  const net = { ...line, calendar: tt.calendar, exceptions: {}, routes: { 9: { name: '9', long: 'X', type: 3 }, Z: { name: 'Z', long: 'Unused', type: 3 } } };
  const ten = at('2026-12-29T09:59:00-08:00');
  const [d, ...rest] = lineStops(net, '9', null, ten);
  assert.equal(rest.length, 0);
  assert.deepEqual([d.dest, d.stops.map((s) => s.name)], ['Last', ['First', 'Second', 'Third', 'Last']]);
  assert.deepEqual(d.stops.map((s) => s.t && (s.t - ten) / 1000), [60, 120, 240, null]);
  assert.deepEqual(allLines(net, null, ten).map((l) => [l.id, l.running]), [['9', true]]);
  assert.equal(allLines(net, null, at('2026-12-29T03:00:00-08:00'))[0].running, false);
  assert.equal(allLines(net, new Map([['1', [{ route: '9' }]]]), at('2026-12-29T03:00:00-08:00'))[0].running, true);
});
test('line names and groups', () => {
  assert.equal(lineName("O'SHAUGHNESSY-18TH ST"), "O'Shaughnessy-18th St");
  assert.equal(lineName('BART EARLY BIRD'), 'BART Early Bird');
  const g = Object.fromEntries(groupLines([['14R', 'MISSION RAPID', 3], ['5', 'FULTON', 3], ['14', 'MISSION', 3], ['J', 'CHURCH', 0], ['CA', 'X', 5], ['NBUS', 'JUDAH BUS', 3], ['90', 'SAN BRUNO OWL', 3]]
    .map(([name, long, type]) => ({ name, long, type }))).map(([k, v]) => [k, v.map((l) => l.name).join()]));
  assert.deepEqual(Object.values(g), ['J', 'CA', '14R', '5,14', '90,NBUS']);
});

test('service alerts: only current ones, for the lines and stops shown', () => {
  const alert = (Id, text, on, Start = 0, End = 0, more = text) => ({ Id, Alert: { ActivePeriods: [{ Start, End }], InformedEntities: on.map(([RouteId, StopId]) => ({ AgencyId: 'SF', RouteId, StopId })),
    HeaderText: { Translations: [{ Text: 'x', Language: 'es' }, { Text: text, Language: 'en' }] }, DescriptionText: { Translations: [{ Text: more, Language: 'en' }] } } });
  const many = Array.from({ length: 20 }, (_, i) => ['T', String(i)]);
  const all = parseAlerts({ Entities: [
    alert('a', '27 stop closed', [['27', '100']]), alert('b', 'T delay', many, 0, 0, 'Door issue'), alert('c', 'Expired', [['27', '100']], 0, 50),
    alert('d', 'Later', [['27', '100']], 9e9), alert('e', 'Storm', [[undefined, undefined]]), alert('f', '', [['27', '100']]), { Id: 'g', Alert: null }] });
  const got = (r, s) => alertsFor(all, r, s, 100_000).map((a) => [a.id, a.stops.join()]);
  assert.deepEqual(got(['27'], ['5']), [], 'a notice for a stop that is not shown stays out');
  assert.deepEqual(got([], ['100']), [['a', '100']], 'a closed stop still warns when nothing is due there');
  assert.deepEqual(got(['T'], ['5']), [['b', '5']]);
  assert.deepEqual(got(['T'], ['99']), [], 'a delay elsewhere on the line stays out');
  assert.deepEqual(got(['27'], ['5']), [], 'nor does it show for other lines at its stops');
  assert.deepEqual(alertsFor(all, ['T'], ['5', '100'], 100_000).map((a) => a.wide), [false, true]);
  assert.equal(alertsFor(all, ['T'], ['5'], 100_000)[0].detail, 'Door issue');
  const line = parseAlerts({ Entities: [alert('h', 'No J today', [['J', undefined]])] });
  assert.equal(alertsFor(line, ['J'], ['5'], 100_000).length, 1, 'an alert naming no stop follows its line');
  assert.equal(alertsFor(line, ['N'], ['5'], 100_000).length, 0);
  assert.deepEqual(alertsFor(null, ['T'], []), []);
  assert.deepEqual(wideAlerts(all, 100_000).map((a) => [a.id, a.general]), [['b', false], ['e', true]], 'the Alerts tab leaves out stop notices');
  const lifts = parseAlerts({ Entities: [alert('i', 'Elevators', ['J', 'K', 'L', 'M', 'N'].flatMap((l) => [[l, '1'], [l, '2'], [l, '3'], [l, '4'], [l, '5'], [l, '6'], [l, '7']]))] });
  assert.equal(alertsFor(lifts, ['J'], ['1'], 100_000).length, 0, 'system-wide news stays in its tab');
  assert.equal(wideAlerts(lifts, 100_000)[0].general, true);
  assert.throws(() => parseAlerts({ error: 1 }), /Unexpected/);
});

test('close-up map keeps the search radius in view, centred on you', () => {
  const stops = [['1', 'A', 37.70, -122.50], ['2', 'B', 37.80, -122.38]];
  const { frame, xy } = projection(stops), me = { lat: 37.76, lon: -122.42 };
  const p = onMap(frame, me), q = xy(me.lon, me.lat);
  assert.ok(Math.hypot(p.x - q[0], p.y - q[1]) < 0.01);
  for (const radius of [400, 800, 1600]) {
    const c = mapCrop(frame, me, radius, 343, 192), north = onMap(frame, { lat: me.lat + radius / 111_195, lon: me.lon });
    assert.ok(Math.abs(c.x + c.w / 2 - p.x) < 0.2 && Math.abs(c.y + c.h / 2 - p.y) < 0.2);
    assert.ok(north.y > c.y, `${radius} m fits`);
    assert.ok(343 / c.w <= 1.71 && Math.abs(343 / c.w - 192 / c.h) < 0.02);
  }
  assert.equal(mapCrop(frame, { lat: 40.7, lon: -74 }, 400, 343, 192), null);
});

test('by line: each line once per direction, at its closest stop with something due', () => {
  const l = (route, dir) => ({ route, dir, times: [{ t: 1 }] });
  const stops = [{ code: 'far', dist: 9, lines: [l('14', 1), l('9', 0)] }, { code: 'mid', dist: 5, lines: [l('14', 0), l('14', 1)] }, { code: 'none', dist: 1, lines: [] }, { code: 'out', dist: 2, lines: [l('14', 0), l('J', 0)] }];
  assert.deepEqual(closestByLine(stops, (id) => id).map((s) => `${s.lines[0].route} ${s.lines[0].dir} ${s.code}`), ['9 0 far', '14 1 mid', '14 0 out', 'J 0 out']);
  assert.deepEqual(closestStops(stops).map((s) => `${s.code}:${s.lines.map((x) => `${x.route} ${x.dir}`)}`), ['out:14 0,J 0', 'mid:14 1', 'far:9 0']);
  assert.deepEqual(lineCards(closestByLine(stops, (id) => id)).map(([route, at]) => `${route} ${at.map((x) => x.code)}`), ['9 far', '14 mid,out', 'J out'], 'one card a line');
  const due = [{ code: 'a', dist: 1, lines: [{ route: '14', dir: 1, times: [{ t: 9 }] }, { route: '14', dir: 0, times: [{ t: 3 }] }] }, { code: 'b', dist: 2, lines: [{ route: '9', dir: 0, times: [{ t: 5 }] }, { route: '14', dir: 1, times: [{ t: 1 }] }] }];
  assert.deepEqual(sortStops(closestByLine(due, (id) => id), 'soonest').map((s) => `${s.lines[0].route} ${s.lines[0].dir} ${s.code}`), ['14 0 a', '9 0 b', '14 1 a'], 'soonest first, one direction each');
  assert.equal(stops[0].lines.length, 2, 'the original is untouched');
});

test('by line: asks about the nearest stops plus the closest on every other line', () => {
  const me = { lat: 37.76, lon: -122.42 };
  const stops = Array.from({ length: 60 }, (_, i) => ({ code: String(i), lat: me.lat + i * 1e-5, lon: me.lon, serves: i === 50 || i === 55 ? ['9|1'] : ['14|0'] }));
  assert.deepEqual(stopsForLines(stops, me, 1600).map((s) => s.code).slice(39), ['39', '50']);
  assert.equal(stopsForLines(stops, me, 0).length, 1);
  const { lines, at } = linesByStop({ patterns: [['14', 0, 'X', ['a', 'b', 'c'], []], ['14', 1, 'Y', ['c', 'a'], []]] });
  assert.deepEqual(Object.fromEntries(Object.entries(at).map(([k, v]) => [k, [...v].map((i) => lines[i])])), { a: ['14|0'], b: ['14|0'], c: ['14|1'] });
});

test('favorites: a starred stop has every line, a starred line only itself', () => {
  const stops = { 1: { code: '1', name: 'A' }, 2: { code: '2', name: 'B' } };
  const due = { 1: [{ route: '14', dir: 0 }, { route: '49', dir: 0 }], 2: [{ route: '14', dir: 1 }, { route: '14', dir: 0 }] };
  const got = (favs, at = (c) => due[c]) => favoriteStops(favs, (c) => stops[c], at);
  const [b, a] = got(['2|14|1', '1', 'gone', '2|33|0']);
  assert.deepEqual([b.code, b.whole, b.lines, b.idle], ['2', false, [{ route: '14', dir: 1 }], [{ route: '33', dir: 0 }]]);
  assert.deepEqual([a.code, a.whole, a.lines.length, a.idle], ['1', true, 2, []]);
  assert.equal(got(['1', '1|14|0']).length, 1, 'a stop and its line are one entry');
  assert.deepEqual(got(['1|14|0'], () => undefined)[0].idle, [], 'nothing is called idle before times load');
});

test('zooming keeps the point under the fingers still, within limits', () => {
  const v = { x: 100, y: 50, w: 400, h: 200 }, z = zoomView(v, 2, 0.25, 0.75, 50, 400);
  assert.deepEqual([z.w, z.h], [200, 100]);
  assert.equal(z.x + 0.25 * z.w, v.x + 0.25 * v.w);
  assert.equal(z.y + 0.75 * z.h, v.y + 0.75 * v.h);
  assert.equal(zoomView(v, 100, 0.5, 0.5, 50, 400).w, 50);
  assert.deepEqual(zoomView(v, 0.1, 0.5, 0.5, 50, 400), v);
});

test('starred lines: inbound and outbound, each at its closest stop with something due', () => {
  const me = { lat: 37.76, lon: -122.42 }, at = (code, n, ...serves) => ({ code, lat: me.lat + n * 1e-3, lon: me.lon, serves });
  const stops = [at('far', 9, '14|1', '14|0'), at('in', 2, '14|1'), at('rare', 1, '14|1'), at('out', 3, '14|0', '1|0'), at('x', 0, '9|1')];
  const due = { far: [{ route: '14', dir: 1 }, { route: '14', dir: 0 }], in: [{ route: '14', dir: 1 }], rare: [], out: [{ route: '14', dir: 0 }], x: [] };
  const show = (favs, look = (c) => due[c]) => favoriteLines(favs, stops, me, look).map((s) => `${s.code} ${s.lines.length ? 'due' : 'idle'} ${(s.lines[0] ?? s.idle[0]).dir}`);
  assert.deepEqual(show(['line:14', 'in|14|1']), ['in due 1', 'out due 0'], 'skips a closer stop only rarer trips use');
  assert.deepEqual(show(['line:1']), ['out idle 0'], 'a one-way line has one entry');
  assert.deepEqual(show(['line:14'], () => undefined), [], 'waits for times');
  assert.deepEqual(favoriteLineStops(['line:14'], stops, me), ['rare', 'in', 'far', 'out']);
  assert.deepEqual(favoriteStops(['line:14'], () => undefined, () => []), [], 'not mistaken for a stop');
});

test('suggestions: the closest lines and stops, each once', () => {
  const me = { lat: 37.76, lon: -122.42 }, at = (code, n, ...serves) => ({ code, lat: me.lat + n * 1e-3, lon: me.lon, serves });
  const stops = [at('c', 3, '22|0', '9|1'), at('a', 1, '14|1', '14|0'), at('b', 2, '14|1', '49|1'), at('away', 90, 'N|0')];
  assert.deepEqual(suggestions(stops, me, [], 2), ['line:14', 'line:49', 'line:22', 'line:9', 'a', 'b']);
  assert.deepEqual(suggestions(stops, me, ['line:14', 'a', 'b|14|1'], 2), ['line:49', 'line:22', 'line:9', 'b', 'c'], 'the next closest replace starred ones');
  assert.deepEqual(suggestions(stops, { lat: 40.7, lon: -74 }, []), [], 'none from out of town');
  const card = (route, ...lines) => [route, [{ lines }]];
  assert.deepEqual(runningCards([card('1'), card('2', {}), card('3', {}), card('4', {})], 2).map((c) => c[0]), ['2', '3']);
});
test('favorite lines as cards: whole lines join lines starred at one stop', () => {
  const me = { lat: 37.76, lon: -122.42 }, at = (code, n, ...serves) => ({ code, lat: me.lat + n * 1e-3, lon: me.lon, serves });
  const stops = [at('near', 1, '14|1', '9|0'), at('far', 9, '14|1')], due = { near: [{ route: '14', dir: 1 }], far: [{ route: '14', dir: 1 }] };
  const show = (favs, origin = me, look = (c) => due[c]) => favoriteCards(favs, stops, origin, look).map(([route, rows]) => `${route} ${rows.map((s) => s.code + (s.starred ? '*' : ''))}`);
  assert.deepEqual(show(['near', 'far|14|1', 'near|9|0', 'line:14', 'near|14|1']), ['14 far*,near*', '9 near*'], 'a stop is listed once a line');
  assert.deepEqual(show(['line:14']), ['14 near']);
  assert.deepEqual(show(['line:14', 'far|14|1'], null), ['14 far*'], 'whole lines need a location');
  assert.deepEqual(show(['far|14|1'], me, () => undefined), [], 'waits for times');
});
test('map taps: the nearest stop within a fingertip', () => {
  const tap = (...gaps) => tappedStop(gaps, (g) => g);
  assert.equal(tap(10, 2), 2);
  assert.equal(tap(30, 18), 18);
  assert.equal(tap(40, 30), null);
});

