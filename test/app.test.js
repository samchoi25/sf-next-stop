import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceDay, activeServices, arrivalsFor } from '../server/arrivals.js';
import { parseStopMonitoring, createLive } from '../server/live.js';
import { buildPlaces, createSearch } from '../server/places.js';
import { splitCsv } from '../server/gtfs.js';
import { metres, sortStops, searchStops, upcoming, walkingUrls, mergeMatches } from '../public/logic.js';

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
  assert.deepEqual((await parseStopMonitoring([JSON.stringify(feed)])).get('100'), [{ route: '38', dir: 1, dest: 'Downtown', t: at('2026-12-29T18:10:00Z') }]);
});
test('511 is polled once for simultaneous visitors; failures fall back and hide the key', async () => {
  let calls = 0;
  const ok = createLive('k', { fetchImpl: async () => { calls++; return new Response('\uFEFF' + JSON.stringify(feed)); } });
  const [a] = await Promise.all([ok.get(), ok.get(), ok.get()]);
  assert.equal(calls, 1);
  assert.equal(a.size, 1);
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
  assert.equal(order('name'), '213');
  assert.equal(searchStops(stops, 'church and 24th')[0].code, '1');
  assert.deepEqual(upcoming([{ times: [{ t: 0 }] }], 100_000), []);
});
test('511 feed parses the same however it is chunked, and rejects bad feeds', async () => {
  const tricky = JSON.stringify({ ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: [
    visit({ DestinationName: 'A "}]{ \\\\' }), visit({ LineRef: 'T', DirectionRef: 'N' })] } } });
  const whole = await parseStopMonitoring([tricky]);
  assert.equal(whole.get('100').length, 2);
  assert.equal(whole.get('100')[1].dir, null);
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
