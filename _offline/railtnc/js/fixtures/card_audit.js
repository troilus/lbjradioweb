'use strict';
/* Card-model audit for the achievement rules (reference for the planned
 * engine sync: one merged card counts once; LBJ only valid short / complete
 * detail halves; TDCS every CRC frame; repeat hits = cards matching).
 *
 *   node _offline/railtnc/js/fixtures/card_audit.js
 *
 * Reads the user's LBJ / TDCS sample logs (fixtures/lbj_samples.json,
 * fixtures/tdcs_samples.json) and prints which achievements unlock. */
const fs = require('fs');
const path = require('path');
const JS = path.join(__dirname, '..');
const REPO = path.join(JS, '..', '..', '..');
globalThis.RailProtocol = { blockedTrain: () => false };
globalThis.RailLbjModels = require(path.join(JS, 'lbj_models.js'));
globalThis.RailLbj = require(path.join(JS, 'lbj.js'));
globalThis.RailTdcs = require(path.join(JS, 'tdcs.js'));
globalThis.RailTrainType = require(path.join(JS, 'train_type.js'));
const LBJ = JSON.parse(fs.readFileSync(path.join(__dirname, 'lbj_samples.json'), 'utf8'));
const TDCS = JSON.parse(fs.readFileSync(path.join(__dirname, 'tdcs_samples.json'), 'utf8'));
const CAT = JSON.parse(fs.readFileSync(path.join(REPO, 'archive', 'achievements.json'), 'utf8'));
const RAIL = JSON.parse(fs.readFileSync(path.join(REPO, 'archive', 'rail_lines.json'), 'utf8'));

function tsLocal(s) {
  const m = /^(\d{4})\/(\d{1,2})\/(\d{1,2}) (\d{1,2}):(\d{2}):(\d{2})$/.exec(s);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : 0;
}
function dayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function tdcsFrame(d) {
  const f = new Uint8Array(45);
  f[0] = 0x0C; f[1] = 43; f[10] = 32; f[7] = 0x1F; f[8] = 0x8C; f[9] = 0x30;
  const p = 11;
  f[p] = (d.sig || 0) & 0x0F; f[p + 1] = (d.sigType || 0) & 0x07; f[p + 2] = (d.crew || 0) & 0x03;
  const cls = String(d.cls || '    ').padEnd(4, ' ').slice(0, 4);
  for (let i = 0; i < 4; i++) f[p + 3 + i] = cls.charCodeAt(i) || 0x20;
  const no = d.trainNo || 0;
  f[p + 7] = no & 0xFF; f[p + 8] = (no >> 8) & 0xFF; f[p + 9] = (no >> 16) & 0xFF;
  f[p + 10] = d.locoCode || 0; f[p + 11] = d.locoExt || 0;
  const ln = d.locoNo || 0; f[p + 12] = ln & 0xFF; f[p + 13] = (ln >> 8) & 0xFF;
  const km = d.kmAbs || 0;
  f[p + 14] = km & 0xFF; f[p + 15] = (km >> 8) & 0xFF;
  f[p + 16] = ((km >> 16) & 0x3F) | (d.kmNeg ? 0x80 : 0) | (d.kmInc ? 0x40 : 0);
  const sp = d.speed || 0; f[p + 17] = sp & 0xFF; f[p + 18] = (sp >> 8) & 0xFF; f[p + 19] = (sp >> 16) & 0xFF;
  const w = d.weight || 0; f[p + 20] = w & 0xFF; f[p + 21] = (w >> 8) & 0xFF;
  const len = d.length10 || 0; f[p + 22] = len & 0xFF; f[p + 23] = (len >> 8) & 0xFF;
  f[p + 24] = (d.cars || 0) & 0xFF; f[p + 25] = d.station || 0; f[p + 26] = d.stationExt || 0;
  f[p + 27] = d.section || 0; f[p + 28] = d.route || 0;
  const dr = d.driver || 0; f[p + 29] = dr & 0xFF; f[p + 30] = (dr >> 8) & 0xFF; f[p + 31] = d.driverExt || 0;
  const crc = RailTdcs.crc16(f, 43); f[43] = (crc >> 8) & 0xFF; f[44] = crc & 0xFF;
  return f;
}

function cellsDigitsOrSpace(s) {
  let digits = 0;
  for (const c of s) {
    if (c >= '0' && c <= '9') digits++;
    else if (c !== ' ') return false;
  }
  return digits > 0;
}
function pageShortValid(p) {
  const b = p && p.bcd;
  if (typeof b !== 'string' || b.length < 15) return false;
  if (!(p.addr === 1233999 || p.addr === 1234000 || b.length >= 65)) return false;
  const sh = b.slice(0, 15);
  if (sh.indexOf('?') >= 0) return false;
  return cellsDigitsOrSpace(sh.slice(0, 6)) && cellsDigitsOrSpace(sh.slice(6, 9)) && cellsDigitsOrSpace(sh.slice(10, 15));
}
function pageDetailValid(p) {
  const b = p && p.bcd;
  if (typeof b !== 'string') return false;
  if (!(p.addr === 1234001 || p.addr === 1234002 || b.length >= 65)) return false;
  const d = b.length >= 65 ? b.slice(b.length - 50) : b;
  if (d.length < 47) return false;
  if (d.indexOf('?') >= 0) return false;
  const reg = d.slice(4, 12);
  if (!/^\d{8}$/.test(reg)) return false;
  const mc = parseInt(reg.slice(0, 3), 10);
  if (!globalThis.RailLbjModels[mc]) return false;
  if (!RailLbj.decodeRoute(d)) return false;
  const lon = RailLbj.dmsToDeg(d.slice(30, 39), 3, 'E');
  const lat = RailLbj.dmsToDeg(d.slice(39, 47), 2, 'N');
  return typeof lon === 'number' && isFinite(lon) && typeof lat === 'number' && isFinite(lat);
}

/* Merge the sample pages exactly like the page's stores do. */
const lbjStore = new RailLbj.LbjStore();
const tdcsStore = new RailTdcs.TdcsStore();
const events = [];
LBJ.forEach((s) => events.push({ kind: 'lbj', t: tsLocal(s.time), s }));
TDCS.forEach((s) => events.push({ kind: 'tdcs', t: tsLocal(s.time), s }));
events.sort((a, b) => a.t - b.t);
const tdcsFirstTime = new Map();
for (const e of events) {
  if (e.kind === 'lbj') {
    lbjStore.upsert({ addr: e.s.addr, func: e.s.func, bcd: e.s.bcd, len: e.s.bcd.length, err: 0, cor: 0, time: e.t, rssi: e.s.rssi, tMs: 0, wave: null });
  } else {
    const m = RailTdcs.parse(tdcsFrame(e.s));
    m.time = e.t; m.rssi = e.s.rssi; m.tMs = 0; m.wave = null;
    const ent = tdcsStore.upsert(m);
    if (!tdcsFirstTime.has(ent.trainNo)) tdcsFirstTime.set(ent.trainNo, e.t);
  }
}

/* Aggregate merged cards (card model). */
const st = { counters: {}, sets: {}, hours: 0, days: {}, hits: {} };
const railIndex = {};
(function buildRail() {
  const norm = (s) => { let t = String(s || '').trim().replace(/[ 　]/g, ''); while (t.endsWith('线')) t = t.slice(0, -1); return t.replace(/高铁/g, '高速'); };
  RAIL.lines.forEach((l) => {
    const line = { no: l[0], name: l[1], group: l[2] };
    const base = norm(line.name);
    const put = (k) => { if (k) (railIndex[k] = railIndex[k] || []).push(line); };
    put(base);
    if (base.endsWith('高速')) { put(base.slice(0, -2) + '高铁'); put(base.slice(0, -2) + '高'); }
  });
})();
const namedLocos = CAT.namedLocos || [];
const add = (k, d) => { st.counters[k] = (st.counters[k] || 0) + (d == null ? 1 : d); };
const maxC = (k, v) => { if (st.counters[k] === undefined || v > st.counters[k]) st.counters[k] = v; };
const minC = (k, v) => { if (st.counters[k] === undefined || v < st.counters[k]) st.counters[k] = v; };
const sAdd = (k, v) => { if (v === '' || v == null) return false; const s = st.sets[k] || (st.sets[k] = {}); if (s[v]) return false; s[v] = 1; return true; };
const repd = (s) => s.length >= 3 && [...s].every((c) => c === s[0]);
const seq = (s) => { if (s.length < 4) return false; let u = 1, d = 1; for (let i = 1; i < s.length; i++) { const k = s.charCodeAt(i) - s.charCodeAt(i - 1); if (k !== 1) u = 0; if (k !== -1) d = 0; } return !!(u || d); };
const pal = (s) => s.length >= 4 && !repd(s) && s === [...s].reverse().join('');
const abab = (s) => s.length === 4 && s[0] === s[2] && s[1] === s[3] && s[0] !== s[1];
const aabb = (s) => s.length === 4 && s[0] === s[1] && s[2] === s[3] && s[0] !== s[2];
function addRoute(name) {
  name = String(name || '').trim();
  if (!name) return;
  sAdd('routes', name);
  let n = name.replace(/[ 　]/g, '');
  while (n.endsWith('线')) n = n.slice(0, -1);
  n = n.replace(/高铁/g, '高速');
  for (const line of railIndex[n] || []) {
    sAdd('railLines', line.no);
    sAdd('railGroups', line.group);
    if (line.group === 'trunk') sAdd('railTrunk', line.no);
    else if (line.group === 'hsr') sAdd('railHsr', line.no);
    else sAdd('railLocal', line.no);
  }
}
function addTrainType(tt) {
  if (!tt) return;
  sAdd('trainTypes', tt);
  if (tt.indexOf('班列') >= 0) { sAdd('trainTypesB', tt); sAdd('trainTypesFreight', tt); }
  else if (/货物|重载|煤炭|石油|冷藏|超限|直达|自备车|抢险|回送/.test(tt)) sAdd('trainTypesFreight', tt);
  else if (/旅客|普快|普客|普慢|通勤|旅游|市郊/.test(tt)) sAdd('trainTypesPassenger', tt);
  else if (/检测|确认|试运转|快运/.test(tt)) sAdd('trainTypesSpecial', tt);
}
function namedMatch(model, locoNo) {
  const m = String(model || '').trim().toUpperCase();
  for (const nl of namedLocos) {
    if (nl.number !== locoNo) continue;
    if (m === nl.model.toUpperCase() || (nl.aliases || []).some((a) => a.toUpperCase() === m)) return nl;
  }
  return null;
}
function hitIf(def, facts) {
  const rep = def.rule.repeat;
  if (!rep) return;
  let ok;
  if (rep.set) {
    const s = facts.sets[rep.set] || [];
    ok = (!rep.any.length || rep.any.some((x) => s.indexOf(x) >= 0)) && (!rep.all.length || rep.all.every((x) => s.indexOf(x) >= 0));
  } else if (rep.metric) {
    if (!(rep.metric in facts.nums)) return;
    const cur = facts.nums[rep.metric];
    const tg = rep.target;
    ok = rep.op === '>=' ? cur >= tg : rep.op === '>' ? cur > tg : rep.op === '<=' ? cur <= tg : rep.op === '<' ? cur < tg : cur === tg;
  } else ok = true;
  if (ok) st.hits[def.id] = (st.hits[def.id] || 0) + 1;
}
function markTime(ms) {
  const d = new Date(ms);
  const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const hour = d.getHours();
  st.days[day] = (st.days[day] || 0) + 1;
  st.hours = (st.hours | (1 << hour)) >>> 0;
  if (hour <= 4) add('time.night', 1);
  if (hour === 5 || hour === 6) add('time.dawn', 1);
  if (hour === 18 || hour === 19) add('time.dusk', 1);
  if (d.getDay() === 0 || d.getDay() === 6) add('time.weekend', 1);
}

let lbjCards = 0, lbjValid = 0, lbjFull = 0, tdcsCards = 0, tdcsFull = 0;
for (const ent of lbjStore.entries.slice().sort((a, b) => a.time - b.time)) {
  lbjCards++;
  const pages = (ent.raw || []).slice().reverse();
  let short = null, detail = null, firstValid = 0;
  for (const p of pages) {
    if (pageShortValid(p)) {
      const sb = p.bcd.slice(0, 15);
      const digits = sb.slice(0, 6).replace(/ /g, '');
      const kr = sb.slice(10, 15).replace(/ /g, '').padStart(5, '0');
      short = {
        trainKey: digits, trainNumber: parseInt(digits, 10) || 0,
        speed: String(parseInt(sb.slice(6, 9).replace(/ /g, ''), 10) || 0),
        km: (kr.slice(0, 4) + '.' + kr.slice(4)).replace(/^0+(?=\d)/, ''),
        dir: p.func === 1 ? '下行' : p.func === 3 ? '上行' : '--', addr: p.addr, rssi: p.rssi, time: p.time,
      };
      if (!firstValid || p.time < firstValid) firstValid = p.time;
    }
    if (pageDetailValid(p)) {
      detail = { pref: p.pref || '', model: p.model, reg: p.reg, route: p.route, lat: p.latDeg, lon: p.lonDeg, addr: p.addr, rssi: p.rssi, time: p.time };
      if (!firstValid || p.time < firstValid) firstValid = p.time;
    }
  }
  if (!short && !detail) continue;
  lbjValid++;
  const cardTime = firstValid || ent.time;
  markTime(cardTime);
  add('count.all'); add('count.lbj');
  sAdd('lbjDays', dayKey(cardTime));
  const facts = { nums: { 'page.lbj': 1 }, sets: {} };
  const dt = new Date(cardTime);
  if (dt.getHours() <= 4) facts.nums['page.night'] = 1;
  if (dt.getHours() === 5 || dt.getHours() === 6) facts.nums['page.dawn'] = 1;
  if (dt.getHours() === 18 || dt.getHours() === 19) facts.nums['page.dusk'] = 1;
  if (dt.getDay() === 0 || dt.getDay() === 6) facts.nums['page.weekend'] = 1;
  const dayK = dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  if (short) {
    add('lbj.short');
    facts.nums['page.lbj.short'] = 1;
    const sp = parseInt(short.speed, 10);
    if (isFinite(sp)) { maxC('lbj.maxSpeed', sp); facts.nums['page.lbj.speed'] = sp; if (sp === 0) facts.nums['page.lbj.zeroSpeed'] = 1; }
    const kmv = parseFloat(short.km);
    if (isFinite(kmv)) { maxC('lbj.maxKm', kmv); facts.nums['page.lbj.km'] = kmv; }
    facts.nums['page.lbj.rssi'] = short.rssi;
    if (short.rssi <= -120) add('lbj.weakSignal');
    maxC('lbj.maxRssi', short.rssi); minC('lbj.minRssi', short.rssi);
    if (short.dir === '上行') { add('lbj.up'); facts.nums['page.lbj.up'] = 1; sAdd('lbjDirDays', dayK + '|up'); }
    else if (short.dir === '下行') { add('lbj.down'); facts.nums['page.lbj.down'] = 1; sAdd('lbjDirDays', dayK + '|down'); }
    if (short.addr) sAdd('lbjAddrs', String(short.addr));
    if (short.trainNumber > 0) {
      const s = String(short.trainNumber);
      sAdd('lbjTrains', short.trainKey); sAdd('lbjTrainNums', s); sAdd('allTrains', (short.pref || '') + short.trainKey);
      if (repd(s)) { sAdd('trainRepdigit', s); facts.nums['page.trainRepdigit'] = 1; }
      if (seq(s)) { sAdd('trainSeq', s); facts.nums['page.trainSeq'] = 1; }
      if (pal(s)) { sAdd('trainPalindrome', s); facts.nums['page.trainPalindrome'] = 1; }
      if (s.length >= 3 && short.trainNumber % 100 === 0) { sAdd('trainRound', s); facts.nums['page.trainRound'] = 1; }
      if (s.length >= 4 && short.trainNumber % 1000 === 0) { sAdd('trainRound1000', s); facts.nums['page.trainRound1000'] = 1; }
    }
    const kd = short.km.replace(/[^0-9]/g, '');
    if (kd.length >= 3) {
      if (repd(kd)) { sAdd('kmRepdigit', kd); facts.nums['page.kmRepdigit'] = 1; }
      if (seq(kd)) { sAdd('kmSeq', kd); facts.nums['page.kmSeq'] = 1; }
      if (pal(kd)) { sAdd('kmPalindrome', kd); facts.nums['page.kmPalindrome'] = 1; }
      if (isFinite(kmv) && Math.abs(kmv - Math.round(kmv)) < 1e-6) {
        sAdd('kmWhole', kd); facts.nums['page.kmWhole'] = 1;
        if (kmv >= 100 && kmv % 100 === 0) { sAdd('kmRound100', kd); facts.nums['page.kmRound100'] = 1; }
        if (kmv >= 1000 && kmv % 1000 === 0) { sAdd('kmRound1000', kd); facts.nums['page.kmRound1000'] = 1; }
      }
    }
  }
  if (detail) {
    add('lbj.detail');
    facts.nums['page.lbj.detail'] = 1;
    facts.nums['page.lbj.rssi'] = detail.rssi;
    if (detail.rssi <= -120) add('lbj.weakSignal');
    maxC('lbj.maxRssi', detail.rssi); minC('lbj.minRssi', detail.rssi);
    if (detail.addr) sAdd('lbjAddrs', String(detail.addr));
    if (detail.model && detail.model !== '--') {
      sAdd('lbjModels', detail.model); sAdd('models', detail.model);
      if (/^SS/.test(detail.model)) sAdd('lbjSeriesSS', detail.model);
      else if (/^DF/.test(detail.model)) sAdd('lbjSeriesDF', detail.model);
      else if (/^HX/.test(detail.model)) sAdd('lbjSeriesHX', detail.model);
      else if (/^(FX|CR|CJ)/.test(detail.model)) sAdd('lbjSeriesFX', detail.model);
    }
    if (detail.pref) sAdd('lbjPrefixes', detail.pref);
    if (detail.reg) sAdd('lbjRegs', detail.reg);
    if (detail.route) { sAdd('lbjRoutes', detail.route); addRoute(detail.route); }
    if (detail.lat != null && detail.lon != null) {
      maxC('geo.latMax', detail.lat); minC('geo.latMin', detail.lat);
      maxC('geo.lonMax', detail.lon); minC('geo.lonMin', detail.lon);
      sAdd('lbjCells', Math.floor(detail.lat) + '_' + Math.floor(detail.lon));
    }
    if (detail.reg && /^\d{8}$/.test(detail.reg)) {
      const locoNo = parseInt(detail.reg.slice(3), 10) || 0;
      if (locoNo > 0) {
        const s = String(locoNo);
        sAdd('lbjLocoNos', s); sAdd('locoKeys', String(detail.model).toUpperCase() + '-' + locoNo);
        const nl = namedMatch(detail.model, locoNo);
        if (nl) sAdd('namedLocos', nl.key);
        if (repd(s)) { sAdd('locoRepdigit', s); facts.nums['page.locoRepdigit'] = 1; }
        if (seq(s)) { sAdd('locoSeq', s); facts.nums['page.locoSeq'] = 1; }
        if (pal(s)) { sAdd('locoPalindrome', s); facts.nums['page.locoPalindrome'] = 1; }
        if (abab(s)) { sAdd('locoAbab', s); facts.nums['page.locoAbab'] = 1; }
        if (aabb(s)) { sAdd('locoAabb', s); facts.nums['page.locoAabb'] = 1; }
        if (s.length >= 3 && locoNo % 100 === 0) { sAdd('locoRound', s); facts.nums['page.locoRound'] = 1; }
        if (s.length >= 4 && locoNo % 1000 === 0) { sAdd('locoRound1000', s); facts.nums['page.locoRound1000'] = 1; }
      }
    }
  }
  if (short && detail) { lbjFull++; add('lbj.full'); }
  maxC('lbj.maxHits', ent.hits || 1);
  if (detail && detail.pref && short && short.trainNumber > 0) addTrainType(RailTrainType.trainType(detail.pref, short.trainNumber));
  for (const def of CAT.achievements) hitIf(def, facts);
}

const SIG = ['始发车', '编组站', '出站', '进站', '通过', '预告', '容许'];
const CREW = ['本务 货', '本务 客', '补机 货', '补机 客'];
for (const e of tdcsStore.entries.slice().sort((a, b) => a.time - b.time)) {
  tdcsCards++;
  const cardTime = tdcsFirstTime.get(e.trainNo) || e.time;
  markTime(cardTime);
  add('count.all'); add('count.tdcs');
  sAdd('tdcsDays', dayKey(cardTime));
  const facts = { nums: { 'page.tdcs': 1 }, sets: {} };
  const dt = new Date(cardTime);
  if (dt.getHours() <= 4) facts.nums['page.night'] = 1;
  if (dt.getHours() === 5 || dt.getHours() === 6) facts.nums['page.dawn'] = 1;
  if (dt.getHours() === 18 || dt.getHours() === 19) facts.nums['page.dusk'] = 1;
  if (dt.getDay() === 0 || dt.getDay() === 6) facts.nums['page.weekend'] = 1;
  const sp = e.speed || 0;
  maxC('tdcs.maxSpeed', sp); facts.nums['page.tdcs.speed'] = sp; if (sp === 0) facts.nums['page.tdcs.zeroSpeed'] = 1;
  maxC('tdcs.maxWeight', e.weight || 0); facts.nums['page.tdcs.weight'] = e.weight || 0;
  maxC('tdcs.maxCars', e.cars || 0); facts.nums['page.tdcs.cars'] = e.cars || 0;
  maxC('tdcs.maxLength', (e.length10 || 0) / 10); facts.nums['page.tdcs.length'] = (e.length10 || 0) / 10;
  if (e.kmValid) {
    if (e.kmNeg) add('tdcs.kmNeg');
    if (e.kmInc) add('tdcs.kmUp'); else add('tdcs.kmDown');
    facts.nums['page.tdcs.kmNeg'] = e.kmNeg ? 1 : 0;
    facts.nums['page.tdcs.kmUp'] = e.kmInc ? 1 : 0;
    facts.nums['page.tdcs.kmDown'] = e.kmInc ? 0 : 1;
    if (!e.kmNeg) { maxC('tdcs.maxKm', (e.kmAbs || 0) / 1000); facts.nums['page.tdcs.km'] = (e.kmAbs || 0) / 1000; }
  }
  maxC('tdcs.maxRssi', e.rssi); minC('tdcs.minRssi', e.rssi);
  facts.nums['page.tdcs.rssi'] = e.rssi;
  maxC('tdcs.maxHits', e.hits || 1);
  const cls = String.fromCharCode(...e.cls).trim();
  if (cls) sAdd('tdcsClasses', cls);
  const lm = globalThis.RailLbjModels[e.locoType];
  if (lm) { sAdd('tdcsLocoTypes', lm + ' (' + e.locoType + ')'); sAdd('models', lm); sAdd('locoKeys', lm.toUpperCase() + '-' + e.locoNo); }
  if (e.locoNo > 0) sAdd('tdcsLocoNos', String(e.locoNo));
  if (e.station > 0) sAdd('tdcsStations', e.station + '/' + (e.stationExt || 0));
  if (e.section > 0) sAdd('tdcsSections', String(e.section));
  if (e.route > 0) sAdd('tdcsRoutes', String(e.route));
  if (e.driver > 0) sAdd('tdcsDrivers', e.driver + '/' + (e.driverExt || 0));
  const sig = e.sig < 7 ? SIG[e.sig] : '';
  if (sig) sAdd('tdcsSigs', sig);
  const stype = (e.sigType >= 2 && e.sigType < 7) ? SIG[e.sigType] : '';
  if (stype) sAdd('tdcsSigTypes', stype);
  sAdd('tdcsCrews', CREW[e.crew & 3]);
  if (e.trainNo > 0) {
    const s = String(e.trainNo);
    sAdd('tdcsTrainNums', s); sAdd('allTrains', (cls || '') + s);
    if (repd(s)) { sAdd('trainRepdigit', s); facts.nums['page.trainRepdigit'] = 1; }
    if (seq(s)) { sAdd('trainSeq', s); facts.nums['page.trainSeq'] = 1; }
    if (pal(s)) { sAdd('trainPalindrome', s); facts.nums['page.trainPalindrome'] = 1; }
    if (s.length >= 3 && e.trainNo % 100 === 0) { sAdd('trainRound', s); facts.nums['page.trainRound'] = 1; }
    if (s.length >= 4 && e.trainNo % 1000 === 0) { sAdd('trainRound1000', s); facts.nums['page.trainRound1000'] = 1; }
  }
  if (e.locoNo > 0) {
    const s = String(e.locoNo);
    if (repd(s)) { sAdd('locoRepdigit', s); facts.nums['page.locoRepdigit'] = 1; }
    if (seq(s)) { sAdd('locoSeq', s); facts.nums['page.locoSeq'] = 1; }
    if (pal(s)) { sAdd('locoPalindrome', s); facts.nums['page.locoPalindrome'] = 1; }
    if (abab(s)) { sAdd('locoAbab', s); facts.nums['page.locoAbab'] = 1; }
    if (aabb(s)) { sAdd('locoAabb', s); facts.nums['page.locoAabb'] = 1; }
    if (s.length >= 3 && e.locoNo % 100 === 0) { sAdd('locoRound', s); facts.nums['page.locoRound'] = 1; }
    if (s.length >= 4 && e.locoNo % 1000 === 0) { sAdd('locoRound1000', s); facts.nums['page.locoRound1000'] = 1; }
  }
  if (e.kmValid && !e.kmNeg) {
    const kd = Math.floor(e.kmAbs / 1000) + String(e.kmAbs % 1000).padStart(3, '0');
    const kv = e.kmAbs / 1000;
    if (kd.length >= 3) {
      if (repd(kd)) { sAdd('kmRepdigit', kd); facts.nums['page.kmRepdigit'] = 1; }
      if (seq(kd)) { sAdd('kmSeq', kd); facts.nums['page.kmSeq'] = 1; }
      if (pal(kd)) { sAdd('kmPalindrome', kd); facts.nums['page.kmPalindrome'] = 1; }
      if (Math.abs(kv - Math.round(kv)) < 1e-6) {
        sAdd('kmWhole', kd); facts.nums['page.kmWhole'] = 1;
        if (kv >= 100 && kv % 100 === 0) { sAdd('kmRound100', kd); facts.nums['page.kmRound100'] = 1; }
        if (kv >= 1000 && kv % 1000 === 0) { sAdd('kmRound1000', kd); facts.nums['page.kmRound1000'] = 1; }
      }
    }
  }
  const full = !!(cls && stype && e.kmValid && e.cars > 0 && e.locoNo > 0 && e.station > 0 && sig);
  if (full) { tdcsFull++; add('tdcs.full'); facts.nums['page.tdcs.full'] = 1; }
  addTrainType(RailTrainType.trainType(cls || String(e.trainNo), e.trainNo));
  for (const def of CAT.achievements) hitIf(def, facts);
}

function sSize(k) { return st.sets[k] ? Object.keys(st.sets[k]).length : 0; }
function intersect(a, b) { const A = st.sets[a] || {}, B = st.sets[b] || {}; return Object.keys(A).filter((x) => B[x]).length; }
function metric(name) {
  if (name.indexOf('distinct.') === 0) return sSize(name.slice(9));
  const c = st.counters;
  switch (name) {
    case 'time.days': return Object.keys(st.days).length;
    case 'time.streak': return Object.keys(st.days).length ? 1 : 0;
    case 'time.hoursCovered': { let n = 0, v = st.hours >>> 0; while (v) { n += v & 1; v >>>= 1; } return n; }
    case 'time.maxPerDay': { let m = 0; for (const k of Object.keys(st.days)) m = Math.max(m, st.days[k]); return m; }
    case 'time.crossTrains': return intersect('lbjTrainNums', 'tdcsTrainNums');
    case 'time.crossLocos': return intersect('lbjLocoNos', 'tdcsLocoNos');
    case 'time.bothKindsDays': return intersect('lbjDays', 'tdcsDays');
    case 'time.lbjBothDirDays': {
      const s = st.sets.lbjDirDays || {};
      const both = new Set();
      for (const e of Object.keys(s)) {
        const i = e.lastIndexOf('|');
        if (i <= 0) continue;
        const d = e.slice(0, i), dir = e.slice(i + 1);
        if (dir === 'up' && s[d + '|down']) both.add(d);
        if (dir === 'down' && s[d + '|up']) both.add(d);
      }
      return both.size;
    }
    case 'geo.latMax': return c['geo.latMax'] !== undefined ? c['geo.latMax'] : -90;
    case 'geo.latMin': return c['geo.latMin'] !== undefined ? c['geo.latMin'] : 90;
    case 'geo.lonMax': return c['geo.lonMax'] !== undefined ? c['geo.lonMax'] : -180;
    case 'geo.lonMin': return c['geo.lonMin'] !== undefined ? c['geo.lonMin'] : 180;
    case 'geo.latSpan': return (c['geo.latMax'] !== undefined && c['geo.latMin'] !== undefined) ? c['geo.latMax'] - c['geo.latMin'] : 0;
    case 'lbj.maxRssi': return c['lbj.maxRssi'] !== undefined ? c['lbj.maxRssi'] : -200;
    case 'tdcs.maxRssi': return c['tdcs.maxRssi'] !== undefined ? c['tdcs.maxRssi'] : -200;
    case 'time.runMin': return c['time.runMin'] !== undefined ? c['time.runMin'] : 1e9;
    default: return c[name] !== undefined ? c[name] : 0;
  }
}
function cmp(cur, op, tg) { return op === '>=' ? cur >= tg : op === '>' ? cur > tg : op === '<=' ? cur <= tg : op === '<' ? cur < tg : Math.abs(cur - tg) < 1e-6; }
function condOk(c) {
  if (c.set) {
    const s = st.sets[c.set] || {};
    if (c.any && c.any.length && !c.any.some((x) => s[x])) return false;
    if (c.all && c.all.length && !c.all.every((x) => s[x])) return false;
    return true;
  }
  return cmp(metric(c.metric), c.op, c.target);
}
const unlocked = [];
for (const a of CAT.achievements) {
  const r = a.rule;
  let ok = !r.metric || cmp(metric(r.metric), r.op, r.target);
  if (ok) for (const c of r.conds || []) if (!condOk(c)) { ok = false; break; }
  if (ok) unlocked.push(a);
}
console.log('LBJ cards ' + lbjCards + ' (valid ' + lbjValid + ', full ' + lbjFull + '), TDCS cards ' + tdcsCards + ' (full ' + tdcsFull + ')');
console.log('unlocked ' + unlocked.length + ' / ' + CAT.achievements.length + ' (catalog rev ' + CAT.revision + ')');
for (const a of unlocked) console.log('  + ' + a.id + ' ' + a.name + (st.hits[a.id] ? '  hits=' + st.hits[a.id] : ''));
