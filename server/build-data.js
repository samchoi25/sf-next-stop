import { download, save } from './gtfs.js';
const file = process.env.DATA_FILE || 'data/timetable.json.gz';
const data = await download();
await save(file, data);
console.log(`Saved ${data.stops.length} stops, ${Object.keys(data.routes).length} routes to ${file}`);
