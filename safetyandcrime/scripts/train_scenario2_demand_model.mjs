#!/usr/bin/env node
// Build high-demand labels from October 2026 late-night alightings and train
// interpretable logistic-regression and random-forest baselines.
// Usage: node train_scenario2_demand_model.mjs [input-dir] [output-dir]
import fs from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const inputDir = path.resolve(process.argv[2] || path.join(root, 'model_training', 'input'));
const outputDir = path.resolve(process.argv[3] || path.join(root, 'model_training', 'output'));
const file = name => path.join(inputDir, name);
const OUTER_FOLDS = 5;
const INTERNAL_FOLDS = 4;
const RADIUS_M = 400;
const SEED = 20261211;

function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell.length || row.length) { row.push(cell.replace(/\r$/, '')); rows.push(row); }
  const headers = rows.shift() || [];
  return rows.filter(r => r.some(v => v !== '')).map(r => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? ''])));
}

async function readCsv(name) { return parseCsv(await fs.readFile(file(name), 'utf8')); }
const number = v => v === '' || v === null || v === undefined || v === '*' ? NaN : Number(String(v).replace(/,/g, ''));
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN;
const median = a => { const s = a.filter(Number.isFinite).sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : 0; };
const quantile = (a, q) => { const s = [...a].sort((x, y) => x - y); const p = (s.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p); return s[lo] + (s[hi] - s[lo]) * (p - lo); };
const daysInMonth = ym => { const y = Number(ym.slice(0, 4)), m = Number(ym.slice(4, 6)); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };

function gridCenter(id) {
  const m = String(id).match(/(\d{4})(\d{4})$/);
  if (!m) return null;
  return [900000 + Number(m[1]) * 10 + 125, 1900000 + Number(m[2]) * 10 + 125];
}
function gridPopulation(rows) {
  const byGridHour = new Map();
  for (const r of rows) {
    const id = r['250M격자'];
    const hour = String(r['시간']).padStart(2, '0');
    const value = number(r['생활인구합계_7일평균']);
    if (!id || !['23', '00', '01'].includes(hour) || !Number.isFinite(value)) continue;
    const key = `${id}|${hour}`;
    // A grid can be linked to multiple administrative dongs. Use the maximum
    // reported value rather than summing duplicate linked rows.
    byGridHour.set(key, Math.max(byGridHour.get(key) ?? -Infinity, value));
  }
  const ids = new Set([...byGridHour.keys()].map(k => k.split('|')[0]));
  const cells = [];
  for (const id of ids) {
    const xy = gridCenter(id);
    const values = ['23', '00', '01'].map(h => byGridHour.get(`${id}|${h}`));
    if (xy && values.every(Number.isFinite)) cells.push({ id, x: xy[0], y: xy[1], pop: mean(values) });
  }
  return cells;
}
function withinPopulation(stop, cells, radius) {
  const included = cells.filter(c => Math.hypot(stop.x - c.x, stop.y - c.y) <= radius);
  return included.length ? { value: included.reduce((s, c) => s + c.pop, 0), grids: included.length } : { value: NaN, grids: 0 };
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => { s = (1664525 * s + 1013904223) >>> 0; return s / 4294967296; };
}
function shuffle(a, rng) { const out = [...a]; for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; } return out; }

function foldsByBlock(rows, k, seed) {
  const groups = new Map();
  rows.forEach((r, i) => {
    const key = `${Math.floor(r.x / 1000)}:${Math.floor(r.y / 1000)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  });
  const rng = makeRng(seed);
  const list = shuffle([...groups.entries()], rng).sort((a, b) => b[1].length - a[1].length);
  const assigned = Array.from({ length: k }, () => []), sizes = Array(k).fill(0);
  for (const [, idx] of list) {
    const f = sizes.indexOf(Math.min(...sizes));
    assigned[f].push(...idx); sizes[f] += idx.length;
  }
  return { assigned, groups: groups.size, sizes };
}

function prepareX(rows) {
  return rows.map(r => [
    Number.isFinite(r.living_population_400m) ? Math.log1p(Math.max(0, r.living_population_400m)) : NaN,
    Number.isFinite(r.dong_population_density) ? Math.log1p(Math.max(0, r.dong_population_density)) : NaN,
    Number.isFinite(r.dong_avg_household_size) ? Math.log1p(Math.max(0, r.dong_avg_household_size)) : NaN,
    Number.isFinite(r.route_count_oct2026) ? Math.log1p(Math.max(0, r.route_count_oct2026)) : NaN,
    Number.isFinite(r.nearest_observed_night_operation_m) ? Math.log1p(Math.max(0, r.nearest_observed_night_operation_m)) : NaN,
  ]);
}
function prepareXBase(rows) {
  return rows.map(r => [
    Number.isFinite(r.living_population_400m) ? Math.log1p(Math.max(0, r.living_population_400m)) : NaN,
    Number.isFinite(r.route_count_oct2026) ? Math.log1p(Math.max(0, r.route_count_oct2026)) : NaN,
    Number.isFinite(r.nearest_observed_night_operation_m) ? Math.log1p(Math.max(0, r.nearest_observed_night_operation_m)) : NaN,
  ]);
}
const BASE_FEATURE_NAMES = ['생활인구_400m_log1p', '노선수_log1p', '관측심야운행정류장까지거리_m_log1p'];
const FEATURE_NAMES = ['생활인구_400m_log1p', '행정동_인구밀도_log1p', '행정동_세대당인구_log1p', '노선수_log1p', '관측심야운행정류장까지거리_m_log1p'];

function fitScale(X) {
  const medians = X[0].map((_, j) => median(X.map(r => r[j])));
  const imputed = X.map(r => r.map((v, j) => Number.isFinite(v) ? v : medians[j]));
  const means = X[0].map((_, j) => mean(imputed.map(r => r[j])));
  const stds = X[0].map((_, j) => Math.sqrt(mean(imputed.map(r => (r[j] - means[j]) ** 2)) || 0) || 1);
  return { medians, means, stds };
}
function applyScale(X, scale) {
  return X.map(r => r.map((v, j) => ((Number.isFinite(v) ? v : scale.medians[j]) - scale.means[j]) / scale.stds[j]));
}
function sigmoid(z) { if (z > 35) return 1; if (z < -35) return 0; return 1 / (1 + Math.exp(-z)); }
function fitLogistic(Xraw, y, C) {
  const scale = fitScale(Xraw), X = applyScale(Xraw, scale), p = X[0].length;
  const w = Array(p + 1).fill(0), lambda = 1 / C, lr = 0.12;
  for (let epoch = 0; epoch < 1800; epoch++) {
    const grad = Array(p + 1).fill(0);
    for (let i = 0; i < X.length; i++) {
      const pred = sigmoid(w[0] + X[i].reduce((s, v, j) => s + v * w[j + 1], 0));
      const err = pred - y[i]; grad[0] += err;
      for (let j = 0; j < p; j++) grad[j + 1] += err * X[i][j];
    }
    for (let j = 0; j < p + 1; j++) grad[j] = grad[j] / X.length + (j ? lambda * w[j] / X.length : 0);
    for (let j = 0; j < p + 1; j++) w[j] -= lr * grad[j];
  }
  return { type: 'logistic', C, scale, weights: w };
}
function predictLogistic(model, Xraw) {
  const X = applyScale(Xraw, model.scale);
  return X.map(r => sigmoid(model.weights[0] + r.reduce((s, v, j) => s + v * model.weights[j + 1], 0)));
}

function gini(pos, n) { if (!n) return 0; const p = pos / n; return 2 * p * (1 - p); }
function buildTree(X, y, indices, options, rng, depth = 0, importance = Array(X[0].length).fill(0)) {
  const positives = indices.reduce((s, i) => s + y[i], 0), prob = (positives + 1) / (indices.length + 2);
  const leaf = { p: prob, n: indices.length };
  if (depth >= options.maxDepth || indices.length < 2 * options.minLeaf || positives === 0 || positives === indices.length) return { node: leaf, importance };
  const allFeatures = X[0].map((_, j) => j);
  const subsetSize = Math.max(1, Math.ceil(Math.sqrt(allFeatures.length)));
  const features = shuffle(allFeatures, rng).slice(0, subsetSize);
  let best = null, parent = gini(positives, indices.length);
  for (const feature of features) {
    const sorted = indices.map(i => ({ i, x: X[i][feature] })).sort((a, b) => a.x - b.x);
    let leftPos = 0;
    for (let k = 1; k < sorted.length; k++) {
      leftPos += y[sorted[k - 1].i];
      if (k < options.minLeaf || sorted.length - k < options.minLeaf || sorted[k - 1].x === sorted[k].x) continue;
      const rightPos = positives - leftPos;
      const gain = parent - (k / indices.length) * gini(leftPos, k) - ((indices.length - k) / indices.length) * gini(rightPos, indices.length - k);
      if (!best || gain > best.gain) best = { feature, threshold: (sorted[k - 1].x + sorted[k].x) / 2, gain, left: sorted.slice(0, k).map(r => r.i), right: sorted.slice(k).map(r => r.i) };
    }
  }
  if (!best || best.gain < 1e-8) return { node: leaf, importance };
  importance[best.feature] += best.gain * indices.length;
  const left = buildTree(X, y, best.left, options, rng, depth + 1, importance).node;
  const right = buildTree(X, y, best.right, options, rng, depth + 1, importance).node;
  return { node: { f: best.feature, t: best.threshold, l: left, r: right }, importance };
}
function fitForest(X, y, options, seed) {
  const rng = makeRng(seed), trees = [], importance = Array(X[0].length).fill(0);
  for (let t = 0; t < options.trees; t++) {
    const sample = Array.from({ length: X.length }, () => Math.floor(rng() * X.length));
    const built = buildTree(X, y, sample, options, rng);
    trees.push(built.node);
    built.importance.forEach((v, j) => importance[j] += v);
  }
  const total = importance.reduce((s, v) => s + v, 0) || 1;
  return { type: 'random_forest', options, seed, trees, importance: importance.map(v => v / total) };
}
function treePredict(node, x) { while (node.f !== undefined) node = x[node.f] <= node.t ? node.l : node.r; return node.p; }
function predictForest(model, X) { return X.map(x => mean(model.trees.map(t => treePredict(t, x)))); }

function auc(y, p) {
  const items = y.map((v, i) => ({ y: v, p: p[i] })).sort((a, b) => a.p - b.p);
  const positives = y.reduce((s, v) => s + v, 0), negatives = y.length - positives;
  if (!positives || !negatives) return NaN;
  let rankSum = 0, i = 0;
  while (i < items.length) { let j = i + 1; while (j < items.length && items[j].p === items[i].p) j++; const avgRank = ((i + 1) + j) / 2; for (let k = i; k < j; k++) if (items[k].y) rankSum += avgRank; i = j; }
  return (rankSum - positives * (positives + 1) / 2) / (positives * negatives);
}
function metrics(y, p, threshold = 0.5) {
  const pred = p.map(v => v >= threshold ? 1 : 0);
  const tp = pred.reduce((s, v, i) => s + (v && y[i] ? 1 : 0), 0), fp = pred.reduce((s, v, i) => s + (v && !y[i] ? 1 : 0), 0), fn = pred.reduce((s, v, i) => s + (!v && y[i] ? 1 : 0), 0), tn = y.length - tp - fp - fn;
  const k = Math.max(1, Math.ceil(y.length * 0.25)), top = p.map((v, i) => ({ v, y: y[i] })).sort((a, b) => b.v - a.v).slice(0, k), topTP = top.reduce((s, r) => s + r.y, 0);
  return { n: y.length, positives: y.reduce((s, v) => s + v, 0), auc: auc(y, p), decision_threshold: threshold, accuracy: (tp + tn) / y.length, precision_at_threshold: tp / (tp + fp || 1), recall_at_threshold: tp / (tp + fn || 1), f1_at_threshold: (2 * tp) / (2 * tp + fp + fn || 1), precision_top25pct: topTP / k, recall_top25pct: topTP / (y.reduce((s, v) => s + v, 0) || 1), top25_count: k };
}
function bestF1Threshold(y, p) {
  const thresholds = [...new Set(p.filter(Number.isFinite))].sort((a, b) => a - b);
  let best = { threshold: 0.5, f1: -1 };
  for (const threshold of thresholds) {
    const m = metrics(y, p, threshold);
    if (m.f1_at_threshold > best.f1) best = { threshold, f1: m.f1_at_threshold };
  }
  return best.threshold;
}
function subset(a, idx) { return idx.map(i => a[i]); }
function evaluateCv(rows, X, y, modelType, options, k, seed) {
  const { assigned } = foldsByBlock(rows, k, seed), oof = Array(rows.length).fill(NaN);
  for (let f = 0; f < k; f++) {
    const test = assigned[f], train = assigned.filter((_, j) => j !== f).flat();
    const model = modelType === 'logistic' ? fitLogistic(subset(X, train), subset(y, train), options.C) : fitForest(subset(X, train), subset(y, train), options, seed + f * 137);
    const preds = modelType === 'logistic' ? predictLogistic(model, subset(X, test)) : predictForest(model, subset(X, test));
    test.forEach((idx, j) => oof[idx] = preds[j]);
  }
  return { oof, metrics: metrics(y, oof) };
}
function groupSpatialTrainTest(rows) {
  const folds = foldsByBlock(rows, OUTER_FOLDS, SEED);
  const testIdx = folds.assigned[0];
  const trainIdx = folds.assigned.slice(1).flat();
  return { trainIdx, testIdx, folds };
}
function tune(rows, X, y, modelType, seed) {
  const candidates = modelType === 'logistic' ? [{ C: 0.1 }, { C: 1 }, { C: 10 }] : [
    { trees: 80, maxDepth: 2, minLeaf: 5 }, { trees: 80, maxDepth: 3, minLeaf: 5 }, { trees: 80, maxDepth: 4, minLeaf: 5 },
    { trees: 80, maxDepth: 2, minLeaf: 10 }, { trees: 80, maxDepth: 3, minLeaf: 10 }, { trees: 80, maxDepth: 4, minLeaf: 10 },
  ];
  const split = groupSpatialTrainTest(rows), base = split.trainIdx;
  const innerRows = subset(rows, base), innerX = subset(X, base), innerY = subset(y, base);
  const results = candidates.map((opts, i) => ({ options: opts, ...evaluateCv(innerRows, innerX, innerY, modelType, opts, INTERNAL_FOLDS, seed + i * 997) }));
  results.sort((a, b) => (Number.isFinite(b.metrics.auc) ? b.metrics.auc : -1) - (Number.isFinite(a.metrics.auc) ? a.metrics.auc : -1));
  results[0].decisionThreshold = bestF1Threshold(innerY, results[0].oof);
  results[0].metrics = metrics(innerY, results[0].oof, results[0].decisionThreshold);
  return { selected: results[0], all: results, split };
}

function csvCell(v) { const s = v === null || v === undefined || !Number.isFinite(v) ? '' : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }
function writeCsv(rows, headers) { return [headers.join(','), ...rows.map(r => headers.map(h => csvCell(r[h])).join(','))].join('\n') + '\n'; }

await fs.mkdir(outputDir, { recursive: true });
const origins = await readCsv('gwanak_bus_origins_202610.csv');
const trends = await readCsv('bus_approved_315_stops_monthly_24m.csv');
const living = await readCsv('gwanak_7day_hourly_mean_202611.csv');
const operating = await readCsv('gwanak_night_bus_stops_468_202611.csv');
const dongStats = await readCsv('gwanak_dong_population_202609.csv');
const cells = gridPopulation(living);
const owlStops = operating.map(r => ({ x: number(r.x_5179), y: number(r.y_5179) })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y));
const dongByName = new Map(dongStats.map(r => [String(r.dong_name).trim(), {
  area: number(r.area_km2), households: number(r.households), population: number(r.population)
}]));
const operationByArs = new Map(operating.map(r => [String(r.ARS_ID).trim(), r]));

const routeByArs = new Map();
for (const r of trends) {
  const ars = String(r['버스정류장ARS번호']).trim();
  const val = number(r['노선 수']);
  if (!ars || !Number.isFinite(val)) continue;
  if (!routeByArs.has(ars)) routeByArs.set(ars, []);
  routeByArs.get(ars).push(val);
}
const rows = origins.map(o => {
  const x = number(o.x_5179), y = number(o.y_5179), ars = String(o.ars_id).trim();
  const alight = number(o.alight_night_total), dayCount = daysInMonth(String(o.month));
  const pop = withinPopulation({ x, y }, cells, RADIUS_M);
  const owlDistance = owlStops.length ? Math.min(...owlStops.map(s => Math.hypot(x - s.x, y - s.y))) : NaN;
  let dongRow = operationByArs.get(ars), dongMappingMethod = dongRow ? 'ARS_ID_exact' : 'unmatched';
  if (!dongRow) {
    const nearest = operating.map(r => ({ row: r, distance: Math.hypot(x - number(r.x_5179), y - number(r.y_5179)) })).sort((a, b) => a.distance - b.distance)[0];
    if (nearest && nearest.distance <= 100 && nearest.row.boundary_class === 'gwanak_interior') {
      dongRow = nearest.row;
      dongMappingMethod = `nearest_observed_stop_${nearest.distance.toFixed(1)}m`;
    }
  }
  const dongName = dongRow?.gwanak_dong_name_or_nearest || '';
  const dong = dongByName.get(dongName);
  return {
    origin_id: o.origin_id, ars_id: ars, stop_name: o.stop_name, longitude: number(o.longitude), latitude: number(o.latitude), x, y,
    month: o.month, monthly_late_night_alighting: alight, observed_days: dayCount, daily_late_night_alighting: alight / dayCount,
    is_high_demand: null, route_count_oct2026: number(o.route_count), route_count_avg24m: mean(routeByArs.get(ars) || []),
    living_population_400m: pop.value, living_grid_count_400m: pop.grids, nearest_observed_night_operation_m: owlDistance,
    dong_name: dongName, dong_mapping_method: dongMappingMethod,
    dong_population_density: dong ? dong.population / dong.area : NaN,
    dong_avg_household_size: dong ? dong.population / dong.households : NaN,
    spatial_block_1km: `${Math.floor(x / 1000)}:${Math.floor(y / 1000)}`
  };
});
const valid = rows.filter(r => [r.daily_late_night_alighting, r.route_count_oct2026, r.living_population_400m, r.nearest_observed_night_operation_m, r.dong_population_density, r.dong_avg_household_size].every(Number.isFinite));
if (valid.length < 50) throw new Error(`완전 관측 표본이 너무 적습니다: ${valid.length}`);
const threshold = quantile(valid.map(r => r.daily_late_night_alighting), 0.75);
for (const r of valid) r.is_high_demand = r.daily_late_night_alighting >= threshold ? 1 : 0;
const y = valid.map(r => r.is_high_demand);
const X = prepareX(valid);
const split = groupSpatialTrainTest(valid), trainRows = subset(valid, split.trainIdx), testRows = subset(valid, split.testIdx);
const trainX = subset(X, split.trainIdx), trainY = subset(y, split.trainIdx), testX = subset(X, split.testIdx), testY = subset(y, split.testIdx);

const logisticTune = tune(valid, X, y, 'logistic', SEED + 100);
const forestTune = tune(valid, X, y, 'random_forest', SEED + 200);
const logisticTest = fitLogistic(trainX, trainY, logisticTune.selected.options.C);
const forestTest = fitForest(trainX, trainY, forestTune.selected.options, SEED + 300);
const logisticTestMetrics = metrics(testY, predictLogistic(logisticTest, testX), logisticTune.selected.decisionThreshold);
const forestTestMetrics = metrics(testY, predictForest(forestTest, testX), forestTune.selected.decisionThreshold);
const XBase = prepareXBase(valid), trainXBase = subset(XBase, split.trainIdx), testXBase = subset(XBase, split.testIdx);
const logisticBaseTune = tune(valid, XBase, y, 'logistic', SEED + 500);
const forestBaseTune = tune(valid, XBase, y, 'random_forest', SEED + 600);
const logisticBaseTest = fitLogistic(trainXBase, trainY, logisticBaseTune.selected.options.C);
const forestBaseTest = fitForest(trainXBase, trainY, forestBaseTune.selected.options, SEED + 700);
const logisticBaseTestMetrics = metrics(testY, predictLogistic(logisticBaseTest, testXBase), logisticBaseTune.selected.decisionThreshold);
const forestBaseTestMetrics = metrics(testY, predictForest(forestBaseTest, testXBase), forestBaseTune.selected.decisionThreshold);
const bestType = (forestTune.selected.metrics.auc || -1) > (logisticTune.selected.metrics.auc || -1) ? 'random_forest' : 'logistic';
const finalLogistic = fitLogistic(X, y, logisticTune.selected.options.C);
const finalForest = fitForest(X, y, forestTune.selected.options, SEED + 400);
const selectedModel = bestType === 'random_forest' ? finalForest : finalLogistic;
const selectedTune = bestType === 'random_forest' ? forestTune.selected : logisticTune.selected;

const featureImportance = bestType === 'random_forest'
  ? FEATURE_NAMES.map((name, i) => ({ feature: name, importance: selectedModel.importance[i] })).sort((a, b) => b.importance - a.importance)
  : FEATURE_NAMES.map((name, i) => ({ feature: name, standardized_coefficient: finalLogistic.weights[i + 1] })).sort((a, b) => Math.abs(b.standardized_coefficient) - Math.abs(a.standardized_coefficient));

const metricsOut = {
  title: '관악구 심야버스 정류장 고수요 분류 1단계',
  target: { field: 'daily_late_night_alighting', definition: '2026년 10월 23시·00시·01시 하차 월누계 합계 / 31일', high_demand_rule: '유효 정류장별 일평균 하차량의 75th percentile 이상', threshold_people_per_day: threshold, valid_rows: valid.length, high_demand_rows: y.reduce((s, v) => s + v, 0), high_demand_share: y.reduce((s, v) => s + v, 0) / y.length },
  predictors: FEATURE_NAMES.map((name, i) => ({ name, source: ['2026년 11월 생활인구 250m, 격자 중심이 정류장 400m 안에 포함되는 유효 격자의 23/00/01 평균 합계', '2026년 9월 관악구 주민등록 인구 / 행정동 면적(km²)', '2026년 9월 관악구 주민등록 인구 / 세대수', '2026년 10월 정류장별 연결 노선 수', '2026년 11월 9~15일 운행 관측된 정류장 468개 중 최근접 거리'][i] })),
  sample: { observed_stops: origins.length, complete_stops: valid.length, dong_mapping_exact_ars: valid.filter(r => r.dong_mapping_method === 'ARS_ID_exact').length, dong_mapping_nearest_under_100m: valid.filter(r => r.dong_mapping_method.startsWith('nearest_observed_stop_')).length, unique_1km_blocks: split.folds.groups, outer_fold_sizes: split.folds.sizes, spatial_holdout_stops: testRows.length, train_stops: trainRows.length, population_cells_used: cells.length, stops_without_400m_population_grid: rows.length - rows.filter(r => Number.isFinite(r.living_population_400m)).length },
  validation: { method: '1km projected-coordinate block split: 1 spatial fold held out for test; remaining folds used for 4-fold spatial CV hyperparameter selection. Decision threshold is chosen by max F1 on training spatial-CV out-of-fold predictions; top-25% ranking metrics are also reported.', selected_model: bestType, selected_parameters: selectedTune.options, logistic: { cv_auc: logisticTune.selected.metrics.auc, cv_summary: logisticTune.selected.metrics, test: logisticTestMetrics }, random_forest: { cv_auc: forestTune.selected.metrics.auc, cv_summary: forestTune.selected.metrics, test: forestTestMetrics }, feature_importance_or_coefficients: featureImportance },
  feature_set_comparison: {
    core_three: { features: BASE_FEATURE_NAMES, logistic: { cv_auc: logisticBaseTune.selected.metrics.auc, test: logisticBaseTestMetrics }, random_forest: { cv_auc: forestBaseTune.selected.metrics.auc, test: forestBaseTestMetrics } },
    with_dong_population: { features: FEATURE_NAMES, logistic: { cv_auc: logisticTune.selected.metrics.auc, test: logisticTestMetrics }, random_forest: { cv_auc: forestTune.selected.metrics.auc, test: forestTestMetrics } }
  },
  caveats: ['실제 관측 하차량 표본은 검증된 정류장 315곳이며 관악구 모든 정류장을 대표하지 않을 수 있습니다.', '하차량은 2026년 10월, 행정동 인구·세대는 2026년 9월, 생활인구는 2026년 11월 12~18일, 운행 관측은 2026년 11월 9~15일이라 관측 시점이 다릅니다.', '생활인구는 실제 보행량이 아닌 체류 인구 지표입니다. 인접 행정동에 중복 연결된 격자는 시간대별 최댓값으로 중복 합산을 피했습니다.', '두 정류장의 ARS_ID가 운행관측 정류장 표와 일치하지 않아 100m 이내 최근접 관측 정류장으로 행정동을 보완했습니다.', '행정동 인구·세대 변수는 21개 동 수준이라 같은 동의 정류장들은 동일한 값을 공유합니다.', '운행 관측 정류장까지의 거리는 관측된 운행 이벤트 기반이며 공인 시간표의 운행 여부를 완전히 나타내지 않습니다.', '상위 25% 기준과 설명변수는 관악구 표본 내부에서 만든 초기 분류기이며 서울 전체로 일반화할 수 없습니다.'],
  source_files: ['gwanak_bus_origins_202610.csv', 'bus_approved_315_stops_monthly_24m.csv', 'gwanak_7day_hourly_mean_202611.csv', 'gwanak_night_bus_stops_468_202611.csv', 'gwanak_dong_population_202609.csv']
};
const finalArtifact = {
  model_type: bestType, features: FEATURE_NAMES, feature_transform: 'log1p',
  target: metricsOut.target, selected_parameters: selectedTune.options,
  model: selectedModel,
  prediction_note: '분류확률은 검증된 315개 정류장 표본에서 학습된 고수요 가능성 점수이며 실제 승객 수 예측값이 아닙니다.'
};

const trendByArs = new Map();
for (const r of trends) {
  const ars = String(r['버스정류장ARS번호']).trim();
  const value = number(r['심야하차_합계']);
  const ym = String(r['사용년월']);
  if (!ars || !Number.isFinite(value)) continue;
  if (!trendByArs.has(ars)) trendByArs.set(ars, []);
  trendByArs.get(ars).push(value / daysInMonth(ym));
}
const trendTargets = valid.map(r => ({ ars: r.ars_id, value: mean(trendByArs.get(r.ars_id) || []) })).filter(r => Number.isFinite(r.value));
function rankValues(values) {
  const sorted = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v), ranks = Array(values.length);
  for (let i = 0; i < sorted.length;) {
    let j = i + 1;
    while (j < sorted.length && sorted[j].v === sorted[i].v) j++;
    const rank = ((i + 1) + j) / 2;
    for (let k = i; k < j; k++) ranks[sorted[k].i] = rank;
    i = j;
  }
  return ranks;
}
const octByArs = new Map(valid.map(r => [r.ars_id, r.daily_late_night_alighting]));
const octVals = trendTargets.map(r => octByArs.get(r.ars)), histVals = trendTargets.map(r => r.value);
const octRanks = rankValues(octVals), histRanks = rankValues(histVals), octMeanRank = mean(octRanks), histMeanRank = mean(histRanks);
const spearman = mean(octRanks.map((v, i) => (v - octMeanRank) * (histRanks[i] - histMeanRank))) / (Math.sqrt(mean(octRanks.map(v => (v - octMeanRank) ** 2)) * mean(histRanks.map(v => (v - histMeanRank) ** 2))) || 1);
const topK = Math.ceil(trendTargets.length * 0.25);
const octTop = new Set(trendTargets.slice().sort((a, b) => octByArs.get(b.ars) - octByArs.get(a.ars)).slice(0, topK).map(r => r.ars));
const histTop = new Set(trendTargets.slice().sort((a, b) => b.value - a.value).slice(0, topK).map(r => r.ars));
metricsOut.target_stability = {
  method: '2024-11~2026-10 월별 심야하차 합계를 월 일수로 나눈 뒤 정류장별 평균',
  stops_with_monthly_history: trendTargets.length,
  spearman_rank_correlation_vs_october_2026: spearman,
  top25_overlap_count: [...octTop].filter(ars => histTop.has(ars)).length,
  top25_overlap_share_of_october_top25: [...octTop].filter(ars => histTop.has(ars)).length / octTop.size
};
// Rewrite after the stability analysis has been added.
await fs.writeFile(path.join(outputDir, 'metrics.json'), JSON.stringify(metricsOut, null, 2) + '\n', 'utf8');
await fs.writeFile(path.join(outputDir, 'model.json'), JSON.stringify({ ...finalArtifact, decision_threshold: selectedTune.decisionThreshold }, null, 2) + '\n', 'utf8');

const csvHeaders = ['origin_id','ars_id','stop_name','longitude','latitude','month','monthly_late_night_alighting','observed_days','daily_late_night_alighting','is_high_demand','route_count_oct2026','route_count_avg24m','living_population_400m','living_grid_count_400m','dong_name','dong_mapping_method','dong_population_density','dong_avg_household_size','nearest_observed_night_operation_m','spatial_block_1km'];
await fs.writeFile(path.join(outputDir, 'training_rows.csv'), writeCsv(valid, csvHeaders), 'utf8');
await fs.writeFile(path.join(outputDir, 'metrics.json'), JSON.stringify(metricsOut, null, 2) + '\n', 'utf8');
await fs.writeFile(path.join(outputDir, 'model.json'), JSON.stringify(finalArtifact, null, 2) + '\n', 'utf8');
console.log(JSON.stringify({ outputDir, target: metricsOut.target, sample: metricsOut.sample, validation: metricsOut.validation }, null, 2));

