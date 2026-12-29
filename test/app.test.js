import test from 'node:test';
import assert from 'node:assert/strict';
import { serviceDay, activeServices, arrivalsFor } from '../server/arrivals.js';
import { parseStopMonitoring, createLive } from '../server/live.js';
import { splitCsv } from '../server/gtfs.js';
import { metres, sortStops, searchStops, upcoming } from '../public/logic.js';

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
