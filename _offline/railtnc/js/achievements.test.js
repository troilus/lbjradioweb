'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

globalThis.RailProtocol = { blockedTrain: () => false };
globalThis.RailLbjModels = require('./lbj_models.js');
globalThis.RailLbj = require('./lbj.js');
globalThis.RailTdcs = require('./tdcs.js');
globalThis.RailTrainType = require('./train_type.js');
const A = require('./achievements.js');

const ARCHIVE = path.join(__dirname, '..', '..', '..', 'archive');
const CAT = fs.readFileSync(path.join(ARCHIVE, 'achievements.json'), 'utf8');
const RAIL = fs.readFileSync(path.join(ARCHIVE, 'rail_lines.json'), 'utf8');

const TIME = new Date(2026, 11, 20, 14, 0, 0).getTime();

function makeEngine(extra) {
  return A.create(Object.assign({ catalog: CAT, railLines: RAIL }, extra || {}));
}

function lbjShort(over) {
  return Object.assign({
    id: 1, addr: 1234000, func: 3, time: TIME, rssi: -70,
    trainKey: '46105', trainNumber: 46105, trainNo: '46105', speed: '120', km: '1234.5', dir: '上行',
    hasShort: true, hasDetail: false, rawOnly: false, quality: 0, hits: 1, raw: [],
  }, over || {});
}

function lbjDetail(over) {
  return Object.assign({
    id: 2, addr: 1234001, func: 3, time: TIME + 5000, rssi: -68,
    trainKey: '', trainNumber: 0, trainNo: '--', speed: '-', km: '-', dir: '上行',
    pref: 'K', model: 'HXD3D', modelCode: 242, reg: '24201893', route: '京沪线',
    latDeg: 31.2, lonDeg: 121.4,
    hasShort: false, hasDetail: true, rawOnly: false, quality: 0, hits: 1, raw: [],
  }, over || {});
}

function tdcsEntry(over) {
  return Object.assign({
    id: 1, time: TIME + 60000, rssi: -45, cls: [0x44, 0, 0, 0], trainNo: 846,
    locoType: 242, locoExt: 0, locoNo: 1893,
    kmValid: true, kmNeg: false, kmInc: true, kmAbs: 123456, speed: 250,
    weight: 18600, length10: 1085, cars: 108, station: 12, stationExt: 0,
    section: 3, route: 5, driver: 7, driverExt: 0, sig: 4, sigType: 4, crew: 1,
    test: false, hits: 1, raw: new Array(45).fill(0),
  }, over || {});
}

test('catalog and rail line catalog parse', () => {
  const cat = A.parseCatalog(CAT);
  assert.ok(cat);
  assert.equal(cat.revision, 7);
  assert.equal(cat.achievements.length, 318);
  /* named-loco achievements are hidden for now (stashed in the App repo) */
  assert.equal(cat.namedLocos.length, 0);
  assert.equal(cat.achievements.some((a) => a.category === 'named'), false);
  const rail = A.buildRailCatalog(RAIL);
  assert.ok(rail);
  assert.equal(rail.lines.length, 2345);
  assert.equal(rail.groupIds().length, 11);
  assert.deepEqual(rail.match('京沪线').map((l) => l.no), ['0002']);
  assert.deepEqual(rail.match('京广线').map((l) => l.no), ['0001']);
  assert.deepEqual(rail.match('京广高').map((l) => l.no), ['3001']);
  assert.deepEqual(rail.match('京广高铁').map((l) => l.no), ['3001']);
  assert.deepEqual(rail.match('京广高速').map((l) => l.no), ['3001']);
  assert.deepEqual(rail.match('胶济客专').map((l) => l.no), ['3011']);
});

test('LBJ short page unlocks basics, counts hits and stores witnesses', () => {
  const eng = makeEngine();
  const ent = lbjShort();
  const n = eng.onLbj(ent, ent, true, true);
  assert.ok(n > 0);
  const st = eng.state();
  assert.equal(st.unlocks.lbj_first > 0, true);
  assert.equal(st.unlocks.lbj_speed_90 > 0, true);
  assert.equal(st.unlocks.lbj_up > 0, true);
  assert.equal(st.counters['count.lbj'], 1);
  assert.equal(st.counters['lbj.maxSpeed'], 120);
  assert.equal(st.hits.num_train_repdigit, undefined);
  /* tdcs-only page facts must not be hit by an LBJ page */
  assert.equal(st.hits.tdcs_rssi_strong, undefined);
  assert.ok(eng.witnessesOf('lbj_first').length === 1);
  assert.match(eng.witnessesOf('lbj_first')[0].s, /46105/);
});

test('repdigit train number, sequential loco and km post patterns', () => {
  const eng = makeEngine();
  const a = lbjShort({ id: 1, trainKey: '011111', trainNumber: 11111, trainNo: '11111' });
  eng.onLbj(a, a, true, true);
  assert.ok(eng.state().sets.trainRepdigit && eng.state().sets.trainRepdigit['11111']);
  const b = lbjDetail({ id: 2, reg: '24201111', model: 'HXD3D' });
  eng.onLbj(b, b, true, true);
  assert.ok(eng.state().sets.locoRepdigit && eng.state().sets.locoRepdigit['1111']);
  const c = tdcsEntry({ id: 3, kmAbs: 123456, trainNo: 1234 });
  eng.onTdcs(c, c, true, true);
  assert.ok(eng.state().sets.kmSeq && eng.state().sets.kmSeq['123456']);
  assert.ok(eng.state().sets.trainSeq && eng.state().sets.trainSeq['1234']);
  /* The same merged card delivered again never counts a second time, even
   * when the page itself is new; a different card with the same pattern does. */
  const before = eng.hitCount('num_loco_repdigit');
  assert.equal(before, 1);
  eng.onLbj(b, b, false, false);
  eng.onLbj(b, b, false, true);
  assert.equal(eng.hitCount('num_loco_repdigit'), before);
  const b2 = lbjDetail({ id: 9, reg: '24202222' });
  eng.onLbj(b2, b2, true, true);
  assert.equal(eng.hitCount('num_loco_repdigit'), before + 1);
});

test('card model: LBJ dirty pages are ignored, valid halves merge once', () => {
  const eng = makeEngine();
  const t0 = TIME;
  const dirty = { addr: 1234000, func: 3, bcd: '------    -----', time: t0, rssi: -100 };
  const good = { addr: 1234000, func: 3, bcd: '012345120 12345', time: t0 + 1000, rssi: -80 };
  const badDetail = {
    addr: 1234001, func: 3, time: t0 + 1500, rssi: -100,
    bcd: '?K24201893????????????????????????????????????????????????',
  };
  const ent = {
    id: 7, addr: 1234000, func: 3, time: t0 + 1000, rssi: -80, hits: 3,
    hasShort: true, hasDetail: true, trainKey: '012345', trainNumber: 12345,
    speed: '120', km: '1234.5', dir: '上行', model: 'HXD3D', reg: '24201893',
    route: '垃圾线路', pref: 'K', latDeg: 30.1, lonDeg: 104.2,
    raw: [badDetail, good, dirty],
  };
  eng.onLbj(ent, good, true, true);
  let st = eng.state();
  assert.equal(st.counters['count.lbj'], 1);
  assert.equal(st.counters['lbj.short'], 1);
  assert.equal(st.counters['lbj.detail'], undefined);
  assert.equal(st.counters['lbj.full'], undefined);
  assert.equal(st.counters['lbj.maxSpeed'], 120);
  assert.equal(st.counters['lbj.maxKm'], 1234.5);
  assert.equal(st.sets.lbjModels, undefined);
  assert.equal(st.sets.routes, undefined);
  assert.equal(st.sets.lbjTrains['012345'], 1);
  eng.onLbj(ent, good, false, false);
  eng.onLbj(ent, good, false, true);
  st = eng.state();
  assert.equal(st.counters['count.lbj'], 1);
  assert.equal(st.counters['lbj.short'], 1);
  assert.equal(eng.hitCount('lbj_speed_120'), 1);
  assert.equal(eng.hitCount('lbj_speed_140'), 0);

  /* a card with both valid halves (no raw pages -> merged fields) is full */
  const both = Object.assign({}, lbjShort({ id: 8 }), {
    hasDetail: true, model: 'HXD3D', modelCode: 242, reg: '24201893',
    route: '京沪线', latDeg: 31.2, lonDeg: 121.4, pref: 'K', raw: [],
  });
  eng.onLbj(both, both, true, true);
  st = eng.state();
  assert.equal(st.counters['lbj.full'], 1);
  assert.equal(st.sets.lbjModels.HXD3D, 1);
  assert.equal(st.sets.routes['京沪线'], 1);
});

test('card model: TDCS merges frames once; negative km and unknown models stay out', () => {
  const eng = makeEngine();
  const ent = tdcsEntry({
    id: 4, trainNo: 5110, weight: 1200, speed: 80, kmNeg: true, kmAbs: 1611391,
    locoType: 250, station: 91, stationExt: 2, driver: 29985, driverExt: 83,
  });
  ent.firstTime = TIME;
  eng.onTdcs(ent, ent, true, true);
  let st = eng.state();
  assert.equal(st.counters['count.tdcs'], 1);
  assert.equal(st.counters['tdcs.maxKm'], undefined);
  assert.equal(st.counters['tdcs.kmNeg'], 1);
  assert.equal(st.sets.tdcsLocoTypes, undefined);
  assert.equal(st.sets.models, undefined);
  assert.equal(st.sets.tdcsStations['91/2'], 1);
  assert.equal(st.sets.tdcsDrivers['29985/83'], 1);
  assert.equal(eng.hitCount('tdcs_weight_1000'), 1);

  /* a newer frame for the same train overwrites the card, not the totals */
  ent.weight = 1500;
  ent.speed = 120;
  ent.kmNeg = false;
  ent.kmAbs = 123456;
  ent.hits = 2;
  ent.time = TIME + 60000;
  eng.onTdcs(ent, ent, false, true);
  st = eng.state();
  assert.equal(st.counters['count.tdcs'], 1);
  assert.equal(st.counters['tdcs.maxWeight'], 1500);
  assert.equal(st.counters['tdcs.maxSpeed'], 120);
  assert.equal(st.counters['tdcs.maxKm'], 123.456);
  assert.equal(eng.hitCount('tdcs_weight_1000'), 1);
  assert.equal(eng.hitCount('tdcs_weight_3000'), 0);
  assert.equal(st.unlocks.tdcs_speed_120 > 0, true);
});

test('named locomotive matching still works when a catalog defines namedLocos', () => {
  /* The published catalog hides named locos (rev 5), so use a tiny catalog
   * with one entry to keep the engine capability covered. */
  const mini = {
    schema: 1, revision: 1, categories: [{ id: 'named', name: '命名机车', order: 1 }],
    namedLocos: [{ key: 'HXD3D-1893', name: '毛泽东号', model: 'HXD3D', number: 1893 }],
    achievements: [{
      id: 'named_maozedong', category: 'named', name: '毛泽东号', desc: '收到「毛泽东号」HXD3D-1893',
      icon: '🚩', rarity: 'epic', points: 150,
      rule: { conds: [{ set: 'namedLocos', any: ['HXD3D-1893'] }], repeat: { set: 'pageNamed', any: ['HXD3D-1893'] } },
    }],
  };
  const eng = A.create({ catalog: JSON.stringify(mini), railLines: RAIL });
  const d = lbjDetail();
  eng.onLbj(d, d, true, true);
  const st = eng.state();
  assert.ok(st.unlocks.named_maozedong > 0);
  assert.ok(st.sets.locoKeys && st.sets.locoKeys['HXD3D-1893']);
  assert.ok(st.sets.namedLocos && st.sets.namedLocos['HXD3D-1893']);
  assert.equal(st.tallies.namedLocos['HXD3D-1893'], 1);
  assert.equal(eng.hitCount('named_maozedong'), 1);
});

test('route catalog and train type from LBJ detail (published catalog)', () => {
  const eng = makeEngine();
  const d = lbjDetail();
  eng.onLbj(d, d, true, true);
  const st = eng.state();
  assert.ok(st.unlocks.line_jinghu > 0);
  assert.ok(st.sets.railLines['0002']);
  assert.ok(st.sets.railGroups.trunk);
  assert.equal(st.sets.lbjModels.HXD3D, 1);
  assert.ok(st.counters['lbj.detail'] >= 1);
});

test('TDCS frame unlocks tdcs achievements and shares train type / rail metrics', () => {
  const eng = makeEngine();
  const t = tdcsEntry();
  eng.onTdcs(t, t, true, true);
  const st = eng.state();
  assert.ok(st.unlocks.tdcs_first > 0);
  assert.ok(st.unlocks.tdcs_full_1 > 0);
  assert.ok(st.unlocks.tdcs_speed_250 > 0);
  assert.ok(st.unlocks.tdcs_weight_10000 > 0);
  assert.ok(st.unlocks.tdcs_cars_100 > 0);
  assert.ok(st.unlocks.tdcs_length_100 > 0);
  assert.ok(st.unlocks.tdcs_rssi_strong > 0);
  assert.equal(st.counters['tdcs.maxSpeed'], 250);
  assert.equal(st.counters['tdcs.maxWeight'], 18600);
  assert.equal(st.counters['tdcs.maxCars'], 108);
  assert.equal(st.counters['tdcs.maxLength'], 108.5);
  assert.ok(st.sets.tdcsClasses.D);
  assert.ok(st.sets.trainTypes && Object.keys(st.sets.trainTypes).length === 1);
  assert.ok(st.sets.models.HXD3D);
  assert.ok(st.sets.locoKeys['HXD3D-1893']);
  /* TDCS test frame only counts frames/test, not fields */
  const before = st.counters['tdcs.maxWeight'];
  const tf = tdcsEntry({ id: 2, test: true, weight: 99999, speed: 999, cars: 250 });
  eng.onTdcs(tf, tf, true, true);
  assert.equal(st.counters['tdcs.maxWeight'], before);
  assert.ok(st.counters['tdcs.test'] >= 1);
});

test('timetable adds bureau, run time, total km and adjacent stations by km', () => {
  const info = {
    no: 'K846', base: 'K846', meta: ['CR400AF', '高速动车组', '', '京局京段'], km: 1318,
    stations: [
      { name: '北京南', line: '京沪高速', km: 0, arr: null, dep: 0 },
      { name: '天津南', line: '京沪高速', km: 131, arr: 35, dep: 37 },
      { name: '济南西', line: '京沪高速', km: 406, arr: 80, dep: 84 },
      { name: '上海虹桥', line: '京沪高速', km: 1318, arr: 610, dep: null },
    ],
  };
  const eng = makeEngine({ trainInfo: (no) => (no === 'K846' ? info : null) });
  const d = lbjDetail({ id: 5, pref: 'K', trainKey: '000846', trainNumber: 846, trainNo: 'K846', route: '京沪高速', km: '131.5', model: 'HXD3D', reg: '24201893' });
  d.hasShort = true;
  d.speed = '200';
  eng.onLbj(d, d, true, true);
  const st = eng.state();
  assert.ok(st.sets.stations['天津南'], 'prev station');
  assert.ok(st.sets.stations['济南西'], 'next station');
  assert.equal(st.sets.stations['北京南'], undefined);
  assert.equal(st.sets.stations['上海虹桥'], undefined);
  assert.ok(st.sets.bureaus['京局京段']);
  assert.ok(st.sets.bureauGroups['京局']);
  assert.equal(st.counters['time.runMax'], 610);
  assert.equal(st.counters['time.totalKmMax'], 1318);
  assert.equal(st.counters['time.stopsMax'], 4);
  assert.ok(st.sets.trainModels.CR400AF);
  assert.ok(st.sets.ttLines['京沪高速']);
  assert.ok(st.sets.railLines['3002']);
  assert.ok(st.unlocks.st_first > 0);
  assert.ok(st.unlocks.tt_run_long_10 > 0);
  assert.ok(st.unlocks.tt_bureau_3 === undefined || st.unlocks.tt_bureau_3 > 0);
});

test('timetable station lines stay out of the routes collection', () => {
  const info = {
    no: 'D744', base: 'D744', meta: ['CR400AF', '高速动车组', '', '京局京段'], km: 500,
    stations: [
      { name: '广州南', line: '广珠城际', km: 0, arr: null, dep: 0 },
      { name: '珠海', line: '广珠城际', km: 116, arr: 60, dep: null },
    ],
  };
  const eng = makeEngine({ trainInfo: () => info });
  const t = tdcsEntry({ id: 9, trainNo: 744, kmAbs: 50000 });
  eng.onTdcs(t, t, true, true);
  const st = eng.state();
  assert.ok(st.sets.ttLines && st.sets.ttLines['广珠城际']);
  assert.equal(st.sets.routes, undefined);
  assert.equal(st.sets.railLines, undefined);
});

test('garbled LBJ route is rejected by the card snapshot', () => {
  const eng = makeEngine();
  const ent = Object.assign({}, lbjShort({ id: 9 }), {
    hasDetail: true, model: 'HXD3D', modelCode: 242, reg: '24201893',
    route: '成都孰]?', latDeg: 31.2, lonDeg: 121.4, pref: 'K', raw: [],
  });
  eng.onLbj(ent, ent, true, true);
  const st = eng.state();
  assert.equal(st.counters['count.lbj'], 1);
  assert.equal(st.counters['lbj.detail'], undefined);
  assert.equal(st.sets.routes, undefined);
});

test('collection sub-progress shows collected items, missing items and percent', () => {
  const eng = makeEngine();
  eng.onLbj(lbjDetail({ id: 1 }), null, true, true);
  const cat = A.parseCatalog(CAT);
  const def = cat.achievements.find((a) => a.id === 'collect_models_10');
  const info = eng.collectionInfo(def);
  assert.ok(info);
  assert.ok(info.collected.some((x) => x.name === 'HXD3D' && x.count >= 1 && x.firstAt > 0));
  assert.ok(info.missing.length > 100);
  assert.equal(info.missing.includes('HXD3D'), false);
  const pct = eng.collectionPercent(def);
  assert.ok(pct > 0 && pct < 100);
  const models = eng.metric('distinct.models');
  assert.equal(models, 1);
});

test('profile: user name and regenerated UUID', () => {
  const eng = makeEngine();
  const owner0 = eng.profile().owner;
  assert.match(owner0, /^[0-9a-f-]{36}$/i);
  eng.setUserName('  守听者  ');
  assert.equal(eng.state().name, '守听者');
  assert.equal(eng.profile().name, '守听者');
  const owner1 = eng.regenerateOwner();
  assert.notEqual(owner1, owner0);
  assert.equal(eng.state().unlocks.lbj_first, undefined);
  assert.equal(eng.exportJson(2).includes('"name": "守听者"'), true);
});

test('export / share code / import merge and replace round-trip', () => {
  const a = makeEngine();
  const s = lbjShort();
  a.onLbj(s, s, true, true);
  const t = tdcsEntry();
  a.onTdcs(t, t, true, true);
  const code = a.shareCode();
  assert.ok(code.startsWith('LBJK-AC-1:'));
  const exported = JSON.parse(a.exportJson());
  assert.ok(Array.isArray(exported.sets.lbjDays));
  assert.ok(Array.isArray(exported.sets.tdcsClasses));
  assert.equal(exported.kind, 'lbj-achievements');

  const b = makeEngine();
  const r1 = b.importState(code, true);
  assert.equal(r1.ok, true);
  assert.deepEqual(Object.keys(b.state().unlocks).sort(), Object.keys(a.state().unlocks).sort());
  assert.deepEqual(b.state().sets.trainRepdigit, a.state().sets.trainRepdigit);
  assert.equal(b.state().counters['count.lbj'], 1);
  assert.equal(b.state().counters['count.tdcs'], 1);

  /* merge with an Android-style JSON that has array sets and an extra unlock */
  const android = {
    kind: 'lbj-achievements', schema: 1, owner: '11111111-2222-4333-8444-555555555555',
    name: '安卓用户', backfilled: true, hours: 1, days: { '2026-12-19': 3 },
    counters: { 'count.lbj': 5, 'geo.latMin': 10.5 },
    sets: { lbjModels: ['HXD3D', 'SS8'], trainRepdigit: ['22222'] },
    unlocks: { lbj_first: 1000, tdcs_first: 900, special_first: 800 },
    hits: { lbj_speed_120: 4 },
    tallies: { models: { HXD3D: 2, SS8: 1 } },
    tallyFirst: { models: { HXD3D: 100, SS8: 200 } },
    witnesses: { lbj_first: [{ t: 100, s: 'K846 接近预警' }] },
  };
  const r2 = b.importState(JSON.stringify(android), true);
  assert.equal(r2.ok, true);
  assert.equal(b.state().counters['count.lbj'], 5);
  assert.equal(b.state().counters['geo.latMin'], 10.5);
  assert.ok(b.state().sets.lbjModels.SS8);
  assert.ok(b.state().sets.trainRepdigit['22222']);
  assert.equal(b.state().unlocks.lbj_first, 1000);
  assert.equal(b.state().hits.lbj_speed_120, 4);
  assert.equal(b.state().tallies.models.SS8, 1);
  assert.equal(b.state().witnesses.lbj_first.length, 2);
  assert.ok(b.state().witnesses.lbj_first.some((w) => w.s === 'K846 接近预警'));
  /* merge keeps the local owner/name when already set */
  assert.notEqual(b.state().owner, android.owner);

  const r3 = b.importState(code, false);
  assert.equal(r3.ok, true);
  assert.equal(b.state().unlocks.tdcs_first > 0, true);
  assert.equal(b.state().hits.lbj_speed_120, 1); /* a's own hit, not the merged 4 */
  assert.equal(b.state().counters['count.lbj'], 1);

  assert.equal(b.importState('not json at all', true).ok, false);
});

test('backfill folds existing store entries once', () => {
  const eng = makeEngine();
  const n = eng.backfill([lbjShort()], [tdcsEntry()]);
  assert.ok(n > 0);
  assert.equal(eng.state().backfilled, true);
  const before = eng.state().counters['count.all'];
  assert.equal(eng.backfill([lbjShort()], [tdcsEntry()]), 0);
  assert.equal(eng.state().counters['count.all'], before);
});

function sampleTs(s) {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
}

function sampleTdcsFrame(d) {
  const f = new Uint8Array(45);
  f[0] = 0x0C; f[1] = 43; f[10] = 32; f[7] = 0x1F; f[8] = 0x8C; f[9] = 0x30;
  const p = 11;
  f[p] = (d.sig || 0) & 0x0F;
  f[p + 1] = (d.sigType || 0) & 0x07;
  f[p + 2] = (d.crew || 0) & 0x03;
  const cls = String(d.cls || '    ').padEnd(4, ' ').slice(0, 4);
  for (let i = 0; i < 4; i++) f[p + 3 + i] = cls.charCodeAt(i) || 0x20;
  const no = d.trainNo || 0;
  f[p + 7] = no & 0xFF; f[p + 8] = (no >> 8) & 0xFF; f[p + 9] = (no >> 16) & 0xFF;
  f[p + 10] = d.locoCode || 0; f[p + 11] = d.locoExt || 0;
  const ln = d.locoNo || 0;
  f[p + 12] = ln & 0xFF; f[p + 13] = (ln >> 8) & 0xFF;
  const km = d.kmAbs || 0;
  f[p + 14] = km & 0xFF; f[p + 15] = (km >> 8) & 0xFF;
  f[p + 16] = ((km >> 16) & 0x3F) | (d.kmNeg ? 0x80 : 0) | (d.kmInc ? 0x40 : 0);
  const sp = d.speed || 0;
  f[p + 17] = sp & 0xFF; f[p + 18] = (sp >> 8) & 0xFF; f[p + 19] = (sp >> 16) & 0xFF;
  const w = d.weight || 0;
  f[p + 20] = w & 0xFF; f[p + 21] = (w >> 8) & 0xFF;
  const len = d.length10 || 0;
  f[p + 22] = len & 0xFF; f[p + 23] = (len >> 8) & 0xFF;
  f[p + 24] = (d.cars || 0) & 0xFF;
  f[p + 25] = d.station || 0; f[p + 26] = d.stationExt || 0;
  f[p + 27] = d.section || 0; f[p + 28] = d.route || 0;
  const dr = d.driver || 0;
  f[p + 29] = dr & 0xFF; f[p + 30] = (dr >> 8) & 0xFF; f[p + 31] = d.driverExt || 0;
  const crc = RailTdcs.crc16(f, 43);
  f[43] = (crc >> 8) & 0xFF; f[44] = crc & 0xFF;
  return f;
}

test('sample replay: user LBJ/TDCS fixtures follow the merged-card model', () => {
  const fixtures = path.join(__dirname, 'fixtures');
  const LBJ = JSON.parse(fs.readFileSync(path.join(fixtures, 'lbj_samples.json'), 'utf8'));
  const TDCS = JSON.parse(fs.readFileSync(path.join(fixtures, 'tdcs_samples.json'), 'utf8'));
  const lbjStore = new globalThis.RailLbj.LbjStore();
  const tdcsStore = new globalThis.RailTdcs.TdcsStore();
  const eng = makeEngine();
  const events = [];
  LBJ.forEach((s) => events.push({ kind: 'lbj', t: sampleTs(s.time), s }));
  TDCS.forEach((s) => events.push({ kind: 'tdcs', t: sampleTs(s.time), s }));
  events.sort((a, b) => a.t - b.t);
  for (const e of events) {
    if (e.kind === 'lbj') {
      const before = lbjStore.nextId;
      const ent = lbjStore.upsert({
        addr: e.s.addr, func: e.s.func, bcd: e.s.bcd, len: e.s.bcd.length,
        err: 0, cor: 0, time: e.t, rssi: e.s.rssi, tMs: 0, wave: null,
      });
      if (ent) eng.onLbj(ent, lbjStore.lastPage, ent.id === before, lbjStore.lastPageAdded !== false);
    } else {
      const m = globalThis.RailTdcs.parse(sampleTdcsFrame(e.s));
      m.time = e.t; m.rssi = e.s.rssi; m.tMs = 0; m.wave = null;
      const before = tdcsStore.nextId;
      const ent = tdcsStore.upsert(m);
      eng.onTdcs(ent, m, ent.id === before, true);
    }
  }
  const st = eng.state();
  const cat = A.parseCatalog(CAT);
  const unlocked = cat.achievements.filter((a) => st.unlocks[a.id] !== undefined).length;
  assert.equal(unlocked, 61);
  assert.equal(st.counters['count.lbj'], 27);
  assert.equal(st.counters['count.tdcs'], 56);
  assert.equal(st.counters['lbj.short'], 23);
  assert.equal(st.counters['lbj.detail'], 14);
  assert.equal(st.counters['lbj.full'], 10);
  assert.equal(st.counters['tdcs.full'], 40);
  assert.equal(st.counters['lbj.maxSpeed'], 157);
  assert.equal(st.counters['tdcs.maxWeight'], 7000);
  assert.equal(st.counters['tdcs.maxCars'], 90);
  assert.equal(st.counters['tdcs.maxKm'], 1945.18);
  assert.equal(st.counters['tdcs.kmNeg'], 6);
  assert.equal(eng.hitCount('lbj_speed_120'), 11);
  assert.equal(eng.hitCount('lbj_speed_140'), 11);
  assert.equal(eng.hitCount('tdcs_speed_140'), 32);
  assert.equal(eng.hitCount('tdcs_full_1'), 40);
  assert.equal(eng.hitCount('tdcs_km_neg'), 6);
  assert.equal(Object.keys(st.sets.models).length, 10);
  assert.equal(Object.keys(st.sets.tdcsDrivers).length, 56);
  assert.ok(st.sets.tdcsStations['214/2']);
  assert.equal(st.unlocks.cross_day_1 > 0, true);
  assert.equal(st.unlocks.lbj_rssi_strong, undefined);
  /* a replay that seeds the same cards again must not change anything */
  const before = JSON.stringify(st.counters);
  eng.backfill(lbjStore.entries, tdcsStore.entries);
  assert.equal(JSON.stringify(eng.state().counters), before);
});
