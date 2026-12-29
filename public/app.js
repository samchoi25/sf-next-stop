import { metres, distanceText, walkMinutes, nearby, upcoming, sortStops, searchStops, walkingUrls, mergeMatches } from './logic.js';

const $ = (id) => document.getElementById(id);
const REFRESH_MS = 30_000;
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let all = [], routes = {}, mapsKey = '';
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
  if (!near.length) return;
  const mine = ++request;
  try {
    const res = await fetch(`/api/arrivals?stops=${near.map((s) => s.code).join()}`);
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    if (mine !== request) return; // a newer request has taken over
    board = data;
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

function lineRow(line, now) {
  const r = routes[line.route] ?? { name: line.route, long: '', color: '444444', text: 'FFFFFF' };
  const mins = (t) => Math.max(0, Math.floor((t - now) / 60_000));
  const [first, ...rest] = line.times;
  const m = mins(first.t);
  const badge = el('span', { className: `badge${r.name.length > 3 ? ' long' : ''}`, textContent: r.name });
  badge.style.background = `#${r.color}`;
  badge.style.color = `#${r.text}`;

  const next = el('span', { className: `next${first.live ? ' is-live' : ''}` });
  if (m === 0) next.append('Now');
  else next.append(String(m), el('i', { textContent: ' min' }));
  const times = el('div', { className: 'times' }, next);
  if (rest.length) times.append(el('span', { className: 'later', textContent: `then ${rest.map((x) => mins(x.t)).join(', ')}` }));

  const direction = line.dir === 1 ? 'Inbound' : 'Outbound';
  return el('li', {}, badge,
    el('div', { className: 'dest' }, first.dest || r.long,
      el('small', {}, `${direction}, `, el('span', { className: first.live ? 'is-live' : '', textContent: first.live ? 'live' : 'scheduled' }))),
    times);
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
  map.setAttribute('aria-label', `${walk} min walk, choose a maps app for directions to ${s.name}`);
  const row = el('li', { className: 'stop' },
    el('h2', { textContent: s.name }),
    el('p', { className: 'meta' }, `${distanceText(s.dist)}, `, map, `, stop ${s.code}`));
  if (s.lines.length) row.append(el('ul', { className: 'lines' }, ...s.lines.map((l) => lineRow(l, now))));
  else if (s.known) row.append(el('p', { className: 'none', textContent: 'Nothing due in the next 90 minutes.' }));
  return row;
}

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

  // Keep keyboard focus on the same directions link across redraws.
  const focused = document.activeElement?.closest?.('.stop')?.dataset.code;
  $('stops').replaceChildren(...rows.map((s) => {
    const row = stopRow(s, now);
    row.dataset.code = s.code;
    return row;
  }));
  if (focused) document.querySelector(`.stop[data-code="${focused}"] a`)?.focus({ preventScroll: true });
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

setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
setInterval(() => { if (!document.hidden && board) render(); }, 10_000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

locate();
