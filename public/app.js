import { metres, distanceText, walkMinutes, nearby, upcoming, sortStops, searchStops, walkingUrls, mergeMatches, lineName, groupLines, onMap, mapCrop, zoomView, tappedStop, closestStops, closestByLine, stopsForLines, lineKey, favoriteStops, wholeLine, favoriteLines, favoriteLineStops, boardCards } from './logic.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 30_000;
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let all = [], routes = {}, mapsKey = '', mapFrame = null;
let origin = null;       // { lat, lon, label } ; label is null for GPS
let near = [];           // the stops we ask about
let mapped = [];         // the ones in the list, marked on the close-up map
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
  all = d.stops.map(([code, name, lat, lon, serves]) => ({ code, name, lat, lon, serves: (serves ?? []).map((i) => d.lines[i]) }));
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
  if (view() === 'favorites' || view() === 'nearby') refreshFavorites(); // the closest stops may have changed
}

let pinned = null; // a stop tapped on the map, listed even past the usual number
const sortedBy = () => document.querySelector('[name=sort]:checked').value;
const onlyClosest = () => sortedBy() === 'distance' && $('closest').checked;

function pickStops() {
  if (!origin || !all.length) return;
  const codes = near.map((s) => s.code).join();
  near = (sortedBy() === 'line' || onlyClosest() ? stopsForLines : nearby)(all, origin, Number($('radius').value));
  if (pinned && !near.some((s) => s.code === pinned)) near.push(...nearby(all.filter((s) => s.code === pinned), origin, Number($('radius').value)));
  render();
  if (near.map((s) => s.code).join() !== codes || !board) refresh();
}

const PER_REQUEST = 40; // the server's limit
/** Departures and alerts for any number of stops, as one answer. */
async function fetchBoard(codes) {
  const parts = [];
  for (let i = 0; i < codes.length; i += PER_REQUEST) parts.push(codes.slice(i, i + PER_REQUEST));
  const boards = await Promise.all(parts.map(async (part) => {
    const res = await fetch(`/api/arrivals?stops=${part.join()}`);
    if (!res.ok) throw new Error(res.status);
    return res.json();
  }));
  const alerts = new Map();
  for (const a of boards.flatMap((b) => b.alerts)) alerts.set(a.id, { ...a, stops: [...(alerts.get(a.id)?.stops ?? []), ...a.stops] });
  return {
    now: boards[0]?.now ?? Date.now() + clockSkew, stops: Object.assign({}, ...boards.map((b) => b.stops)), alerts: [...alerts.values()],
    live: boards.every((b) => b.live), livePending: boards.some((b) => b.livePending),
  };
}

async function refresh() {
  if (location.hash) return refreshTab();
  refreshFavorites(); // for the arrival board
  if (!near.length) return;
  const mine = ++request;
  try {
    const data = await fetchBoard(near.map((s) => s.code));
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
  renderView();
  if (awaited && awaited === chosen && board?.stops[awaited]) { awaited = null; reveal(all.find((s) => s.code === chosen)); }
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
  renderView();
}

let lastScroll = 0;
function aheadList(row, now) {
  if (!row.stops) return el('p', { className: 'ahead-note', textContent: row.failed ? "Couldn't load the stops ahead. Close and reopen this line to try again." : 'Loading stops…' });
  const left = row.stops.filter((s) => s.t > now - 30_000);
  if (!left.length) return el('p', { className: 'ahead-note', textContent: 'No more stops after this one.' });
  const list = el('ol', { className: 'ahead' }, ...left.map((s) => {
    const min = Math.max(0, Math.floor((s.t - now) / 60_000));
    const b = el('button', { type: 'button', onclick: () => { choose(s); if (location.hash) goNearby(); scrollTo(0, 0); } },
      el('span', { textContent: s.name }), el('small', { className: s.live ? 'is-live' : '', textContent: `${min} min` }));
    b.setAttribute('aria-label', `${s.name}, ${min} minutes. Show departures near here`);
    b.dataset.focus = `ahead ${s.code}`;
    return el('li', {}, b);
  }));
  list.addEventListener('scroll', () => { lastScroll = Date.now(); }, { passive: true });
  row.list = list;
  return list;
}

/** Buses are outlined, rapid and express ones solid; rail and cable cars keep their own colours. */
function routeBadge(r) {
  const bus = (r.type ?? 3) === 3;
  const badge = el('span', { className: `badge${bus ? ' bus' : ''}${bus && /[RX]$/.test(r.name) ? ' rapid' : ''}${r.name.length > 3 ? ' long' : ''}`, textContent: r.name });
  if (!bus) { badge.style.background = `#${r.color}`; badge.style.color = `#${r.text}`; }
  return badge;
}
const statusPill = (live) => el('span', { className: `pill${live ? ' is-live' : ''}`, textContent: live ? 'Live' : 'Scheduled' });

const ALERTS_SHOWN = 3;
let allAlerts = false;
function alertItem(a) {
  // Many notices already start with their line numbers; don't say it twice.
  const said = a.routes.length > 0 && a.text.startsWith(routes[a.routes[0]]?.name ?? a.routes[0]);
  const badges = a.routes.length && a.routes.length <= 4 && !said
    ? [el('span', { className: 'alert-lines' }, ...a.routes.map((r) => routeBadge(routes[r] ?? { name: r, color: '444444', text: 'FFFFFF' })))] : [];
  const text = el('p', {}, a.text);
  if (a.detail) text.append(el('small', { textContent: a.detail }));
  return el('li', {}, ...badges, text);
}

/** A list of notices; long ones start short. `redraw` runs after "Show all". */
function alertPanel(alerts, redraw) {
  if (!alerts.length) return [];
  const shown = allAlerts ? alerts : alerts.slice(0, ALERTS_SHOWN);
  const box = el('section', { className: 'alerts' }, el('h3', { textContent: 'Service alerts' }), el('ul', {}, ...shown.map((a) => alertItem(a))));
  box.setAttribute('aria-label', 'Service alerts');
  if (alerts.length > ALERTS_SHOWN) {
    const more = el('button', { type: 'button', textContent: allAlerts ? 'Show fewer' : `Show all ${alerts.length}`, onclick: () => { allAlerts = !allAlerts; redraw(); } });
    more.dataset.focus = 'alerts';
    box.append(more);
  }
  return [box];
}
// A stop's own notices sit with the stop; the panel is for everything wider.
const stopAlerts = (alerts, code) => alerts.filter((a) => !a.wide && a.stops.includes(code));
const wideAlerts = (alerts, codes) => alerts.filter((a) => a.wide && (!a.stops.length || a.stops.some((c) => codes.has(c))));

// Favorites live in this browser only: "stop" for a whole stop, "stop|route|dir" for a line there.
const readFavorites = () => {
  try { return new Set(JSON.parse(store.get('favorites') ?? '[]').filter((k) => typeof k === 'string')); } catch { return new Set(); }
};
let favorites = readFavorites();
addEventListener('storage', (e) => { if (e.key === 'favorites') { favorites = readFavorites(); renderView(); refresh(); } }); // changed in another tab

const STAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2.8l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5-5.8-3.1-5.8 3.1 1.1-6.5L2.6 9.6l6.5-.9z"/></svg>';
function starButton(key, what) {
  const b = el('button', { type: 'button', className: 'star', innerHTML: STAR, title: favorites.has(key) ? 'Remove from favorites' : 'Add to favorites', onclick: (e) => {
    e.stopPropagation(); // the row underneath highlights its stop on the map
    if (!favorites.delete(key)) favorites.add(key);
    store.set('favorites', JSON.stringify([...favorites]));
    renderView();
    if (view() === 'nearby') refreshFavorites();
  } });
  b.setAttribute('aria-pressed', String(favorites.has(key)));
  b.setAttribute('aria-label', `Favorite ${what}`);
  b.dataset.focus = `star ${key}`;
  return b;
}
const routeOf = (id) => routes[id] ?? { name: id, long: '', color: '444444', text: 'FFFFFF' };
const directionOf = (line) => (line.dir === 1 ? 'Inbound' : 'Outbound');

const lineStar = (route) => starButton(wholeLine(route), `the whole ${routeOf(route).name} line`);
/** Where the line leads, its star is for the whole line. Under a stop, it's for the line there. */
const starFor = (line, stop) => (stop.byLine ? lineStar(line.route)
  : starButton(lineKey(stop.code, line), `${routeOf(line.route).name} ${directionOf(line)} at ${stop.name}`));
const titled = (className, title, star) => el('div', { className }, title, star);

/** A starred line with nothing coming soon. */
const idleRow = (line, stop, below = []) => el('li', {}, el('div', { className: 'line-row idle' }, el('div', { className: 'route-cell' }, routeBadge(routeOf(line.route))),
  el('div', { className: 'dest' },
    titled('dest-name', el('span', { textContent: lineName(routeOf(line.route).long) }), starFor(line, stop)),
    el('small', { textContent: `${directionOf(line)}, nothing due in the next 90 minutes` }))), ...below);

function lineRow(line, now, at, below = [], leads = false) {
  const stop = at.code;
  const r = routeOf(line.route);
  const mins = (t) => Math.max(0, Math.floor((t - now) / 60_000));
  const [first, ...rest] = line.times;
  const m = mins(first.t);
  const badge = routeBadge(r);

  const next = el('span', { className: 'next' });
  if (m === 0) next.append('Now');
  else next.append(String(m), el('i', { textContent: ' min' }));
  const times = el('div', { className: 'times' }, next);
  if (rest.length) times.append(el('span', { className: 'later', textContent: `then ${rest.map((x) => mins(x.t)).join(', ')}` }));

  const direction = directionOf(line);
  const key = lineKey(stop, line), row = expanded.get(key);
  const dest = first.dest || r.long;
  // The button covers the whole row; the star sits above it, since a button can't hold another.
  const button = el('button', { type: 'button', className: 'line', onclick: () => {
    if (expanded.delete(key)) return renderView();
    expanded.set(key, {});
    loadAhead(key, stop, line);
    renderView();
  } });
  button.setAttribute('aria-label', `Stops ahead on the ${r.name} to ${dest}`);
  button.setAttribute('aria-expanded', String(Boolean(row)));
  button.dataset.focus = key;
  const head = el('div', { className: 'line-row' }, button,
    el('div', { className: 'route-cell' }, badge, ...(leads ? [el('span', { className: 'next-tag', textContent: 'Next' })] : [])),
    el('div', { className: 'dest' }, titled('dest-name', el('span', { textContent: dest.replaceAll('/', '/\u200b') }), starFor(line, at)), el('small', { textContent: direction })),
    times, statusPill(first.live), el('span', { className: 'chevron' }));
  const className = leads ? 'is-next' : '';
  if (!row) return el('li', { className }, head, ...below);
  if (row.stale || row.vehicle !== vehicleId(first)) loadAhead(key, stop, line);
  return el('li', { className }, head, ...below, aheadList(row, now));
}

function stopRow(s, now, alerts) {
  const placed = s.dist !== null; // favorites can be shown without a location
  const walk = walkMinutes(s.dist ?? 0);
  const map = el('a', {
    href: placed ? walkingUrls(origin, s).google : '#',
    target: '_blank', rel: 'noopener noreferrer', textContent: `${walk} min walk`,
    onclick: (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || !$('walk').showModal) return; // let the link work normally
      e.preventDefault();
      showWalk(s, walk);
    },
  });
  map.dataset.focus = 'walk';
  map.setAttribute('aria-label', `${walk} min walk, choose a maps app for directions to ${s.name}`);
  const title = el('button', { type: 'button', textContent: s.name, title: view() === 'nearby' ? 'Show on the map' : 'Show departures near here' });
  if (view() !== 'nearby') title.onclick = () => { choose(s); goNearby(); };
  title.dataset.focus = 'name';
  if (s.byLine) { // the line comes first, with its stop underneath
    const [line = s.idle[0]] = s.lines, own = stopAlerts(alerts, s.code).filter((a) => !a.routes.length || a.routes.includes(line.route));
    const below = [
      el('p', { className: 'meta' }, title, `, ${distanceText(s.dist)}, `, map),
      ...(own.length ? [el('ul', { className: 'alerts at-stop' }, ...own.map((a) => alertItem(a)))] : []),
    ];
    return el('li', { className: `stop by-line${s.again ? ' again' : ''}` }, el('ul', {}, s.lines.length ? lineRow(line, now, s, below) : idleRow(line, s, below)));
  }
  const row = el('li', { className: 'stop' }, el('div', { className: 'panel-head' },
    titled('stop-head', el('h2', {}, title), starButton(s.code, `all of ${s.name}, stop ${s.code}`)),
    el('p', { className: 'meta' }, ...(placed ? [`${distanceText(s.dist)}, `, map, `, stop ${s.code}`] : [`Stop ${s.code}`]))));
  const mine = s.whole === false ? new Set([...s.lines, ...s.idle].map((l) => l.route)) : null; // only some of its lines are listed
  const notices = stopAlerts(alerts, s.code).filter((a) => !mine || !a.routes.length || a.routes.some((x) => mine.has(x)));
  if (notices.length) row.append(el('ul', { className: 'alerts at-stop' }, ...notices.map((a) => alertItem(a))));
  if (s.lines.length || s.idle?.length) row.append(el('ul', { className: 'lines' }, ...s.lines.map((l, i) => lineRow(l, now, s, [], i === 0 && s.lines.length > 1)), ...(s.idle ?? []).map((l) => idleRow(l, s))));
  else if (s.known) row.append(el('p', { className: 'none', textContent: 'Nothing due in the next 90 minutes.' }));
  return row;
}

// The close-up map: a crop of the same image around the origin, with the stops in
// the list marked. `chosen` was tapped and stays; `pointed` follows the mouse.
let chosen = null, pointed = null;

const MAX_SCALE = 4; // pixels per map unit
/**
 * Makes a box showing the map image zoomable: pinch, wheel, and drag once zoomed.
 * `home` is the view it starts from and the furthest out it goes. While moving, the
 * drawn picture is just stretched; when it settles, that part is drawn again, sharp.
 */
function mapViewer(box, { layer, always = false, changed = () => {} }) {
  let img = box.querySelector('img'), home = null, view = null, drawn = null, dots = [], timer = 0, job = 0, over = null;
  const hoverDot = el('span', { className: 'dot hovered', hidden: true });
  const full = (v) => v.w >= home.w * 0.999;
  /** Zoomed in, or moved off its starting place: either way it can be dragged and is left where it is. */
  const zoomed = () => Boolean(view) && (!full(view) || Math.hypot(view.x - home.x, view.y - home.y) > home.w * 0.001);

  function paint() {
    if (drawn) img.style.transform = `translate(${((drawn.x - view.x) / view.w) * 100}%, ${((drawn.y - view.y) / view.h) * 100}%) scale(${drawn.w / view.w})`;
    for (const { node, p } of over ? [...dots, { node: hoverDot, p: over }] : dots) {
      node.style.left = `${((p.x - view.x) / view.w) * 100}%`;
      node.style.top = `${((p.y - view.y) / view.h) * 100}%`;
    }
    box.classList.toggle('zoomed', zoomed());
    placeName();
    changed(zoomed());
  }
  async function draw() {
    const mine = ++job, v = view, next = new Image(), n = (x) => Math.round(x * 100) / 100;
    next.alt = img.alt;
    next.draggable = false;
    // An SVG view draws only this part, so phones never hold the whole city zoomed in.
    next.src = `/map.svg#svgView(viewBox(${n(v.x)},${n(v.y)},${n(v.w)},${n(v.h)}))`;
    await next.decode();
    if (mine !== job) return;
    img.replaceWith(next);
    img = next;
    drawn = v;
    paint();
  }
  function go(next, wait = 160) {
    const half = [next.w / 2, next.h / 2];
    const keep = (at, h, size) => Math.min(size, Math.max(0, at + h)) - h; // the middle stays on the map
    view = { ...next, x: keep(next.x, half[0], mapFrame.width), y: keep(next.y, half[1], mapFrame.height) };
    paint();
    clearTimeout(timer);
    timer = setTimeout(() => draw().catch(() => {}), wait);
  }
  const at = (x, y) => { const b = box.getBoundingClientRect(); return [(x - b.left) / b.width, (y - b.top) / b.height]; };
  const zoom = (factor, x, y) => {
    const next = zoomView(view, factor, ...at(x, y), Math.min(home.w, box.clientWidth / MAX_SCALE), home.w);
    go(full(next) && factor <= 1 ? home : next); // all the way out is back to the start
  };
  const middle = (v) => ({ x: v.x + v.w / 2, y: v.y + v.h / 2 });

  const pan = (dx, dy) => go({ ...view, x: view.x - (dx / box.clientWidth) * view.w, y: view.y - (dy / box.clientHeight) * view.h });

  box.addEventListener('wheel', (e) => {
    if (!view) return;
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    if (!always && dy >= 0 && !zoomed()) return; // already zoomed out: scroll the page
    e.preventDefault();
    zoom(Math.exp(-Math.max(-150, Math.min(150, dy)) * (e.ctrlKey ? 0.01 : 0.003)), e.clientX, e.clientY); // ctrl: a trackpad pinch
  }, { passive: false });

  let last = null, moved = 0;
  const touches = (e) => {
    const t = [...e.touches].slice(0, 2), x = t.reduce((a, b) => a + b.clientX, 0) / t.length, y = t.reduce((a, b) => a + b.clientY, 0) / t.length;
    return { n: t.length, x, y, gap: t.length === 2 ? Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY) : 0 };
  };
  const fingers = (e) => { last = e.touches.length ? touches(e) : null; };
  box.addEventListener('touchstart', (e) => { if (e.touches.length === 1) moved = 0; fingers(e); }, { passive: true });
  box.addEventListener('touchend', fingers);
  box.addEventListener('touchcancel', fingers);
  box.addEventListener('touchmove', (e) => {
    if (!view || !last) return;
    const now = touches(e);
    if (now.n === 1 && !always && !zoomed()) return; // one finger scrolls the page until the map is zoomed
    if (e.cancelable) e.preventDefault();
    moved += Math.hypot(now.x - last.x, now.y - last.y) + Math.abs(now.gap - last.gap);
    if (now.n === last.n) {
      if (zoomed()) pan(now.x - last.x, now.y - last.y);
      if (now.gap && last.gap) zoom(now.gap / last.gap, now.x, now.y);
    }
    last = now;
  }, { passive: false });
  // Safari reports a trackpad pinch this way. On its phones the touches above cover it.
  let pinch = 1;
  box.addEventListener('gesturestart', (e) => { e.preventDefault(); pinch = 1; });
  box.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    if (last || !view) return;
    zoom(e.scale / pinch, e.clientX, e.clientY);
    pinch = e.scale;
  });

  box.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button || !view) return;
    moved = 0;
    let { clientX: x, clientY: y } = e;
    const move = (m) => {
      moved += Math.hypot(m.clientX - x, m.clientY - y);
      if (zoomed()) pan(m.clientX - x, m.clientY - y);
      ({ clientX: x, clientY: y } = m);
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up); };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  });
  box.addEventListener('click', (e) => { // the end of a drag or pinch is not a tap
    if (e.detail && moved > 8) { e.stopImmediatePropagation(); e.preventDefault(); }
    moved = 0;
  }, true);

  return {
    get view() { return view; },
    zoom, pan, zoomed,
    /** Moves a point to the middle at the same zoom; with none, the starting middle. */
    center(p = middle(home)) { if (view) go({ ...view, x: p.x - view.w / 2, y: p.y - view.h / 2 }, 0); },
    centeredOn(p) { const m = view && middle(view); return Boolean(m) && Math.hypot(m.x - p.x, m.y - p.y) < view.w * 0.01; },
    dots(list) { dots = list; layer.replaceChildren(...list.map((d) => d.node), hoverDot); if (view) paint(); },
    /** Colours the stop at a point as hovered, or none. */
    hover(p) {
      over = p;
      hoverDot.hidden = !p || !view;
      if (hoverDot.hidden) return;
      hoverDot.style.left = `${((p.x - view.x) / view.w) * 100}%`;
      hoverDot.style.top = `${((p.y - view.y) / view.h) * 100}%`;
    },
    /** Sets the starting view. A map someone has zoomed stays put unless `reset`. */
    home(next, alt, reset = true) {
      const same = home && ['x', 'y', 'w', 'h'].every((k) => home[k] === next[k]);
      if (alt) img.alt = alt;
      const held = zoomed() && !reset;
      home = next;
      if ((same || held) && !reset) return paint();
      view = next;
      paint();
      clearTimeout(timer);
      return draw();
    },
  };
}
const areaView = mapViewer($('area-map'), { layer: $('area-dots') });
let areaKey = '';
const areaKeyNow = () => [origin.label, $('radius').value, $('area-map').clientWidth].join('|');

function drawArea() {
  const box = $('area-map'), shut = store.get('map') === 'hidden';
  $('area').hidden = !mapFrame || !origin || !mapCrop(mapFrame, origin, 400, 100, 100);
  $('area-toggle').hidden = $('area').hidden;
  $('area').classList.toggle('shut', shut);
  $('area-toggle').textContent = shut ? 'Show map' : 'Hide map';
  $('area-toggle').setAttribute('aria-expanded', String(!shut));
  if ($('area').hidden || shut || !box.clientWidth) return markStop(); // the list still shows the choice
  const home = mapCrop(mapFrame, origin, Number($('radius').value), box.clientWidth, box.clientHeight);
  // Walking around shouldn't undo a zoom, but a new place, distance or size does.
  const key = areaKeyNow();
  areaView.home(home, `Map of the stops near ${origin.label ?? 'you'}`, key !== areaKey)?.catch(() => {});
  areaKey = key;
  const dot = (place, kind) => ({ node: el('span', { className: `dot ${kind}` }), p: onMap(mapFrame, place) });
  areaView.dots([...mapped.map((s) => {
    const d = dot(s, '');
    d.node.dataset.code = s.code;
    return d;
  }), dot(origin, origin.label === null ? 'you' : 'place')]);
  markStop();
}

/** The stop at a point on the close-up map: the one a click there would pick. */
function areaStopAt({ clientX, clientY }) {
  const crop = areaView.view;
  if (!crop) return null;
  const r = $('area-map').getBoundingClientRect(), scale = r.width / crop.w;
  return tappedStop(all, mapped, (s) => {
    const p = onMap(mapFrame, s);
    return Math.hypot((p.x - crop.x) * scale - (clientX - r.left), (p.y - crop.y) * scale - (clientY - r.top));
  });
}

/** Names the stop under the mouse, or else the active one, clear of its dot. */
let mouse = null; // where it is over the close-up map
function placeName() {
  const under = mouse && areaStopAt(mouse), stop = under ?? mapped.find((s) => s.code === (pointed ?? chosen));
  $('area-name').hidden = !stop;
  $('area-name').textContent = stop?.name ?? '';
  $('area-map').classList.toggle('on-stop', Boolean(under));
  const over = under ?? (pointed && stop);
  areaView.hover(mapFrame && over && over.code !== chosen ? onMap(mapFrame, over) : null);
  if (!stop || !areaView.view) return;
  const { y, h } = areaView.view;
  $('area-name').classList.toggle('top', (onMap(mapFrame, stop).y - y) / h > 0.55);
}
$('area-map').addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  mouse = { clientX: e.clientX, clientY: e.clientY };
  placeName();
});
$('area-map').addEventListener('pointerleave', () => { mouse = null; placeName(); });

function markStop() {
  const stop = mapped.find((s) => s.code === chosen);
  for (const d of $('area-dots').children) d.classList.toggle('chosen', Boolean(stop) && d.dataset.code === stop.code);
  placeName();
  for (const row of $('stops').querySelectorAll('.stop')) {
    const on = row.dataset.code === chosen;
    row.classList.toggle('chosen', on);
    row.querySelector('[data-focus=name]').setAttribute('aria-pressed', String(on));
  }
}

$('stops').addEventListener('click', (e) => {
  const code = e.target.closest('.stop')?.dataset.code;
  if (!code) return;
  // A tap on the name also brings the stop to the middle of the map. Tap again to clear it.
  const stop = e.target.closest('[data-focus=name]') && mapped.find((s) => s.code === code);
  const p = stop && !$('area').hidden && store.get('map') !== 'hidden' && areaView.view ? onMap(mapFrame, stop) : null;
  const clear = Boolean(stop) && chosen === code && (!p || areaView.centeredOn(p));
  chosen = clear ? null : code;
  pointed = null;
  if (p) areaView.center(clear ? undefined : p);
  markStop();
});
$('stops').addEventListener('pointerover', (e) => {
  if (e.pointerType !== 'mouse') return;
  pointed = e.target.closest('.stop')?.dataset.code ?? null;
  markStop();
});
$('stops').addEventListener('pointerleave', () => { pointed = null; markStop(); });
$('area-map').addEventListener('click', (e) => {
  const hit = areaStopAt(e);
  if (hit) reveal(hit);
});
/** Lists a stop, loosening whichever filters hide it, and scrolls to it. */
let awaited = null; // scroll again once its times are in, as rows above it grow
function reveal(stop) {
  if (!mapped.some((s) => s.code === stop.code)) {
    const dist = metres(origin.lat, origin.lon, stop.lat, stop.lon);
    const reach = [...$('radius').options].map((o) => Number(o.value)).find((m) => m >= dist);
    if (!reach) { // further than any distance on offer: look from there instead
      choose(stop);
      chosen = awaited = stop.code; // listed once its times are in
      return;
    }
    // These follow the tap, not a lasting choice, so they aren't saved.
    if (reach > Number($('radius').value)) $('radius').value = String(reach);
    if (sortedBy() === 'line') document.querySelector('[name=sort][value=distance]').checked = true;
    $('closest').checked = false;
    pinned = awaited = stop.code;
    areaKey = areaKeyNow(); // keep the map where it was zoomed to
    chosen = stop.code;
    const before = request;
    pickStops();
    if (request === before) awaited = null; // nothing more to load
  }
  chosen = stop.code;
  markStop();
  scrollToChosen();
}
const scrollToChosen = () => document.querySelector(`#stops .stop[data-code="${chosen}"]`)?.scrollIntoView({ block: 'start' });
for (const type of ['wheel', 'touchmove', 'keydown']) addEventListener(type, () => { awaited = null; }, { passive: true }); // you've moved on

$('area-toggle').addEventListener('click', () => { store.set('map', store.get('map') === 'hidden' ? 'shown' : 'hidden'); drawArea(); });
addEventListener('resize', () => { if (!location.hash) drawArea(); });

// The fixed map image. It opens whole. A tap zooms to that spot; once the stops are
// far enough apart to pick one, tapping a stop moves the location there.
const PICK_SCALE = 1.2, TAP_SCALE = 2; // pixels per map unit
let mapView = null, mapMouse = null; // where the mouse is over the full map
mapView = mapViewer($('map-zoom'), { layer: $('map-dots'), always: true, changed(zoomed) {
  const pick = canPick();
  $('map-out').hidden = !zoomed;
  $('map-zoom').classList.toggle('pick', pick);
  const hint = pick ? 'Tap a stop to see departures there.' : 'Pinch, scroll or tap to zoom in.';
  if ($('map-hint').textContent !== hint) $('map-hint').textContent = hint;
  nameOnMap();
} });
function mapScale() { return mapView?.view ? $('map-zoom').clientWidth / mapView.view.w : 0; }
function canPick() { return mapScale() >= PICK_SCALE; }
/** The stop drawn at a point on the screen, if one is within a fingertip. */
function stopAt(x, y) {
  const r = $('map-zoom').getBoundingClientRect(), v = mapView.view, scale = mapScale();
  let best = null, gap = 22;
  for (const s of all) {
    const p = onMap(mapFrame, s), d = Math.hypot((p.x - v.x) * scale - (x - r.left), (p.y - v.y) * scale - (y - r.top));
    if (d < gap) { best = s; gap = d; }
  }
  return best;
}
/** Names the stop under the mouse, in whichever corner is clear of it. */
function nameOnMap() {
  const stop = mapMouse && mapView?.view ? stopAt(mapMouse.x, mapMouse.y) : null;
  $('map-name').hidden = !stop;
  $('map-name').textContent = stop?.name ?? '';
  mapView?.hover(stop && stop.code !== chosen ? onMap(mapFrame, stop) : null);
  if (!stop) return;
  const { y, h } = mapView.view;
  $('map-name').classList.toggle('top', (onMap(mapFrame, stop).y - y) / h > 0.55);
}
function wholeMap(reset) {
  const box = $('map-zoom'), scale = Math.min(box.clientWidth / mapFrame.width, box.clientHeight / mapFrame.height);
  const w = box.clientWidth / scale, h = box.clientHeight / scale;
  return mapView.home({ x: (mapFrame.width - w) / 2, y: (mapFrame.height - h) / 2, w, h }, '', reset);
}
/** Marks the full map: the chosen stop, the place being looked at, and you. */
function markMap() {
  const stop = mapped.find((s) => s.code === chosen), dots = [];
  const add = (place, className, tag) => {
    const p = onMap(mapFrame, place);
    if (p.x < 0 || p.y < 0 || p.x > mapFrame.width || p.y > mapFrame.height) return; // out of town
    dots.push({ p, node: el('span', { className: `dot ${className}` }, ...(tag ? [el('b', { textContent: tag })] : [])) });
  };
  if (origin && origin.label !== null) add(origin, 'place');
  if (stop) add(stop, 'chosen');
  const you = gps ?? (origin?.label === null ? origin : null);
  if (you) add(you, 'you', 'You');
  mapView.dots(dots);
}
$('map-show').addEventListener('click', async () => {
  document.documentElement.classList.add('modal-open');
  $('map').showModal();
  markMap();
  relocate();
  try { await wholeMap(true); } catch { $('map-hint').textContent = "Couldn't load the map. Close it and try again."; }
});
$('map-zoom').addEventListener('click', (e) => {
  const r = $('map-zoom').getBoundingClientRect(), byKey = e.detail === 0;
  const x = byKey ? r.left + r.width / 2 : e.clientX, y = byKey ? r.top + r.height / 2 : e.clientY;
  if (!mapView.view) return;
  if (!canPick()) return mapView.zoom(TAP_SCALE / mapScale(), x, y);
  const stop = stopAt(x, y);
  if (!stop) return;
  $('map').close();
  choose(stop);
  if (location.hash) goNearby();
  scrollTo(0, 0);
});
$('map-zoom').addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  mapMouse = { x: e.clientX, y: e.clientY };
  nameOnMap();
});
$('map-zoom').addEventListener('pointerleave', () => { mapMouse = null; nameOnMap(); });
$('map-out').addEventListener('click', () => { wholeMap(true).catch(() => {}); $('map-zoom').focus({ preventScroll: true }); });
$('map-zoom').addEventListener('keydown', (e) => {
  const r = $('map-zoom').getBoundingClientRect(), step = { ArrowLeft: [80, 0], ArrowRight: [-80, 0], ArrowUp: [0, 80], ArrowDown: [0, -80] }[e.key];
  const factor = { '+': 1.5, '=': 1.5, '-': 1 / 1.5 }[e.key];
  if (e.metaKey || e.ctrlKey || (!step && !factor)) return;
  e.preventDefault();
  if (factor) mapView.zoom(factor, r.left + r.width / 2, r.top + r.height / 2);
  else if (mapView.zoomed()) mapView.pan(...step);
});
$('map-close').addEventListener('click', () => $('map').close());
$('map').addEventListener('click', (e) => { if (e.target === $('map')) $('map').close(); });
$('map').addEventListener('close', () => {
  document.documentElement.classList.remove('modal-open');
  mapMouse = null;
  nameOnMap();
});
addEventListener('resize', () => { if ($('map').open) wholeMap(true).catch(() => {}); });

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
  document.querySelector(`#${view()} .stop[data-code="${walkCode}"] a`)?.focus({ preventScroll: true }); // the row may have been redrawn
});

/** Redraws a list of stops, keeping keyboard focus and each open line's scroll position. */
function fillStops(box, list, now, alerts = []) {
  for (const row of expanded.values()) if (row.list?.isConnected) row.scroll = row.list.scrollTop;
  const held = box.contains(document.activeElement) ? document.activeElement.closest('[data-focus]') : null, heldKey = held?.dataset.focus;
  const { code, group } = held?.closest('.stop')?.dataset ?? {};
  box.replaceChildren(...list.map((s) => {
    const row = stopRow(s, now, alerts);
    row.dataset.code = s.code;
    const lead = s.lines[0] ?? s.idle?.[0];
    row.dataset.group = s.byLine ? `${lead.route} ${lead.dir}` : '';
    return row;
  }));
  for (const row of expanded.values()) if (row.list && row.scroll) row.list.scrollTop = row.scroll;
  if (!code) return;
  const row = box.querySelector(`.stop[data-code="${code}"][data-group="${group}"]`);
  [...(row?.querySelectorAll('[data-focus]') ?? [])].find((n) => n.dataset.focus === heldKey)?.focus({ preventScroll: true });
}

/** The board is about where you really are, if that's known, rather than a place you looked up. */
const boardPlace = () => gps ?? origin;
/** The four closest starred buses, each a way into Favorites. */
function renderBoard() {
  const now = Date.now() + clockSkew;
  const cards = all.length ? boardCards(favorites, all, boardPlace(), (c) => favBoard?.stops[c] && upcoming(favBoard.stops[c], now)) : [];
  $('board').hidden = !cards.length; // nothing starred, or only whole stops, which are under Favorites
  const note = cards.some((c) => c.whole) && !boardPlace() ? 'Share your location to see your lines at the closest stops.'
    : favError;
  if ($('board-note').textContent !== note) $('board-note').textContent = note;
  const held = document.activeElement?.closest('#board-cards a')?.dataset.route;
  $('board-cards').replaceChildren(...cards.map(({ route, whole, rows }) => {
    const r = routeOf(route);
    const a = el('a', { href: '#favorites' }, el('div', { className: 'card-head' }, routeBadge(r), el('span', { textContent: lineName(r.long) })));
    a.dataset.route = route;
    if (!rows) a.append(el('p', { className: 'card-row' }, el('small', { textContent: whole && !boardPlace() ? 'Needs your location' : favError ? 'No times yet' : 'Loading…' })));
    for (const { stop, dir, line } of rows ?? []) {
      const first = line?.times[0], m = first && Math.max(0, Math.floor((first.t - now) / 60_000));
      const next = el('span', { className: `next${first ? '' : ' none'}` }, !first ? 'None soon' : m === 0 ? 'Now' : String(m));
      if (m) next.append(el('i', { textContent: ' min' }));
      a.append(el('div', { className: 'card-row' },
        el('div', { className: 'card-top' }, el('span', { className: 'label', textContent: directionOf({ dir }) }), ...(first ? [statusPill(first.live)] : [])),
        next, el('small', { textContent: stop.name })));
    }
    return el('li', {}, a);
  }));
  if (held) $('board-cards').querySelector(`[data-route="${held}"]`)?.focus({ preventScroll: true });
}

function render() {
  renderBoard();
  $('browse').hidden = !origin;
  $('q').placeholder = origin?.label ?? 'Address or intersection'; // the place being shown, if not where you are
  const now = Date.now() + clockSkew;
  const by = sortedBy();
  const rows = near.map((s) => ({
    ...s, known: Boolean(board?.stops[s.code]), lines: upcoming(board?.stops[s.code], now),
  }));
  $('closest-row').hidden = !origin || by !== 'distance';
  const list = onlyClosest() ? closestStops(rows).map((s) => ({ ...s, whole: false, idle: [] }))
    : by !== 'line' ? sortStops(rows, by)
    : closestByLine(rows, (id) => routeOf(id).name).map((s, i, a) => ({ ...s, byLine: true, again: a[i - 1]?.lines[0].route === s.lines[0].route }));
  mapped = by === 'line' || onlyClosest() ? near.filter((s) => list.some((x) => x.code === s.code)) : near;

  let status = error || placeError;
  if (!status && origin && all.length) {
    if (!near.length) {
      const [closest] = nearby(all, origin, Infinity, 1);
      const far = metres(origin.lat, origin.lon, closest.lat, closest.lon);
      status = `No stops in range. The closest is ${closest.name}, ${distanceText(far)} away.${far > 5000 ? ' This app only covers San Francisco, but you can search for an address above.' : ''}`;
    } else if (!board) status = 'Loading departures…';
    else if (board.livePending) status = 'Showing scheduled times while live predictions load…';
    else if (!board.live) status = 'Live predictions are unavailable right now, so these are scheduled times.';
    else if (!list.length) status = 'Nothing due nearby in the next 90 minutes.';
  }
  if ($('status').textContent !== status) $('status').textContent = status;

  const shownCodes = new Set(mapped.map((s) => s.code));
  // Only for lines still listed: after the distance narrows, the last answer can name others until the next one is in.
  const listed = new Set(list.flatMap((s) => s.lines.map((l) => l.route)));
  const general = wideAlerts(board?.alerts ?? [], shownCodes).filter((a) => !a.routes.length ? near.length : a.routes.some((x) => listed.has(x)));
  const heldAlerts = $('near-alerts').contains(document.activeElement);
  $('near-alerts').replaceChildren(...alertPanel(general, render));
  if (heldAlerts) $('near-alerts').querySelector('button')?.focus({ preventScroll: true });

  fillStops($('stops'), list, now, board?.alerts);
  drawArea();
}

let gps = null; // where you last were, even while looking somewhere else
function located({ coords }) {
  placeError = '';
  const last = gps;
  gps = { lat: coords.latitude, lon: coords.longitude };
  if (view() === 'nearby' && (!last || metres(last.lat, last.lon, gps.lat, gps.lon) > 25)) refreshFavorites();
  if ($('map').open) markMap();
}
/** Refreshes `gps` without ever prompting: only if location is already allowed. */
async function relocate() {
  try {
    if ((await navigator.permissions.query({ name: 'geolocation' })).state !== 'granted') return;
  } catch { if (!gps) return; } // can't ask, but a fix so far means it was allowed
  navigator.geolocation?.getCurrentPosition(located, () => {}, { enableHighAccuracy: true, timeout: 10_000, maximumAge: 15_000 });
}

let placeError = '';
function locate() {
  if (!navigator.geolocation) {
    placeError = "This browser can't share a location. Search for an address instead.";
    return renderView();
  }
  if (placeError) { placeError = ''; renderView(); }
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  const buttons = [$('locate'), $('fav-locate')];
  const label = (busy) => { for (const b of buttons) { b.disabled = busy; b.textContent = busy ? 'Locating…' : 'Use my location'; } };
  label(true);
  const done = () => label(false);
  watchId = navigator.geolocation.watchPosition((fix) => {
    const { coords } = fix;
    done();
    located(fix);
    const moved = !origin || origin.label !== null || metres(origin.lat, origin.lon, coords.latitude, coords.longitude) > 25;
    if (moved) setOrigin({ lat: coords.latitude, lon: coords.longitude, label: null });
  }, (e) => {
    done();
    if (origin?.label === null) return; // keep the last good fix
    placeError = e.code === 1
      ? 'Location is blocked. Allow it in your browser settings, or search for an address.'
      : "Couldn't find your location. Try again, or search for an address.";
    renderView();
  }, { enableHighAccuracy: true, timeout: 15_000, maximumAge: 15_000 });
}

/** Search stays in reach while scrolling, so a new place starts its list from the first stop. */
function toListStart() {
  const start = $('board').hidden ? $('nearby').offsetTop : $('board').offsetTop + $('board').offsetHeight;
  if (scrollY > start) scrollTo(0, start);
}
function choose(s) {
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  typing++;
  expanded.clear();
  pinned = awaited = null;
  asked = true;
  $('q').value = '';
  placeError = '';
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
    const li = el('li', { id: `match-${i}`, onclick: () => { choose(m); toListStart(); } }, el('span', { textContent: m.name }), el('small', { textContent: m.kind }));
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

$('fav-locate').addEventListener('click', () => { asked = true; locate(); });
$('locate').addEventListener('click', () => { areaKey = ''; locate(); toListStart(); }); // brings the map back to you
$('q').addEventListener('input', suggest);
$('search').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (active < 0) await pending; // Enter pressed before the addresses arrived
  const pick = options[Math.max(active, 0)];
  if (pick && $('q').value.trim()) { choose(pick); toListStart(); }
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
  if (r.value === (savedSort === 'direction' ? 'line' : savedSort)) r.checked = true;
  r.addEventListener('change', () => { store.set('sort', r.value); if (origin) pickStops(); });
}
if ([...$('radius').options].some((o) => o.value === savedRadius)) $('radius').value = savedRadius;
$('closest').checked = store.get('closest') !== 'off';
$('closest').addEventListener('change', () => { store.set('closest', $('closest').checked ? 'on' : 'off'); pickStops(); });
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
  if (view() !== 'lines') return;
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
        return el('li', {}, a, lineStar(l.id));
      })),
    ]) : [note(linesError || 'Loading lines…')]));
  } else {
    const back = el('a', { className: 'back', href: '#lines', textContent: 'All lines' });
    back.dataset.focus = 'back';
    const r = routes[route], d = lineData?.route === route ? lineData.directions : null;
    const parts = [back];
    if (r) parts.push(el('div', { className: 'line-title' }, routeBadge(r), el('h2', { textContent: lineName(r.long) }), lineStar(route)));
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
      parts.push(...alertPanel(wideAlerts(notices, here), renderLines));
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

// The Alerts tab: "#alerts". Notices about the whole system or a stretch of a line;
// a stop's own notices stay with the stop.
let generalAlerts = null, alertsNote = 'Loading alerts…';

async function refreshAlerts() {
  try {
    await loaded;
    const res = await fetch('/api/alerts');
    if (!res.ok) throw new Error(res.status);
    const { alerts, pending: waiting } = await res.json();
    generalAlerts = alerts;
    alertsNote = alerts ? '' : waiting ? 'Loading alerts…' : "Alerts aren't available right now. Trying again shortly.";
    if (waiting) setTimeout(() => { if (view() === 'alerts') refreshAlerts(); }, 3000);
  } catch {
    alertsNote = generalAlerts ? "Couldn't refresh. These alerts may be out of date." : "Couldn't load alerts. Trying again shortly.";
  }
  renderAlerts();
}

function renderAlerts() {
  if (view() !== 'alerts') return;
  const group = (title, list) => (list.length ? [el('h2', { textContent: title }), el('ul', { className: 'alerts' }, ...list.map(alertItem))] : []);
  const parts = alertsNote ? [el('p', { className: 'note', textContent: alertsNote })] : [];
  if (generalAlerts) {
    parts.push(...group('Lines', generalAlerts.filter((a) => !a.general)), ...group('All of Muni', generalAlerts.filter((a) => a.general)));
    if (!generalAlerts.length) parts.push(el('p', { className: 'note', textContent: 'No general alerts right now.' }));
    parts.push(el('p', { className: 'note', textContent: 'Closed or moved stops are listed with the stop, under Nearby and Lines.' }));
  }
  $('alerts').replaceChildren(...parts);
}

// The Favorites tab: "#favorites".
let favBoard = null, favError = '', favRequest = 0;

const hasLineFavorites = () => [...favorites].some((k) => k.startsWith('line:'));

async function refreshFavorites() {
  if (!favorites.size && view() === 'nearby') return;
  const mine = ++favRequest;
  try {
    await loaded;
    const known = new Set(all.map((s) => s.code));
    const codes = new Set([...favorites].map((k) => k.split('|')[0]).filter((c) => known.has(c)));
    const place = view() === 'nearby' ? boardPlace() : origin;
    if (place) favoriteLineStops(favorites, all, place).forEach((c) => codes.add(c));
    const data = await fetchBoard([...codes]);
    if (mine !== favRequest) return;
    favBoard = data;
    clockSkew = data.now - Date.now();
    for (const row of expanded.values()) row.stale = true;
    favError = '';
    if (favBoard.livePending) setTimeout(() => { if (mine === favRequest && (view() === 'favorites' || view() === 'nearby')) refreshFavorites(); }, 5000);
  } catch {
    if (mine !== favRequest) return;
    favError = favBoard ? "Couldn't refresh. These times may be out of date. Trying again shortly." : "Couldn't load your favorites. Trying again shortly.";
  }
  if (view() === 'favorites' || view() === 'nearby') renderView();
}

function renderFavorites() {
  if (view() !== 'favorites') return;
  const now = Date.now() + clockSkew, byCode = new Map(all.map((s) => [s.code, s]));
  const linesAt = (c) => favBoard?.stops[c] && upcoming(favBoard.stops[c], now);
  const list = favoriteStops(favorites, (c) => byCode.get(c), linesAt)
    .map((s) => ({ ...s, dist: origin ? metres(origin.lat, origin.lon, s.lat, s.lon) : null }));
  const lead = (s) => (s.lines[0] ?? s.idle[0]).route;
  const lines = (origin ? favoriteLines(favorites, all, origin, linesAt) : []).map((s, i, a) => ({ ...s, byLine: true, again: i > 0 && lead(a[i - 1]) === lead(s) }));
  const status = !favorites.size ? 'No favorites yet. Star a line under Lines to see it at the closest stop to you. Under Nearby, star a stop to save all of it, or a line there to save it at that stop. Favorites are saved in this browser.'
    : favError || (!favBoard ? 'Loading departures…' : favBoard.livePending ? 'Showing scheduled times while live predictions load…'
      : !favBoard.live ? 'Live predictions are unavailable right now, so these are scheduled times.' : '');
  if ($('fav-status').textContent !== status) $('fav-status').textContent = status;
  $('fav-status').hidden = !status;
  const starred = hasLineFavorites();
  $('fav-lines-title').hidden = !starred;
  $('fav-stops-title').hidden = !starred || !list.length;
  $('fav-place').hidden = !starred || Boolean(origin);
  $('fav-where').textContent = placeError || 'To show the closest stop on your starred lines, share your location.';
  const both = [...lines, ...list], shown = new Set(both.flatMap((s) => [...s.lines, ...s.idle].map((l) => l.route)));
  const wide = wideAlerts(favBoard?.alerts ?? [], new Set(both.map((s) => s.code))).filter((a) => a.routes.some((x) => shown.has(x)));
  $('fav-alerts').replaceChildren(...alertPanel(wide, renderFavorites));
  fillStops($('fav-lines'), lines, now, favBoard?.alerts);
  fillStops($('fav-stops'), list, now, favBoard?.alerts);
}

const VIEWS = {
  nearby: [render, refresh], favorites: [renderFavorites, refreshFavorites],
  lines: [renderLines, refreshLines], alerts: [renderAlerts, refreshAlerts],
};
const view = () => ({ '': 'nearby', '#favorites': 'favorites', '#alerts': 'alerts' })[location.hash] ?? 'lines';
const renderView = () => VIEWS[view()][0]();
const refreshTab = () => VIEWS[view()][1]();

let asked = false;
loaded.then(() => { if (view() === 'nearby') { renderView(); refreshFavorites(); } }, () => {}); // the board needn't wait for a location
function showView() {
  for (const name of Object.keys(VIEWS)) {
    const on = name === view();
    $(name).hidden = !on;
    if (on) $(`tab-${name}`).setAttribute('aria-current', 'page'); else $(`tab-${name}`).removeAttribute('aria-current');
  }
  renderView();
  // Only what depends on where you are asks for a location.
  if (!asked && (view() === 'nearby' || (view() === 'favorites' && hasLineFavorites()))) { asked = true; locate(); }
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
setInterval(() => { if (document.hidden || Date.now() - lastScroll < 1500) return; if (location.hash || board) renderView(); /* don't cut off a swipe */ }, 10_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

showView();
