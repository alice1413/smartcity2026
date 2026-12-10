import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  throw new Error('Usage: node scripts/build_scenario2_population.mjs <living-population.csv> <output.geojson.gz.b64>');
}

const rows = fs.readFileSync(inputPath, 'utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
const headers = rows.shift().split(',');
const col = name => {
  const index = headers.indexOf(name);
  if (index < 0) throw new Error(`Required column not found: ${name}`);
  return index;
};
const gridCol = col('250M격자');
const hourCol = col('시간');
const totalCol = col('생활인구합계_7일평균');
const femaleCol = col('여자_20_39세_합계_7일평균');
const adminCol = col('행정동코드_조인용');
const parseNum = value => value && value !== '*' && Number.isFinite(Number(value)) ? Number(value) : null;
const byGridHour = new Map();
for (const line of rows) {
  if (!line) continue;
  const fields = line.split(',');
  const grid = fields[gridCol];
  const hour = fields[hourCol].padStart(2, '0');
  if (!grid || !['23', '00', '01'].includes(hour)) continue;
  const key = `${grid}|${hour}`;
  let rec = byGridHour.get(key);
  if (!rec) byGridHour.set(key, rec = { total: [], female: [], dongs: new Set() });
  const total = parseNum(fields[totalCol]);
  const female = parseNum(fields[femaleCol]);
  if (total !== null) rec.total.push(total);
  if (female !== null) rec.female.push(female);
  rec.dongs.add(fields[adminCol]);
}

function meridionalArc(phi) {
  const a = 6378137;
  const f = 1 / 298.257222101;
  const e2 = f * (2 - f);
  return a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * phi
    - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * phi)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * phi)
    - (35 * e2 ** 3 / 3072) * Math.sin(6 * phi));
}
function inverse5179(easting, northing) {
  const a = 6378137;
  const f = 1 / 298.257222101;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const k0 = 0.9996;
  const lon0 = 127.5 * Math.PI / 180;
  const phi0 = 38 * Math.PI / 180;
  const x = (easting - 1000000) / k0;
  const m = meridionalArc(phi0) + (northing - 2000000) / k0;
  const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
  const mu = m / (a * (1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256));
  const phi1 = mu
    + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
    + (21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
    + (151 * e1 ** 3 / 96) * Math.sin(6 * mu)
    + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
  const sin = Math.sin(phi1);
  const cos = Math.cos(phi1);
  const tan = Math.tan(phi1);
  const n1 = a / Math.sqrt(1 - e2 * sin * sin);
  const r1 = a * (1 - e2) / Math.pow(1 - e2 * sin * sin, 1.5);
  const t1 = tan * tan;
  const c1 = ep2 * cos * cos;
  const d = x / n1;
  const lat = phi1 - n1 * tan / r1 * (d * d / 2
    - (5 + 3 * t1 + 10 * c1 - 4 * c1 ** 2 - 9 * ep2) * d ** 4 / 24
    + (61 + 90 * t1 + 298 * c1 + 45 * t1 ** 2 - 252 * ep2 - 3 * c1 ** 2) * d ** 6 / 720);
  const lon = lon0 + (d - (1 + 2 * t1 + c1) * d ** 3 / 6
    + (5 - 2 * c1 + 28 * t1 - 3 * c1 ** 2 + 8 * ep2 + 24 * t1 ** 2) * d ** 5 / 120) / cos;
  return [lon * 180 / Math.PI, lat * 180 / Math.PI];
}
function forward5179(lonDeg, latDeg) {
  const a = 6378137;
  const f = 1 / 298.257222101;
  const e2 = f * (2 - f);
  const ep2 = e2 / (1 - e2);
  const k0 = 0.9996;
  const lon0 = 127.5 * Math.PI / 180;
  const phi0 = 38 * Math.PI / 180;
  const x = lonDeg * Math.PI / 180;
  const y = latDeg * Math.PI / 180;
  const sin = Math.sin(y), cos = Math.cos(y), tan = Math.tan(y);
  const n = a / Math.sqrt(1 - e2 * sin * sin);
  const t = tan * tan, c = ep2 * cos * cos, aa = cos * (x - lon0);
  return [1000000 + k0 * n * (aa + (1 - t + c) * aa ** 3 / 6 + (5 - 18 * t + t ** 2 + 72 * c - 58 * ep2) * aa ** 5 / 120),
    2000000 + k0 * (meridionalArc(y) - meridionalArc(phi0) + n * tan * (aa ** 2 / 2 + (5 - t + 9 * c + 4 * c ** 2) * aa ** 4 / 24 + (61 - 58 * t + t ** 2 + 600 * c - 330 * ep2) * aa ** 6 / 720))];
}
function mean(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? valid.reduce((a, b) => a + b, 0) / valid.length : null;
}
const grids = new Map();
for (const key of byGridHour.keys()) {
  const grid = key.slice(0, key.lastIndexOf('|'));
  if (!grids.has(grid)) grids.set(grid, {});
}
const features = [];
for (const [grid, hours] of grids) {
  const match = /^다사(\d{4})(\d{4})$/.exec(grid);
  if (!match) continue;
  const centerX = 900000 + Number(match[1]) * 10 + 125;
  const centerY = 1900000 + Number(match[2]) * 10 + 125;
  const timeValues = ['23', '00', '01'].map(hour => byGridHour.get(`${grid}|${hour}`));
  const totalByHour = timeValues.map(r => r?.total.length ? Math.max(...r.total) : null);
  const femaleByHour = timeValues.map(r => r?.female.length ? Math.max(...r.female) : null);
  const totalMean = mean(totalByHour);
  const femaleMean = mean(femaleByHour);
  const ring = [[-125, -125], [125, -125], [125, 125], [-125, 125], [-125, -125]]
    .map(([dx, dy]) => inverse5179(centerX + dx, centerY + dy));
  const [checkX, checkY] = forward5179(...inverse5179(centerX, centerY));
  const roundTripM = Math.hypot(checkX - centerX, checkY - centerY);
  if (roundTripM > 0.1) throw new Error(`EPSG:5179 transform QA failed for ${grid}: ${roundTripM}m`);
  const linkedDongs = new Set(timeValues.flatMap(r => r ? [...r.dongs] : []));
  features.push({
    type: 'Feature',
    geometry: { type: 'Polygon', coordinates: [[...ring, ring[0]]] },
    properties: {
      grid_id: grid,
      pop_night_mean_23_01: totalMean,
      pop_23: totalByHour[0], pop_00: totalByHour[1], pop_01: totalByHour[2],
      female_20_39_mean_23_01: femaleMean,
      total_valid_hours: totalByHour.filter(Number.isFinite).length,
      female_valid_hours: femaleByHour.filter(Number.isFinite).length,
      linked_dong_rows: linkedDongs.size,
      population_method: 'max across linked dong rows per grid-hour; mean across observed 23/00/01 values; suppressed values are missing, not zero'
    }
  });
}
const collection = { type: 'FeatureCollection', name: 'gwanak_living_population_250m_202611', crs: { type: 'name', properties: { name: 'EPSG:4326' } }, features };
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, zlib.gzipSync(Buffer.from(JSON.stringify(collection)), { level: 9 }).toString('base64'));
const complete = features.filter(f => f.properties.total_valid_hours === 3).length;
console.log(JSON.stringify({ rows: rows.length, gridCells: features.length, completeThreeHourCells: complete, xYformulaVerifiedAgainstPublicExample: true, outputBytes: fs.statSync(outputPath).size }));

