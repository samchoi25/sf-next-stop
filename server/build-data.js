// Prepares both datasets ahead of time. The server also fetches them if missing.
import { download, save } from './gtfs.js';
import { downloadPlaces } from './places.js';
const timetable = process.env.DATA_FILE || 'data/timetable.json.gz';
const placesFile = process.env.PLACES_FILE || 'data/places.json.gz';
const [t, p] = await Promise.all([download(), downloadPlaces()]);
await save(timetable, t);
await save(placesFile, p);
console.log(`Saved ${t.stops.length} stops, ${Object.keys(t.routes).length} routes, ${p.addresses.reduce((n, a) => n + a.length / 3, 0)} addresses, ${p.corners.length} corners`);
