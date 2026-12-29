// Prepares all the data ahead of time. The server also fetches it if missing.
import { download, save } from './gtfs.js';
import { downloadPlaces } from './places.js';
import { buildMap } from './map.js';
let map;
const [t, p] = await Promise.all([download('', async (zip, tt) => { map = await buildMap(zip, tt); }), downloadPlaces()]);
await save(process.env.DATA_FILE || 'data/timetable.json.gz', t);
await save(process.env.PLACES_FILE || 'data/places.json.gz', p);
await save(process.env.MAP_FILE || 'data/map.json.gz', map);
console.log(`Saved ${t.stops.length} stops, ${Object.keys(t.routes).length} routes, ${p.addresses.reduce((n, a) => n + a.length / 3, 0)} addresses, ${p.corners.length} corners, ${Math.round(map.svg.length / 1024)} KB map`);
