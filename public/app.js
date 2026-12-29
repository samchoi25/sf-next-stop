import { metres, distanceText, walkMinutes, nearby, upcoming, sortStops, searchStops, walkingUrls, mergeMatches, lineName, groupLines, onMap, mapCrop } from './logic.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 30_000;
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let all = [], routes = {}, mapsKey = '', mapFrame = null;
let origin = null;       // { lat, lon, label } ; label is null for GPS
let near = [];
let board = null;        // last arrivals response
let clockSkew = 0;       // server clock minus ours
let error = '';
let watchId = null, request = 0;
const loaded = loadStops();

function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
}

async function loadStops() {
  const res = await fetch('/api/stops');
  if (!res.ok) throw new Error('stops');
  const d = await res.json();
  routes = d.routes;
  mapsKey = d.mapsKey;
  mapFrame = d.mapFrame;
  $('map-show').hidden = !mapFrame;
  all = d.stops.map(([code, name, lat, lon]) => ({ code, name, lat, lon }));
}

async function setOrigin(next) {
  origin = next;
  try {
    await loaded;
  } catch {
    error = "Couldn't load the stop list. Check your connection and reload.";
    return render();
  }
  pickStops();
}

function pickStops() {
  if (!origin || !all.length) return;
  const codes = near.map((s) => s.code).join();
  near = nearby(all, origin, Number($('radius').value));
  render();
  if (near.map((s) => s.code).join() !== codes || !board) refresh();
}

async function refresh() {
  if (location.hash) return refreshLines();
  if (!near.length) return;
  const mine = ++request;
  try {
    const res = await fetch(`/api/arrivals?stops=${near.map((s) => s.code).join()}`);
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    if (mine !== request) return; // a newer request has taken over
    board = data;
    for (const row of expanded.values()) row.stale = true; // their times moved too
    clockSkew = data.now - Date.now();
    error = '';
    if (data.livePending) setTimeout(() => { if (mine === request) refresh(); }, 5000);
  } catch {
    if (mine !== request) return;
    error = board
      ? "Couldn't refresh. These times may be out of date. Trying again shortly."
      : "Couldn't load departures. Trying again shortly.";
  }
  render();
}

// Expanded lines: "stop|route|dir" -> { vehicle, stops, failed, stale, scroll, list }
const expanded = new Map();
const vehicleId = (x) => (x.trip ? `live ${x.trip}` : `${x.pattern} ${x.t}`);

async function loadAhead(key, stop, line) {
  const row = expanded.get(key), first = line.times[0];
  row.vehicle = vehicleId(first);
  row.stale = false;
  const params = new URLSearchParams({ stop, route: line.route, dir: line.dir, t: first.t });
  if (first.trip) params.set('trip', first.trip);
  if (first.pattern !== undefined) params.set('pattern', first.pattern);
  let stops = null;
  try {
    const res = await fetch(`/api/ahead?${params}`);
    if (res.ok) ({ stops } = await res.json());
  } catch { /* shown as failed below */ }
  if (expanded.get(key) !== row || row.vehicle !== vehicleId(first)) return; // closed, or a newer vehicle leads
  if (stops) row.stops = stops;
  row.failed = !stops && !row.stops;
  render();
}

let lastScroll = 0;
function aheadList(row, now) {
  if (!row.stops) return el('p', { className: 'ahead-note', textContent: row.failed ? "Couldn't load the stops ahead. Close and reopen this line to try again." : 'Loading stops…' });
  const left = row.stops.filter((s) => s.t > now - 30_000);
  if (!left.length) return el('p', { className: 'ahead-note', textContent: 'No more stops after this one.' });
  const list = el('ol', { className: 'ahead' }, ...left.map((s) => {
    const min = Math.max(0, Math.floor((s.t - now) / 60_000));
    const b = el('button', { type: 'button', onclick: () => { choose(s); scrollTo(0, 0); } },
      el('span', { textContent: s.name }), el('small', { className: s.live ? 'is-live' : '', textContent: `${min} min` }));
    b.setAttribute('aria-label', `${s.name}, ${min} minutes. Show departures near here`);
    b.dataset.focus = `ahead ${s.code}`;
    return el('li', {}, b);
  }));
  list.addEventListener('scroll', () => { lastScroll = Date.now(); }, { passive: true });
  row.list = list;
  return list;
}

function routeBadge(r) {
  const badge = el('span', { className: `badge${r.name.length > 3 ? ' long' : ''}`, textContent: r.name });
  badge.style.background = `#${r.color}`;
  badge.style.color = `#${r.text}`;
  return badge;
}

const ALERTS_SHOWN = 3;
let allAlerts = false;
function alertItem(a, where = false) {
  // Many notices already start with their line numbers; don't say it twice.
  const said = a.routes.length > 0 && a.text.startsWith(routes[a.routes[0]]?.name ?? a.routes[0]);
  const badges = a.routes.length && a.routes.length <= 4 && !said
    ? [el('span', { className: 'alert-lines' }, ...a.routes.map((r) => routeBadge(routes[r] ?? { name: r, color: '444444', text: 'FFFFFF' })))] : [];
  const text = el('p', {}, a.text);
  if (a.detail) text.append(el('small', { textContent: a.detail }));
  if (where && a.at.length) text.append(el('small', { textContent: `At ${a.at.slice(0, 3).join('; ')}${a.at.length > 3 ? ` and ${a.at.length - 3} more` : ''}` }));
  return el('li', {}, ...badges, text);
}

/** A list of notices; long ones start short. `redraw` runs after "Show all". */
function alertPanel(alerts, redraw) {
  if (!alerts.length) return [];
  const shown = allAlerts ? alerts : alerts.slice(0, ALERTS_SHOWN);
  const box = el('section', { className: 'alerts' }, el('h3', { textContent: 'Service alerts' }), el('ul', {}, ...shown.map((a) => alertItem(a, true))));
  box.setAttribute('aria-label', 'Service alerts');
  if (alerts.length > ALERTS_SHOWN) {
    const more = el('button', { type: 'button', textContent: allAlerts ? 'Show fewer' : `Show all ${alerts.length}`, onclick: () => { allAlerts = !allAlerts; redraw(); } });
    more.dataset.focus = 'alerts';
    box.append(more);
  }
  return [box];
}
const stopAlerts = (alerts, code) => alerts.filter((a) => a.stops.includes(code));

function lineRow(line, now, stop) {
  const r = routes[line.route] ?? { name: line.route, long: '', color: '444444', text: 'FFFFFF' };
  const mins = (t) => Math.max(0, Math.floor((t - now) / 60_000));
  const [first, ...rest] = line.times;
  const m = mins(first.t);
  const badge = routeBadge(r);

  const next = el('span', { className: `next${first.live ? ' is-live' : ''}` });
  if (m === 0) next.append('Now');
  else next.append(String(m), el('i', { textContent: ' min' }));
  const times = el('div', { className: 'times' }, next);
  if (rest.length) times.append(el('span', { className: 'later', textContent: `then ${rest.map((x) => mins(x.t)).join(', ')}` }));

  const direction = line.dir === 1 ? 'Inbound' : 'Outbound';
  const key = `${stop}|${line.route}|${line.dir}`, row = expanded.get(key);
  const button = el('button', { type: 'button', className: 'line', onclick: () => {
    if (expanded.delete(key)) return render();
    expanded.set(key, {});
    loadAhead(key, stop, line);
    render();
  } }, badge,
    el('div', { className: 'dest' }, first.dest || r.long,
      el('small', {}, `${direction}, `, el('span', { className: first.live ? 'is-live' : '', textContent: first.live ? 'live' : 'scheduled' }))),
    times);
  button.setAttribute('aria-expanded', String(Boolean(row)));
  button.dataset.focus = key;
  if (!row) return el('li', {}, button);
  if (row.stale || row.vehicle !== vehicleId(first)) loadAhead(key, stop, line);
  return el('li', {}, button, aheadList(row, now));
}

function stopRow(s, now) {
  const walk = walkMinutes(s.dist);
  const map = el('a', {
    href: walkingUrls(origin, s).google,
    target: '_blank', rel: 'noopener noreferrer', textContent: `${walk} min walk`,
    onclick: (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || !$('walk').showModal) return; // let the link work normally
      e.preventDefault();
      showWalk(s, walk);
    },
  });
  map.dataset.focus = 'walk';
  map.setAttribute('aria-label', `${walk} min walk, choose a maps app for directions to ${s.name}`);
  const title = el('button', { type: 'button', textContent: s.name, title: 'Show on the map' });
  title.dataset.focus = 'name';
  const row = el('li', { className: 'stop' },
    el('h2', {}, title),
    el('p', { className: 'meta' }, `${distanceText(s.dist)}, `, map, `, stop ${s.code}`));
  const notices = stopAlerts(board?.alerts ?? [], s.code);
  if (notices.length) row.append(el('ul', { className: 'alerts at-stop' }, ...notices.map((a) => alertItem(a))));
  if (s.lines.length) row.append(el('ul', { className: 'lines' }, ...s.lines.map((l) => lineRow(l, now, s.code))));
  else if (s.known) row.append(el('p', { className: 'none', textContent: 'Nothing due in the next 90 minutes.' }));
  return row;
}

// The close-up map: a crop of the same image around the origin, with the stops in
// the list marked. `chosen` was tapped and stays; `pointed` follows the mouse.
let chosen = null, pointed = null, crop = null;

function drawArea() {
  const box = $('area-map'), shut = store.get('map') === 'hidden';
  $('area').hidden = !mapFrame || !origin || !mapCrop(mapFrame, origin, 400, 100, 100);
  $('area').classList.toggle('shut', shut);
  $('area-toggle').textContent = shut ? 'Show map' : 'Hide map';
  $('area-toggle').setAttribute('aria-expanded', String(!shut));
  if ($('area').hidden || shut || !box.clientWidth) return markStop(); // the list still shows the choice
  crop = mapCrop(mapFrame, origin, Number($('radius').value), box.clientWidth, box.clientHeight);
  // An SVG view draws only this part, so phones never hold the whole city zoomed in.
  const src = `/map.svg#svgView(viewBox(${crop.x},${crop.y},${crop.w},${crop.h}))`;
  if ($('area-img').getAttribute('src') !== src) $('area-img').src = src;
  $('area-img').alt = `Map of the stops near ${origin.label ?? 'you'}`;
  const dot = (place, kind) => {
    const p = onMap(mapFrame, place), d = el('span', { className: `dot ${kind}` });
    d.style.left = `${((p.x - crop.x) / crop.w) * 100}%`;
    d.style.top = `${((p.y - crop.y) / crop.h) * 100}%`;
    return d;
  };
  $('area-dots').replaceChildren(...near.map((s) => {
    const d = dot(s, '');
    d.dataset.code = s.code;
    return d;
  }), dot(origin, 'you'));
  markStop();
}

function markStop() {
  const stop = near.find((s) => s.code === (pointed ?? chosen));
  for (const d of $('area-dots').children) d.classList.toggle('chosen', Boolean(stop) && d.dataset.code === stop.code);
  $('area-name').hidden = !stop;
  $('area-name').textContent = stop?.name ?? '';
  for (const row of $('stops').children) {
    const on = row.dataset.code === chosen;
    row.classList.toggle('chosen', on);
    row.querySelector('h2 button').setAttribute('aria-pressed', String(on));
  }
}

$('stops').addEventListener('click', (e) => {
  const code = e.target.closest('.stop')?.dataset.code;
  if (!code) return;
  chosen = chosen === code && e.target.closest('h2') ? null : code; // tap the name again to clear it
  pointed = null;
  markStop();
});
$('stops').addEventListener('pointerover', (e) => {
  if (e.pointerType !== 'mouse') return;
  pointed = e.target.closest('.stop')?.dataset.code ?? null;
  markStop();
});
$('stops').addEventListener('pointerleave', () => { pointed = null; markStop(); });
$('area-map').addEventListener('click', (e) => {
  const r = $('area-map').getBoundingClientRect(), scale = r.width / crop.w;
  const [hit] = near.map((s) => {
    const p = onMap(mapFrame, s);
    return { s, d: Math.hypot((p.x - crop.x) * scale - (e.clientX - r.left), (p.y - crop.y) * scale - (e.clientY - r.top)) };
  }).sort((a, b) => a.d - b.d);
  if (!hit || hit.d > 28) return;
  chosen = hit.s.code;
  markStop();
  document.querySelector(`.stop[data-code="${chosen}"]`)?.scrollIntoView({ block: 'start' });
});
$('area-toggle').addEventListener('click', () => { store.set('map', store.get('map') === 'hidden' ? 'shown' : 'hidden'); drawArea(); });
addEventListener('resize', () => { if (!location.hash) drawArea(); });

// The fixed map image. It opens whole; a tap zooms to that spot, another zooms out.
const ZOOMED = 1800;
function sizeMap(zoomed, fx = 0.5, fy = 0.5) {
  const box = $('map-scroll'), img = $('map-img');
  const shape = img.naturalWidth / img.naturalHeight || 0.92;
  const width = zoomed ? Math.max(ZOOMED, box.clientWidth * 1.8) : Math.min(box.clientWidth, box.clientHeight * shape);
  $('map-zoom').style.width = `${width}px`;
  $('map-zoom').setAttribute('aria-pressed', String(zoomed));
  $('map-zoom').setAttribute('aria-label', zoomed ? 'Zoom out' : 'Zoom in');
  $('map-hint').textContent = zoomed ? 'Drag to look around. Tap to zoom out.' : 'Tap the map to zoom in.';
  if (zoomed) box.scrollTo(fx * width - box.clientWidth / 2, (fy * width) / shape - box.clientHeight / 2);
}
$('map-show').addEventListener('click', async () => {
  const pin = $('map-pin'), img = $('map-img');
  const x = origin ? (origin.lon - mapFrame.west) * mapFrame.perLon : -1;
  const y = origin ? (mapFrame.north - origin.lat) * mapFrame.perLat : -1;
  pin.hidden = !(x >= 0 && x <= 1 && y >= 0 && y <= 1);
  pin.style.left = `${x * 100}%`;
  pin.style.top = `${y * 100}%`;
  const stop = near.find((s) => s.code === chosen);
  $('map-stop').hidden = !stop;
  if (stop) {
    const p = onMap(mapFrame, stop);
    $('map-stop').style.left = `${(p.x / mapFrame.width) * 100}%`;
    $('map-stop').style.top = `${(p.y / mapFrame.height) * 100}%`;
  }
  document.documentElement.classList.add('modal-open');
  $('map').showModal();
  img.src = '/map.svg';
  try { await img.decode(); } catch { $('map-hint').textContent = "Couldn't load the map. Close it and try again."; return; }
  sizeMap(false);
});
$('map-zoom').addEventListener('click', (e) => {
  const r = $('map-zoom').getBoundingClientRect(), byKey = e.detail === 0;
  sizeMap($('map-zoom').getAttribute('aria-pressed') !== 'true', byKey ? 0.5 : (e.clientX - r.left) / r.width, byKey ? 0.5 : (e.clientY - r.top) / r.height);
});
$('map-close').addEventListener('click', () => $('map').close());
$('map').addEventListener('click', (e) => { if (e.target === $('map')) $('map').close(); });
$('map').addEventListener('close', () => document.documentElement.classList.remove('modal-open'));
addEventListener('resize', () => { if ($('map').open && $('map-zoom').getAttribute('aria-pressed') !== 'true') sizeMap(false); });

let walkCode = null;
function showWalk(s, minutes) {
  const urls = walkingUrls(origin, s, mapsKey);
  walkCode = s.code;
  $('walk-title').textContent = `Walk to ${s.name}`;
  $('walk-meta').textContent = `About ${minutes} min, ${distanceText(s.dist)}`;
  $('walk-apple').href = urls.apple;
  $('walk-google').href = urls.google;
  $('walk').classList.toggle('has-map', Boolean(urls.embed));
  if (urls.embed) $('walk-map').replaceChildren(el('iframe', { src: urls.embed, title: `Map of the walk to ${s.name}`, referrerPolicy: 'origin' }));
  document.documentElement.classList.add('modal-open');
  $('walk').showModal();
}
$('walk-close').addEventListener('click', () => $('walk').close());
$('walk').addEventListener('click', (e) => { // the backdrop, or once a maps app has been chosen
  if (e.target === $('walk') || e.target.closest('.walk-apps a')) $('walk').close();
});
$('walk').addEventListener('close', () => {
  if ($('walk').open) return; // reopened before this event arrived
  document.documentElement.classList.remove('modal-open');
  $('walk-map').replaceChildren();
  document.querySelector(`.stop[data-code="${walkCode}"] a`)?.focus({ preventScroll: true }); // the row may have been redrawn
});

function render() {
  for (const row of expanded.values()) if (row.list?.isConnected) row.scroll = row.list.scrollTop;
  $('controls').hidden = !origin;
  if (origin) $('where').textContent = `Near ${origin.label ?? 'you'}`;
  const now = Date.now() + clockSkew;
  const by = document.querySelector('[name=sort]:checked').value;
  const rows = sortStops(near.map((s) => ({
    ...s, known: Boolean(board?.stops[s.code]), lines: upcoming(board?.stops[s.code], now),
  })), by);

  let status = error;
  if (!status && origin && all.length) {
    if (!near.length) {
      const [closest] = nearby(all, origin, Infinity, 1);
      const far = metres(origin.lat, origin.lon, closest.lat, closest.lon);
      status = `No stops in range. The closest is ${closest.name}, ${distanceText(far)} away.${far > 5000 ? ' This app only covers San Francisco, but you can search for an address above.' : ''}`;
    } else if (!board) status = 'Loading departures…';
    else if (board.livePending) status = 'Showing scheduled times while live predictions load…';
    else if (!board.live) status = 'Live predictions are unavailable right now, so these are scheduled times.';
  }
  if ($('status').textContent !== status) $('status').textContent = status;

  const shownCodes = new Set(near.map((s) => s.code));
  const general = (near.length ? board?.alerts ?? [] : []).filter((a) => !a.stops.some((c) => shownCodes.has(c)));
  const heldAlerts = $('alerts').contains(document.activeElement);
  $('alerts').replaceChildren(...alertPanel(general, render));
  if (heldAlerts) $('alerts').querySelector('button')?.focus({ preventScroll: true });

  // Keep keyboard focus on the same control across redraws.
  const held = document.activeElement?.closest?.('[data-focus]'), heldKey = held?.dataset.focus;
  const focused = held?.closest('.stop')?.dataset.code;
  $('stops').replaceChildren(...rows.map((s) => {
    const row = stopRow(s, now);
    row.dataset.code = s.code;
    return row;
  }));
  drawArea();
  for (const row of expanded.values()) if (row.list && row.scroll) row.list.scrollTop = row.scroll;
  if (focused) {
    const row = document.querySelector(`.stop[data-code="${focused}"]`);
    [...(row?.querySelectorAll('[data-focus]') ?? [])].find((n) => n.dataset.focus === heldKey)?.focus({ preventScroll: true });
  }
}

function locate() {
  if (!navigator.geolocation) {
    $('where').textContent = "This browser can't share a location. Search for an address instead.";
    return;
  }
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  $('locate').disabled = true;
  $('locate').textContent = 'Locating…';
  const done = () => { $('locate').disabled = false; $('locate').textContent = 'Use my location'; };
  watchId = navigator.geolocation.watchPosition(({ coords }) => {
    done();
    const moved = !origin || origin.label !== null || metres(origin.lat, origin.lon, coords.latitude, coords.longitude) > 25;
    if (moved) setOrigin({ lat: coords.latitude, lon: coords.longitude, label: null });
  }, (e) => {
    done();
    if (origin?.label === null) return; // keep the last good fix
    $('where').textContent = e.code === 1
      ? 'Location is blocked. Allow it in your browser settings, or search for an address.'
      : "Couldn't find your location. Try again, or search for an address.";
  }, { enableHighAccuracy: true, timeout: 15_000, maximumAge: 15_000 });
}

function choose(s) {
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  typing++;
  expanded.clear();
  asked = true;
  $('q').value = '';
  $('q').blur(); // puts the phone keyboard away
  options = [];
  setOpen(false);
  setOrigin({ lat: s.lat, lon: s.lon, label: s.name });
}

let options = [], active = -1, typing = 0, pending = Promise.resolve();

function showOptions(found, done) {
  options = found;
  active = -1;
  const open = Boolean($('q').value.trim()) && (found.length > 0 || done);
  $('matches').replaceChildren(...found.map((m, i) => {
    const li = el('li', { id: `match-${i}`, onclick: () => choose(m) }, el('span', { textContent: m.name }), el('small', { textContent: m.kind }));
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', 'false');
    return li;
  }));
  if (!found.length && done) $('matches').append(el('li', {}, el('p', { textContent: 'Nothing in San Francisco matches that. Try a street name.' })));
  setOpen(open);
}

function setOpen(open) {
  $('matches').hidden = !open;
  $('q').setAttribute('aria-expanded', String(open));
  if (!open) highlight(-1);
}

function highlight(i) {
  active = i;
  [...$('matches').querySelectorAll('[role=option]')].forEach((li, n) => {
    li.setAttribute('aria-selected', String(n === i));
    if (n === i) li.scrollIntoView({ block: 'nearest' });
  });
  if (i >= 0) $('q').setAttribute('aria-activedescendant', `match-${i}`);
  else $('q').removeAttribute('aria-activedescendant');
}

/** Stops show at once; addresses join them when the server answers. */
function suggest() {
  const q = $('q').value, mine = ++typing;
  const stops = searchStops(all, q);
  if (q.trim().length < 2) { pending = Promise.resolve(); return showOptions(mergeMatches(q, stops, []), false); }
  showOptions(mergeMatches(q, stops, []), false);
  pending = (async () => {
    await new Promise((r) => setTimeout(r, 120));
    if (mine !== typing) return;
    let places = [];
    try {
      const res = await fetch('/api/places', { method: 'POST', body: q });
      if (res.ok) ({ places } = await res.json());
    } catch { /* offline: stops still work */ }
    if (mine !== typing) return;
    const was = options[active]?.name;
    showOptions(mergeMatches(q, stops, places), true);
    const again = was ? options.findIndex((m) => m.name === was) : -1;
    if (again >= 0) highlight(again);
  })();
}

$('locate').addEventListener('click', locate);
$('q').addEventListener('input', suggest);
$('search').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (active < 0) await pending; // Enter pressed before the addresses arrived
  const pick = options[Math.max(active, 0)];
  if (pick && $('q').value.trim()) choose(pick);
});
$('q').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') return setOpen(false);
  if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !options.length) return;
  e.preventDefault();
  if ($('matches').hidden) setOpen(true);
  const step = e.key === 'ArrowDown' ? 1 : -1, n = options.length;
  highlight(active < 0 ? (step > 0 ? 0 : n - 1) : (active + step + n) % n);
});
document.addEventListener('click', (e) => { if (!$('search').contains(e.target)) setOpen(false); });

const savedSort = store.get('sort'), savedRadius = store.get('radius');
for (const r of document.querySelectorAll('[name=sort]')) {
  if (r.value === savedSort) r.checked = true;
  r.addEventListener('change', () => { store.set('sort', r.value); render(); });
}
if ([...$('radius').options].some((o) => o.value === savedRadius)) $('radius').value = savedRadius;
$('radius').addEventListener('change', () => { store.set('radius', $('radius').value); pickStops(); });

// The Lines tab: "#lines" lists every line, "#line/14R" shows one.
let linesData = null, lineData = null, lineDir = null, linesError = '';
const shownRoute = () => (location.hash.startsWith('#line/') ? decodeURIComponent(location.hash.slice(6)) : null);

async function refreshLines() {
  const route = shownRoute();
  linesError = '';
  try {
    await loaded;
    const res = await fetch(route ? `/api/line?${new URLSearchParams({ route })}` : '/api/lines');
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    if (route) { lineData = { route, ...data }; clockSkew = data.now - Date.now(); } else linesData = data.lines;
  } catch (e) {
    linesError = e.message === '404' ? "That line doesn't exist." : "Couldn't load this. Trying again shortly.";
  }
  if (route === shownRoute()) renderLines();
}

function renderLines() {
  if (!location.hash) return;
  const route = shownRoute(), box = $('lines');
  const heldKey = box.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
  const note = (text) => el('p', { className: 'note', textContent: text });
  if (!route) {
    box.replaceChildren(...(linesData ? groupLines(linesData).flatMap(([title, lines]) => [
      el('h2', { textContent: title }),
      el('ul', { className: 'grid' }, ...lines.map((l) => {
        const a = el('a', { href: `#line/${encodeURIComponent(l.id)}` }, routeBadge(routes[l.id]),
          el('span', {}, el('span', { className: 'long-name', textContent: lineName(l.long) }), l.running ? '' : el('small', { textContent: 'Not running right now' })));
        a.dataset.focus = l.id;
        return el('li', {}, a);
      })),
    ]) : [note(linesError || 'Loading lines…')]));
  } else {
    const back = el('a', { className: 'back', href: '#lines', textContent: 'All lines' });
    back.dataset.focus = 'back';
    const r = routes[route], d = lineData?.route === route ? lineData.directions : null;
    const parts = [back];
    if (r) parts.push(el('div', { className: 'line-title' }, routeBadge(r), el('h2', { textContent: lineName(r.long) })));
    if (!d) parts.push(note(linesError || 'Loading stops…'));
    else {
      const shown = d.find((x) => x.dir === lineDir) ?? d[0], now = Date.now() + clockSkew;
      parts.push(el('div', { className: 'directions' }, ...d.map((x) => {
        const b = el('button', { type: 'button', onclick: () => { lineDir = x.dir; renderLines(); } }, x.dest, el('small', { textContent: x.dir === 1 ? 'Inbound' : 'Outbound' }));
        b.setAttribute('aria-pressed', String(x === shown));
        b.dataset.focus = `dir ${x.dir}`;
        return b;
      })));
      if (linesError) parts.push(note(linesError));
      const here = new Set(shown.stops.map((s) => s.code)), notices = lineData.alerts ?? [];
      parts.push(...alertPanel(notices.filter((a) => !a.stops.some((c) => here.has(c))), renderLines));
      if (shown.stops.every((s) => !s.t)) parts.push(note('Nothing due on this line in the next 90 minutes.'));
      parts.push(el('ol', { className: 'line-stops' }, ...shown.stops.map((s, i) => {
        const min = s.t === null || s.t < now - 30_000 ? null : Math.max(0, Math.floor((s.t - now) / 60_000));
        const b = el('button', { type: 'button', onclick: () => { choose(s); goNearby(); } },
          el('span', { textContent: s.name }),
          el('small', { className: s.live ? 'is-live' : '', textContent: min === null ? '' : min === 0 ? 'Now' : `${min} min` }));
        b.setAttribute('aria-label', `${s.name}${min === null ? '' : `, next in ${min} minutes`}. Show departures near here`);
        b.dataset.focus = `stop ${i}`;
        const at = stopAlerts(notices, s.code);
        return el('li', {}, b, ...(at.length ? [el('ul', { className: 'alerts at-stop' }, ...at.map((a) => alertItem({ ...a, routes: [] })))] : []));
      })));
    }
    box.replaceChildren(...parts);
  }
  if (heldKey) [...box.querySelectorAll('[data-focus]')].find((n) => n.dataset.focus === heldKey)?.focus({ preventScroll: true });
}

let asked = false;
function showView() {
  const lines = Boolean(location.hash);
  $('nearby').hidden = lines;
  $('lines').hidden = !lines;
  for (const [id, on] of [['tab-nearby', !lines], ['tab-lines', lines]]) {
    if (on) $(id).setAttribute('aria-current', 'page'); else $(id).removeAttribute('aria-current');
  }
  if (lines) renderLines(); else render();
  if (!lines && !asked) { asked = true; locate(); } // browsing lines never asks for a location
  scrollTo(0, 0);
  refresh();
}
// Links, Back and Forward all land here; some browsers fire only one of these.
let viewed = location.hash;
const moved = () => {
  if (location.hash === viewed) return;
  viewed = location.hash;
  lineDir = null;
  allAlerts = false;
  showView();
};
addEventListener('hashchange', moved);
addEventListener('popstate', moved);
const goNearby = () => { history.pushState(null, '', location.pathname); moved(); }; // no "#" left behind
$('tab-nearby').addEventListener('click', (e) => { e.preventDefault(); if (location.hash) goNearby(); });

setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
setInterval(() => { if (document.hidden || Date.now() - lastScroll < 1500) return; if (location.hash) renderLines(); else if (board) render(); /* don't cut off a swipe */ }, 10_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

showView();
