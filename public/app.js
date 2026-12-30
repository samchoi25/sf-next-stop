import { metres, distanceText, walkMinutes, nearby, upcoming, sortStops, searchStops, walkingUrls, mergeMatches, lineName, groupLines, onMap, mapCrop, zoomView, tappedStop, closestStops, closestByLine, lineCards, stopsForLines, lineKey, favoriteStops, wholeLine, favoriteCards, favoriteLineStops, suggestions, runningCards } from './logic.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 30_000;
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let all = [], routes = {}, mapsKey = '', mapFrame = null;
let origin = null;       // { lat, lon, label } ; label is null for GPS
let near = [];           // the stops we ask about
let mapped = [];         // the ones in the list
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
  if (view() === 'favorites') refreshFavorites(); // the closest stops may have changed
}

const sortedBy = () => document.querySelector('[name=sort]:checked').value;
const onlyClosest = () => sortedBy() === 'distance' && $('closest').checked;

function pickStops() {
  if (!origin || !all.length) return;
  const codes = near.map((s) => s.code).join();
  near = (sortedBy() !== 'distance' || onlyClosest() ? stopsForLines : nearby)(all, origin, Number($('radius').value));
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

function toggleAhead(key, stop, line) {
  if (!expanded.delete(key)) {
    expanded.set(key, {});
    loadAhead(key, stop, line);
  }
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
  const b = el('button', { type: 'button', className: 'star', innerHTML: STAR, title: favorites.has(key) ? 'Remove from favorites' : 'Add to favorites', onclick: () => {
    if (!favorites.delete(key)) favorites.add(key);
    store.set('favorites', JSON.stringify([...favorites]));
    renderView();
    if (view() !== 'favorites') return;
    refreshFavorites(); // it may list other stops now
    // A suggestion moves up to the favorites: keep the keyboard on it.
    if (document.activeElement === document.body) [...$('favorites').querySelectorAll('.star')].find((n) => n.dataset.focus === `star ${key}`)?.focus({ preventScroll: true });
  } });
  b.setAttribute('aria-pressed', String(favorites.has(key)));
  b.setAttribute('aria-label', `Favorite ${what}`);
  b.dataset.focus = `star ${key}`;
  return b;
}
const routeOf = (id) => routes[id] ?? { name: id, long: '', color: '444444', text: 'FFFFFF' };
const directionOf = (line) => (line.dir === 1 ? 'Inbound' : 'Outbound');

const lineStar = (route) => starButton(wholeLine(route), `the whole ${routeOf(route).name} line`);
const lineAtStop = (line, stop) => starButton(lineKey(stop.code, line), `${routeOf(line.route).name} ${directionOf(line)} at ${stop.name}`);
const titled = (className, title, star) => el('div', { className }, title, star);

/** A starred line with nothing coming soon. */
const idleRow = (line, stop) => el('li', {}, el('div', { className: 'line-row idle' }, el('div', { className: 'route-cell' }, routeBadge(routeOf(line.route))),
  el('div', { className: 'dest' },
    titled('dest-name', el('span', { textContent: lineName(routeOf(line.route).long) }), lineAtStop(line, stop)),
    el('small', { textContent: `${directionOf(line)}, nothing due in the next 90 minutes` }))));

function lineRow(line, now, at, leads = false) {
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
  const button = el('button', { type: 'button', className: 'line', onclick: () => toggleAhead(key, stop, line) });
  button.setAttribute('aria-label', `Stops ahead on the ${r.name} to ${dest}`);
  button.setAttribute('aria-expanded', String(Boolean(row)));
  button.dataset.focus = key;
  const head = el('div', { className: 'line-row' }, button,
    el('div', { className: 'route-cell' }, badge, ...(leads ? [el('span', { className: 'next-tag', textContent: 'Next' })] : [])),
    el('div', { className: 'dest' }, titled('dest-name', el('span', { textContent: dest.replaceAll('/', '/\u200b') }), lineAtStop(line, at)), el('small', { textContent: direction })),
    times, statusPill(first.live), el('span', { className: 'chevron' }));
  const className = leads ? 'is-next' : '';
  if (!row) return el('li', { className }, head);
  if (row.stale || row.vehicle !== vehicleId(first)) loadAhead(key, stop, line);
  return el('li', { className }, head, aheadList(row, now));
}

/** A walking time that opens directions in a maps app. */
function walkLink(s) {
  const walk = walkMinutes(s.dist);
  const a = el('a', {
    href: walkingUrls(origin, s).google,
    target: '_blank', rel: 'noopener noreferrer', textContent: `${walk} min walk`,
    onclick: (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || !$('walk').showModal) return; // let the link work normally
      e.preventDefault();
      showWalk(s, walk);
    },
  });
  a.dataset.focus = 'walk';
  a.setAttribute('aria-label', `${walk} min walk, choose a maps app for directions to ${s.name}`);
  return a;
}
/** A stop's name. Under Nearby it opens the map there; elsewhere it shows departures near it. */
function stopName(s) {
  const here = view() === 'nearby';
  const b = el('button', { type: 'button', textContent: s.name, title: here ? 'Show on the map' : 'Show departures near here', onclick: () => {
    if (!here) { choose(s); return goNearby(); }
    chosen = s.code;
    renderView();
    openMap(s);
  } });
  b.dataset.focus = 'name';
  return b;
}
/** Remembers which row this is, to find it again once the list is redrawn. */
const marked = (row, code, group = '') => {
  Object.assign(row.dataset, { code, group });
  row.classList.toggle('chosen', view() === 'nearby' && code === chosen);
  return row;
};

const cardTop = (dir, first) => el('div', { className: 'card-top' }, el('span', { className: 'label', textContent: directionOf({ dir }) }), ...(first ? [statusPill(first.live)] : []));
const cardNext = (first, now) => {
  const m = first && Math.max(0, Math.floor((first.t - now) / 60_000));
  const next = el('span', { className: `next${first ? '' : ' none'}` }, !first ? 'None soon' : m === 0 ? 'Now' : String(m));
  if (m) next.append(el('i', { textContent: ' min' }));
  return next;
};

/**
 * A line as a card, at its closest stops. Soonest has a card for each
 * direction; Favorites adds the stops where the line is starred alone.
 */
function lineCard([route, stops], now, alerts) {
  const r = routeOf(route);
  const head = marked(el('div', { className: 'card-head' }, routeBadge(r), el('h2', { textContent: lineName(r.long) }), lineStar(route)), 'line', `${route} ${stops.map((s) => (s.lines[0] ?? s.idle[0]).dir)}`);
  return el('li', { className: 'line-card' }, head, ...stops.map((s) => {
    const [line = s.idle[0]] = s.lines, [first, ...rest] = line.times ?? [], key = lineKey(s.code, line), open = expanded.get(key);
    const next = cardNext(first, now);
    if (first) next.append(el('span', { className: 'chevron' }));
    const times = el(first ? 'button' : 'div', { className: 'card-times', ...(first && { type: 'button', onclick: () => toggleAhead(key, s.code, line) }) }, cardTop(line.dir, first), next,
      ...(rest.length ? [el('span', { className: 'later', textContent: `then ${rest.map((x) => Math.max(0, Math.floor((x.t - now) / 60_000))).join(', ')}` })] : []));
    if (first) {
      times.setAttribute('aria-expanded', String(Boolean(open)));
      times.setAttribute('aria-description', 'Stops ahead');
    }
    times.dataset.focus = key;
    const own = stopAlerts(alerts, s.code).filter((a) => !a.routes.length || a.routes.includes(route));
    if (open && first && (open.stale || open.vehicle !== vehicleId(first))) loadAhead(key, s.code, line);
    return marked(el('div', { className: 'card-row' }, times,
      el('div', { className: 'card-name' }, stopName(s), ...(s.starred ? [lineAtStop(line, s)] : [])),
      el('p', { className: 'meta' }, ...(s.dist === null ? [`Stop ${s.code}`] : [`${distanceText(s.dist)}, `, walkLink(s)])),
      ...(own.length ? [el('ul', { className: 'alerts at-stop' }, ...own.map((a) => alertItem(a)))] : []),
      ...(open && first ? [aheadList(open, now)] : [])), s.code, `${route} ${line.dir}`);
  }));
}

function stopRow(s, now, alerts) {
  const placed = s.dist !== null; // favorites can be shown without a location
  const title = stopName(s);
  const row = el('li', { className: 'stop' }, el('div', { className: 'panel-head' },
    titled('stop-head', el('h2', {}, title), starButton(s.code, `all of ${s.name}, stop ${s.code}`)),
    el('p', { className: 'meta' }, ...(placed ? [`${distanceText(s.dist)}, `, walkLink(s), `, stop ${s.code}`] : [`Stop ${s.code}`]))));
  const mine = s.whole === false ? new Set([...s.lines, ...s.idle].map((l) => l.route)) : null; // only some of its lines are listed
  const notices = stopAlerts(alerts, s.code).filter((a) => !mine || !a.routes.length || a.routes.some((x) => mine.has(x)));
  if (notices.length) row.append(el('ul', { className: 'alerts at-stop' }, ...notices.map((a) => alertItem(a))));
  if (s.lines.length || s.idle?.length) row.append(el('ul', { className: 'lines' }, ...s.lines.map((l, i) => lineRow(l, now, s, i === 0 && s.lines.length > 1)), ...(s.idle ?? []).map((l) => idleRow(l, s))));
  else if (s.known) row.append(el('p', { className: 'none', textContent: 'Nothing due in the next 90 minutes.' }));
  return marked(row, s.code);
}

let chosen = null; // the stop last picked, marked in the list and on the map

const MAX_SCALE = 12, OPEN_SCALE = 8; // pixels per map unit: the closest you can zoom, and the closest it opens
/**
 * Makes a box showing the map image zoomable: pinch, wheel, and drag once zoomed.
 * `home` is the furthest out it goes. While moving, the
 * drawn picture is just stretched; when it settles, that part is drawn again, sharp.
 */
function mapViewer(box, { layer, changed }) {
  let img = box.querySelector('img'), home = null, view = null, drawn = null, dots = [], timer = 0, job = 0, over = null;
  const hoverDot = el('span', { className: 'dot hovered', hidden: true });
  const full = (v) => v.w >= home.w * 0.999;
  /** Zoomed in, or moved off its starting place: either way it can be dragged and is left where it is. */
  const zoomed = () => Boolean(view) && (!full(view) || Math.hypot(view.x - home.x, view.y - home.y) > home.w * 0.001);

  function paint() {
    if (drawn) img.style.transform = `translate(${((drawn.x - view.x) / view.w) * 100}%, ${((drawn.y - view.y) / view.h) * 100}%) scale(${drawn.w / view.w})`;
    box.style.setProperty('--unit', `${box.clientWidth / view.w}px`); // the dots grow with the map
    for (const { node, p } of over ? [...dots, { node: hoverDot, p: over }] : dots) {
      node.style.left = `${((p.x - view.x) / view.w) * 100}%`;
      node.style.top = `${((p.y - view.y) / view.h) * 100}%`;
    }
    box.classList.toggle('zoomed', zoomed());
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
  const pan = (dx, dy) => go({ ...view, x: view.x - (dx / box.clientWidth) * view.w, y: view.y - (dy / box.clientHeight) * view.h });

  box.addEventListener('wheel', (e) => {
    if (!view) return;
    const dy = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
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
    dots(list) { dots = list; layer.replaceChildren(...list.map((d) => d.node), hoverDot); if (view) paint(); },
    /** Colours the stop at a point as hovered, or none. */
    hover(p) {
      over = p;
      hoverDot.hidden = !p || !view;
      if (hoverDot.hidden) return;
      hoverDot.style.left = `${((p.x - view.x) / view.w) * 100}%`;
      hoverDot.style.top = `${((p.y - view.y) / view.h) * 100}%`;
    },
    /** Sets the furthest view out, and the one to start from. */
    home(next, start = next) {
      home = next;
      view = start;
      paint();
      clearTimeout(timer);
      return draw();
    },
  };
}
// The fixed map image. It opens around a stop, or the place being looked at, as far
// out as the chosen distance. A tap zooms in until the stops are far enough apart to
// pick one; then tapping a stop finds it in the list, or moves the location there.
const PICK_SCALE = 1.2, TAP_SCALE = 2; // pixels per map unit
let mapView = null, mapMouse = null; // where the mouse is over the full map
mapView = mapViewer($('map-zoom'), { layer: $('map-dots'), changed(zoomed) {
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
  return tappedStop(all, (s) => {
    const p = onMap(mapFrame, s);
    return Math.hypot((p.x - v.x) * scale - (x - r.left), (p.y - v.y) * scale - (y - r.top));
  });
}
/** Names the stop under the mouse, or else the chosen one, clear of its dot. */
function nameOnMap() {
  const under = mapMouse && mapView?.view ? stopAt(mapMouse.x, mapMouse.y) : null;
  const stop = under ?? (mapView?.view && canPick() ? mapped.find((s) => s.code === chosen) : null);
  $('map-name').hidden = !stop;
  $('map-name').textContent = stop?.name ?? '';
  mapView?.hover(under && under.code !== chosen ? onMap(mapFrame, under) : null);
  if (!stop) return;
  const { y, h } = mapView.view;
  $('map-name').classList.toggle('top', (onMap(mapFrame, stop).y - y) / h > 0.12); // the bottom has a button
}
let mapStop = null; // the stop it was opened on
const CLOSER = 0.7; // opens on the middle of the chosen distance, so stops aren't crowded
function frameMap(whole = false) {
  const box = $('map-zoom'), scale = Math.min(box.clientWidth / mapFrame.width, box.clientHeight / mapFrame.height);
  const w = box.clientWidth / scale, h = box.clientHeight / scale;
  const city = { x: (mapFrame.width - w) / 2, y: (mapFrame.height - h) / 2, w, h }, center = mapStop ?? origin;
  return mapView.home(city, (!whole && center && mapCrop(mapFrame, center, Number($('radius').value) * CLOSER, box.clientWidth, box.clientHeight, OPEN_SCALE)) || city);
}
/** Marks the map: the chosen stop, the place being looked at, and you. */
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
async function openMap(stop = null) {
  if (!mapFrame) return;
  mapStop = stop;
  document.documentElement.classList.add('modal-open');
  $('map').showModal();
  markMap();
  relocate();
  try { await frameMap(); } catch { $('map-hint').textContent = "Couldn't load the map. Close it and try again."; }
}
$('map-show').addEventListener('click', () => openMap());
$('map-zoom').addEventListener('click', (e) => {
  const r = $('map-zoom').getBoundingClientRect(), byKey = e.detail === 0;
  const x = byKey ? r.left + r.width / 2 : e.clientX, y = byKey ? r.top + r.height / 2 : e.clientY;
  if (!mapView.view) return;
  if (!canPick()) return mapView.zoom(TAP_SCALE / mapScale(), x, y);
  const stop = stopAt(x, y);
  if (!stop) return;
  $('map').close();
  const listed = mapped.some((s) => s.code === stop.code);
  if (!listed) choose(stop);
  if (location.hash) goNearby();
  if (!listed) return toListStart(true);
  chosen = stop.code;
  renderView();
  document.querySelector(`#stops [data-code="${chosen}"]`)?.scrollIntoView({ block: 'start' });
});
$('map-zoom').addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse') return;
  mapMouse = { x: e.clientX, y: e.clientY };
  nameOnMap();
});
$('map-zoom').addEventListener('pointerleave', () => { mapMouse = null; nameOnMap(); });
$('map-out').addEventListener('click', () => { frameMap(true).catch(() => {}); $('map-zoom').focus({ preventScroll: true }); });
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
addEventListener('resize', () => { if ($('map').open) frameMap().catch(() => {}); });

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
  document.querySelector(`#${view()} [data-code="${walkCode}"] .meta a`)?.focus({ preventScroll: true }); // the row may have been redrawn
});

/** Redraws a list with what `rows` makes, keeping keyboard focus and each open line's scroll position. */
function fillStops(box, rows) {
  for (const row of expanded.values()) if (row.list?.isConnected) row.scroll = row.list.scrollTop;
  const held = box.contains(document.activeElement) ? document.activeElement.closest('[data-focus]') : null, heldKey = held?.dataset.focus;
  const { code, group } = held?.closest('[data-code]')?.dataset ?? {};
  box.replaceChildren(...rows());
  for (const row of expanded.values()) if (row.list && row.scroll) row.list.scrollTop = row.scroll;
  if (!code) return;
  const row = box.querySelector(`[data-code="${code}"][data-group="${group}"]`);
  [...(row?.querySelectorAll('[data-focus]') ?? [])].find((n) => n.dataset.focus === heldKey)?.focus({ preventScroll: true });
}

function render() {
  $('browse').hidden = !origin;
  $('q').placeholder = origin?.label ?? 'Address or intersection'; // the place being shown, if not where you are
  const now = Date.now() + clockSkew;
  const by = sortedBy();
  const rows = near.map((s) => ({
    ...s, known: Boolean(board?.stops[s.code]), lines: upcoming(board?.stops[s.code], now),
  }));
  $('closest-row').hidden = !origin || by !== 'distance';
  const list = onlyClosest() ? closestStops(rows).map((s) => ({ ...s, whole: false, idle: [] }))
    : by === 'distance' ? sortStops(rows, by)
    : by === 'line' ? closestByLine(rows, (id) => routeOf(id).name)
    : sortStops(closestByLine(rows, (id) => routeOf(id).name), by);
  mapped = by !== 'distance' || onlyClosest() ? near.filter((s) => list.some((x) => x.code === s.code)) : near;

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

  $('stops').classList.toggle('cards', by !== 'distance');
  const alerts = board?.alerts ?? [];
  const cards = by === 'line' ? lineCards(list) : list.map((s) => [s.lines[0]?.route, [s]]);
  fillStops($('stops'), () => (by !== 'distance' ? cards.map((c) => lineCard(c, now, alerts)) : list.map((s) => stopRow(s, now, alerts))));
}

let gps = null; // where you last were, even while looking somewhere else
function located({ coords }) {
  placeError = '';
  gps = { lat: coords.latitude, lon: coords.longitude };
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
function toListStart(always = false) {
  const start = $('nearby').offsetTop;
  if (always || scrollY > start) scrollTo(0, start);
}
function choose(s) {
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  typing++;
  expanded.clear();
  chosen = null;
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
$('locate').addEventListener('click', () => { chosen = null; locate(); toListStart(); });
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

/** Whether to suggest some: when there are none, and from then until the page is reloaded. */
let suggesting = false;
const suggested = () => {
  suggesting ||= !favorites.size;
  return suggesting && origin ? suggestions(all, origin, favorites) : [];
};

async function refreshFavorites() {
  const mine = ++favRequest;
  try {
    await loaded;
    const known = new Set(all.map((s) => s.code));
    const wanted = [...favorites, ...suggested()], codes = new Set(wanted.map((k) => k.split('|')[0]).filter((c) => known.has(c)));
    if (origin) favoriteLineStops(wanted, all, origin).forEach((c) => codes.add(c));
    const data = await fetchBoard([...codes]);
    if (mine !== favRequest) return;
    favBoard = data;
    clockSkew = data.now - Date.now();
    for (const row of expanded.values()) row.stale = true;
    favError = '';
    if (favBoard.livePending) setTimeout(() => { if (mine === favRequest && view() === 'favorites') refreshFavorites(); }, 5000);
  } catch {
    if (mine !== favRequest) return;
    favError = favBoard ? "Couldn't refresh. These times may be out of date. Trying again shortly." : "Couldn't load departures. Trying again shortly.";
  }
  renderFavorites();
}

function renderFavorites() {
  if (view() !== 'favorites') return;
  const now = Date.now() + clockSkew, byCode = new Map(all.map((s) => [s.code, s]));
  const linesAt = (c) => favBoard?.stops[c] && upcoming(favBoard.stops[c], now);
  const stopsOf = (keys) => favoriteStops(keys, (c) => byCode.get(c), linesAt).filter((s) => s.whole) // the rest are among the cards
    .map((s) => ({ ...s, dist: origin ? metres(origin.lat, origin.lon, s.lat, s.lon) : null }));
  const ideas = suggested(), alerts = favBoard?.alerts ?? [];
  const list = stopsOf(favorites), cards = favoriteCards(favorites, all, origin, linesAt);
  const moreStops = stopsOf(ideas), moreCards = runningCards(favoriteCards(ideas, all, origin, linesAt));
  const status = !favorites.size ? `No favorites yet.${favError && ` ${favError}`}`
    : favError || (!favBoard ? 'Loading departures…' : favBoard.livePending ? 'Showing scheduled times while live predictions load…'
      : !favBoard.live ? 'Live predictions are unavailable right now, so these are scheduled times.' : '');
  if ($('fav-status').textContent !== status) $('fav-status').textContent = status;
  $('fav-status').hidden = !status;
  const starred = hasLineFavorites(), anyLines = starred || cards.length > 0;
  $('fav-lines-title').hidden = !anyLines;
  $('fav-stops-title').hidden = !(anyLines || suggesting) || !list.length;
  $('sug-lines-title').hidden = !moreCards.length;
  $('sug-stops-title').hidden = !moreStops.length;
  $('fav-place').hidden = !(starred || suggesting) || Boolean(origin);
  $('fav-where').textContent = placeError || (starred ? 'To show the closest stop on your starred lines, share your location.' : 'To see lines and stops near you, share your location.');
  const both = [...cards.flatMap(([, stops]) => stops), ...list], shown = new Set(both.flatMap((s) => [...s.lines, ...s.idle].map((l) => l.route)));
  const wide = wideAlerts(alerts, new Set(both.map((s) => s.code))).filter((a) => a.routes.some((x) => shown.has(x)));
  $('fav-alerts').replaceChildren(...alertPanel(wide, renderFavorites));
  fillStops($('fav-lines'), () => cards.map((c) => lineCard(c, now, alerts)));
  fillStops($('fav-stops'), () => list.map((s) => stopRow(s, now, alerts)));
  fillStops($('sug-lines'), () => moreCards.map((c) => lineCard(c, now, alerts)));
  fillStops($('sug-stops'), () => moreStops.map((s) => stopRow(s, now, alerts)));
}

const VIEWS = {
  nearby: [render, refresh], favorites: [renderFavorites, refreshFavorites],
  lines: [renderLines, refreshLines], alerts: [renderAlerts, refreshAlerts],
};
const view = () => ({ '': 'nearby', '#favorites': 'favorites', '#alerts': 'alerts' })[location.hash] ?? 'lines';
const renderView = () => VIEWS[view()][0]();
const refreshTab = () => VIEWS[view()][1]();

let asked = false;
function showView() {
  for (const name of Object.keys(VIEWS)) {
    const on = name === view();
    $(name).hidden = !on;
    if (on) $(`tab-${name}`).setAttribute('aria-current', 'page'); else $(`tab-${name}`).removeAttribute('aria-current');
  }
  renderView();
  // Only what depends on where you are asks for a location.
  if (!asked && (view() === 'nearby' || (view() === 'favorites' && (!favorites.size || hasLineFavorites())))) { asked = true; locate(); }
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
