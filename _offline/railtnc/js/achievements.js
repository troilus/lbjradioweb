/* 网页版 TNC 成就引擎 — port of the Android app's AchievementEngine.kt.
 *
 * Same data as the Android app:
 *   - catalog: https://lbj.xanyi.eu.org/archive/achievements.json (rev 6, 318 items)
 *   - state:   { model: 5, owner, name, counters, sets, hours, days, unlocks,
 *                hits, tallies, tallyFirst, witnesses, ... } (same JSON shape as
 *                achievements_state.json, so export/import works both ways)
 *   - share code: "LBJK-AC-1:" + base64(utf8(json))
 *
 * Card model (model 2): one merged card counts once.  LBJ cards only use a
 * valid short half (train/speed/km cells are digits or spaces, no '?') and a
 * complete detail half (8-digit registration, known model, route, lat/lon);
 * TDCS cards use every CRC-good frame and only test frames stay out of the
 * normal stats.  Repeat hits are the number of cards matching the condition.
 *
 * The engine is storage-agnostic: the page passes localStorage, the tests
 * pass nothing and inspect state()/exportJson() directly.
 */
(function (global) {
  'use strict';

  const SHARE_PREFIX = 'LBJK-AC-1:';
  const MAX_WITNESSES = 12;
  const MIN_COUNTERS = { 'geo.latMin': 1, 'geo.lonMin': 1, 'lbj.minRssi': 1, 'tdcs.minRssi': 1 };
  const HEX_FALLBACK = /^[0-9A-F]{2}$/;
  const SIG_NAMES = ['始发车', '编组站', '出站', '进站', '通过', '预告', '容许'];
  const CREW_NAMES = ['本务 货', '本务 客', '补机 货', '补机 客'];
  /* Same 50 names as RailTrainType.kt ALL_TYPES / train_type.js RULES. */
  const ALL_TYPES = [
    '高速旅客列车', '动集旅客列车', '城际旅客列车', '市郊/域旅客列车',
    '快速旅客列车', '普速旅游', '临时旅客列车',
    '动车组快运列车', '动车组检测列车', '动车组确认列车',
    '特快城际班列', '快速多式联运班列', '快速城际班列', '快速中欧班列', '快速中亚班列',
    '普快多式联运班列', '普快城际班列', '普快中欧班列', '普快中亚班列',
    '动力集中动车组试运转列车', '动车组试运转列车',
    '普通旅客快车', '普通旅客慢车',
    '跨局普快', '管内普快', '普客', '通勤', '路用', '普慢',
    '技术直达列车', '直通货物列车', '区段货物列车', '摘挂列车', '小运转列车',
    '客车单机', '货车单机',
    '其他试运转列车', '其他路用列车', '路内通勤列车',
    '救援列车', '自备车列车', '超限货物列车', '重载货物列车', '冷藏列车',
    '煤炭直达列车', '石油直达列车', '始发直达列车', '空车直达列车',
    '抢险救灾列车', '回送非图定客车底列车',
  ];

  /* ------------------------------ helpers -------------------------------- */

  function uuid() {
    try {
      if (global.crypto && typeof global.crypto.randomUUID === 'function') {
        return global.crypto.randomUUID();
      }
    } catch (e) { /* fall through */ }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : ((r & 0x3) | 0x8);
      return v.toString(16);
    });
  }

  function b64EncodeUtf8(str) {
    if (typeof Buffer !== 'undefined') return Buffer.from(str, 'utf8').toString('base64');
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function b64DecodeUtf8(b64) {
    if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64').toString('utf8');
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(bytes);
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function dayKey(ms) {
    const d = new Date(ms || Date.now());
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function dispTrain(prefix, digits) {
    const p = String(prefix == null ? '' : prefix).replace(/[^A-Za-z]/g, '');
    let d = String(digits == null ? '' : digits).replace(/^0+/, '');
    if (!d) d = '0';
    return p ? p + d : d;
  }

  function normLine(s) {
    let t = String(s == null ? '' : s).trim().replace(/[ 　]/g, '');
    while (t.endsWith('线')) t = t.slice(0, -1);
    t = t.replace(/高铁/g, '高速');
    return t;
  }

  /** Reject garbled route names ("成都孰]?"): at least one CJK character and
   *  only CJK / letters / digits / common punctuation. */
  function routeOk(s) {
    const t = String(s == null ? '' : s).trim();
    if (!t || t.length > 12) return false;
    let cjk = false;
    for (const ch of t) {
      const c = ch.codePointAt(0);
      if (c >= 0x4E00 && c <= 0x9FFF) cjk = true;
      else if (/[A-Za-z0-9（）()·_-]/.test(ch)) { /* ok */ }
      else return false;
    }
    return cjk;
  }

  function isRepdigit(s) {
    if (s.length < 3) return false;
    for (let i = 1; i < s.length; i++) if (s[i] !== s[0]) return false;
    return true;
  }

  function isSequential(s) {
    if (s.length < 4) return false;
    let up = true;
    let down = true;
    for (let i = 1; i < s.length; i++) {
      const step = s.charCodeAt(i) - s.charCodeAt(i - 1);
      if (step !== 1) up = false;
      if (step !== -1) down = false;
    }
    return up || down;
  }

  function isPalindrome(s) {
    if (s.length < 4) return false;
    if (isRepdigit(s)) return false;
    return s === s.split('').reverse().join('');
  }

  function isAbab(s) {
    return s.length === 4 && s[0] === s[2] && s[1] === s[3] && s[0] !== s[1];
  }

  function isAabb(s) {
    return s.length === 4 && s[0] === s[1] && s[2] === s[3] && s[0] !== s[2];
  }

  function compare(cur, op, target) {
    switch (op) {
      case '>=': return cur >= target;
      case '>': return cur > target;
      case '<=': return cur <= target;
      case '<': return cur < target;
      case '==': return Math.abs(cur - target) < 1e-6;
      case '!=': return Math.abs(cur - target) >= 1e-6;
      default: return false;
    }
  }

  function fmtNum(v) {
    if (typeof v !== 'number' || !isFinite(v)) return String(v);
    return Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  }

  /* --------------------------- catalog parsing ---------------------------- */

  function normCond(c) {
    c = c || {};
    return {
      metric: String(c.metric || ''),
      op: c.op || '>=',
      target: Number(c.target != null ? c.target : 0),
      set: String(c.set || ''),
      any: Array.isArray(c.any) ? c.any.map(String) : [],
      all: Array.isArray(c.all) ? c.all.map(String) : [],
    };
  }

  function normRule(r) {
    r = r || {};
    return {
      metric: String(r.metric || ''),
      op: r.op || '>=',
      target: Number(r.target != null ? r.target : 0),
      conds: Array.isArray(r.conds) ? r.conds.map(normCond) : [],
      repeat: r.repeat ? normCond(r.repeat) : null,
    };
  }

  function parseCatalog(input) {
    let root = input;
    if (typeof input === 'string') {
      try { root = JSON.parse(input); } catch (e) { return null; }
    }
    if (!root || typeof root !== 'object') return null;
    const schema = Number(root.schema != null ? root.schema : 1);
    if (!(schema >= 1)) return null;
    const cats = [];
    (root.categories || []).forEach((c, i) => {
      if (c && c.id) cats.push({ id: String(c.id), name: String(c.name || c.id), order: Number(c.order != null ? c.order : i + 1) });
    });
    const named = [];
    (root.namedLocos || []).forEach((n) => {
      if (!n || !n.key || !n.model || !(Number(n.number) > 0)) return;
      named.push({
        key: String(n.key), name: String(n.name || n.key), model: String(n.model),
        aliases: Array.isArray(n.aliases) ? n.aliases.map(String) : [],
        number: Number(n.number),
      });
    });
    const list = [];
    const seen = {};
    (root.achievements || []).forEach((a, i) => {
      if (!a || !a.id || seen[a.id]) return;
      const rule = normRule(a.rule);
      if (!rule.metric && !rule.conds.length) return;
      seen[a.id] = 1;
      list.push({
        id: String(a.id), category: String(a.category || ''), name: String(a.name || a.id),
        desc: String(a.desc || ''), icon: String(a.icon || '🏆'), rarity: String(a.rarity || 'common'),
        hidden: !!a.hidden, points: Number(a.points != null ? a.points : 10),
        order: Number(a.order != null ? a.order : i + 1), rule,
      });
    });
    if (!list.length) return null;
    if (!cats.length) {
      const cseen = {};
      list.forEach((a) => {
        if (a.category && !cseen[a.category]) {
          cseen[a.category] = 1;
          cats.push({ id: a.category, name: a.category, order: cats.length + 1 });
        }
      });
    }
    return {
      schema, revision: Number(root.revision || 0), updated: String(root.updated || ''),
      categories: cats, namedLocos: named, achievements: list,
    };
  }

  /* ------------------------- rail line catalog ---------------------------- */

  function buildRailCatalog(input) {
    let root = input;
    if (typeof input === 'string') {
      try { root = JSON.parse(input); } catch (e) { return null; }
    }
    if (!root || !Array.isArray(root.lines)) return null;
    const groups = (root.groups || []).filter((g) => g && g.id).map((g) => ({ id: String(g.id), name: String(g.name || g.id) }));
    const lines = [];
    root.lines.forEach((a) => {
      if (!Array.isArray(a) || !a[0] || !a[1]) return;
      lines.push({ no: String(a[0]), name: String(a[1]), group: String(a[2] || ''), bureau: String(a[3] || '') });
    });
    const byNo = {};
    const groupName = {};
    const index = {};
    groups.forEach((g) => { groupName[g.id] = g.name; });
    const put = (k, l) => { if (!k) return; (index[k] = index[k] || []).push(l); };
    lines.forEach((l) => {
      byNo[l.no] = l;
      const base = normLine(l.name);
      put(base, l);
      if (base.endsWith('高速')) {
        const stem = base.slice(0, -2);
        put(stem + '高铁', l);
        put(stem + '高', l);
      }
    });
    function editDistance(a, b) {
      if (a === b) return 0;
      const m = a.length, n = b.length;
      if (!m || !n) return Math.max(m, n);
      let prev = new Array(n + 1);
      let cur = new Array(n + 1);
      for (let j = 0; j <= n; j++) prev[j] = j;
      for (let i = 1; i <= m; i++) {
        cur[0] = i;
        for (let j = 1; j <= n; j++) {
          const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
          cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        }
        [prev, cur] = [cur, prev];
      }
      return prev[n];
    }
    return {
      lines, groups, byNo,
      display(no) { const l = byNo[no]; return l ? l.name + '（' + l.no + '）' : no; },
      groupLabel(id) { return groupName[id] || id; },
      groupIds() { return groups.map((g) => g.id); },
      trunkNos() { return lines.filter((l) => l.group === 'trunk').map((l) => l.no); },
      match(route) {
        const n = normLine(route);
        return (n && index[n]) ? index[n].slice() : [];
      },
      /** Exact -> punctuation/extra-letter stripped -> 1–2 char typo tolerant. */
      resolve(route) {
        const n = normLine(route);
        if (!n) return { lines: [], key: '', fuzzy: false };
        if (index[n]) return { lines: index[n].slice(), key: n, fuzzy: false };
        let base = n.replace(/[（）()·_\-[\]?]/g, '').replace(/[A-Za-z]+$/, '');
        if (base && index[base]) return { lines: index[base].slice(), key: base, fuzzy: true };
        if (!base) base = n;
        const candidates = [];
        for (const k of Object.keys(index)) {
          if (Math.abs(k.length - base.length) > 2) continue;
          const d = editDistance(k, base);
          const limit = base.length >= 5 ? 2 : 1;
          if (d <= limit) candidates.push({ d, k });
        }
        if (!candidates.length) return { lines: [], key: n, fuzzy: false };
        const prefix = candidates.filter((c) => base.startsWith(c.k) || c.k.startsWith(base));
        let pick;
        if (prefix.length) {
          prefix.sort((a, b) => (a.k.length - b.k.length) || (a.d - b.d) ||
            a.k.localeCompare(b.k));
          pick = prefix[0];
        } else {
          candidates.sort((a, b) => (a.d - b.d) ||
            (Math.abs(a.k.length - base.length) - Math.abs(b.k.length - base.length)) ||
            (a.k.length - b.k.length) || a.k.localeCompare(b.k));
          pick = candidates[0];
        }
        return { lines: index[pick.k].slice(), key: pick.k, fuzzy: true };
      },
    };
  }

  /* ------------------------------- state ---------------------------------- */

  function emptyState() {
    return {
      schema: 1, model: 5, owner: '', name: '', updatedAt: 0, backfilled: false, timetableVersion: '',
      counters: {}, sets: {}, hours: 0, days: {}, unlocks: {},
      tallies: {}, tallyFirst: {}, hits: {}, witnesses: {},
    };
  }

  function normState(raw) {
    const s = emptyState();
    if (!raw || typeof raw !== 'object') return s;
    s.model = 2;
    s.owner = typeof raw.owner === 'string' ? raw.owner : '';
    s.name = typeof raw.name === 'string' ? raw.name.slice(0, 20) : '';
    s.updatedAt = Number(raw.updatedAt) || 0;
    s.backfilled = !!raw.backfilled;
    s.timetableVersion = typeof raw.timetableVersion === 'string' ? raw.timetableVersion : '';
    s.hours = Number(raw.hours) || 0;
    const copyNums = (dst, src) => {
      if (!src || typeof src !== 'object') return;
      for (const k of Object.keys(src)) {
        const v = Number(src[k]);
        if (isFinite(v)) dst[k] = v;
      }
    };
    copyNums(s.counters, raw.counters);
    copyNums(s.days, raw.days);
    copyNums(s.hits, raw.hits);
    if (raw.sets && typeof raw.sets === 'object') {
      for (const k of Object.keys(raw.sets)) {
        const v = raw.sets[k];
        const o = {};
        if (Array.isArray(v)) v.forEach((x) => { if (x != null && x !== '') o[String(x)] = 1; });
        else if (v && typeof v === 'object') Object.keys(v).forEach((x) => { if (v[x]) o[x] = 1; });
        if (Object.keys(o).length) s.sets[k] = o;
      }
    }
    if (raw.unlocks && typeof raw.unlocks === 'object') {
      if (Array.isArray(raw.unlocks)) {
        raw.unlocks.forEach((e) => {
          if (typeof e === 'string') s.unlocks[e] = 0;
          else if (e && e.id) s.unlocks[e.id] = Number(e.at) || 0;
        });
      } else {
        for (const k of Object.keys(raw.unlocks)) s.unlocks[k] = Number(raw.unlocks[k]) || 0;
      }
    }
    const copyNested = (dst, src) => {
      if (!src || typeof src !== 'object') return;
      for (const kind of Object.keys(src)) {
        const m = src[kind];
        if (!m || typeof m !== 'object') continue;
        const o = {};
        for (const k of Object.keys(m)) o[k] = Number(m[k]) || 0;
        if (Object.keys(o).length) dst[kind] = o;
      }
    };
    copyNested(s.tallies, raw.tallies);
    copyNested(s.tallyFirst, raw.tallyFirst);
    if (raw.witnesses && typeof raw.witnesses === 'object') {
      for (const id of Object.keys(raw.witnesses)) {
        const arr = raw.witnesses[id];
        if (!Array.isArray(arr)) continue;
        const list = [];
        arr.forEach((w) => { if (w && w.s) list.push({ t: Number(w.t) || 0, s: String(w.s) }); });
        if (list.length) s.witnesses[id] = list.slice(-MAX_WITNESSES);
      }
    }
    return s;
  }

  function exportState(st) {
    const sets = {};
    for (const k of Object.keys(st.sets)) sets[k] = Object.keys(st.sets[k]);
    const witnesses = {};
    for (const id of Object.keys(st.witnesses)) {
      witnesses[id] = st.witnesses[id].map((w) => ({ t: w.t, s: w.s }));
    }
    return {
      kind: 'lbj-achievements', schema: 1, model: 5, owner: st.owner, name: st.name,
      updatedAt: st.updatedAt, backfilled: st.backfilled,
      timetableVersion: st.timetableVersion || '',
      counters: Object.assign({}, st.counters), sets, hours: st.hours,
      days: Object.assign({}, st.days), unlocks: Object.assign({}, st.unlocks),
      hits: Object.assign({}, st.hits),
      tallies: JSON.parse(JSON.stringify(st.tallies || {})),
      tallyFirst: JSON.parse(JSON.stringify(st.tallyFirst || {})),
      witnesses,
    };
  }

  /* ------------------------------ adapters -------------------------------- */

  function lbjLib() { return global.RailLbj || null; }
  function ttLib() { return global.RailTrainType || null; }
  function tdcsLib() { return global.RailTdcs || null; }
  function modelsLib() { return global.RailLbjModels || {}; }

  function lbjTrainOf(e) {
    if (!e) return '--';
    const lib = lbjLib();
    if (lib && lib.entryTrainNo) return lib.entryTrainNo(e);
    if (e.trainKey) return dispTrain(e.pref, e.trainKey);
    if (e.sessTrainKey) return dispTrain(e.pref, e.sessTrainKey) + '*';
    return e.trainNo || '--';
  }

  function lbjShownSpeed(e) {
    const lib = lbjLib();
    if (lib && lib.entryShownSpeed) return lib.entryShownSpeed(e);
    return e.speed && e.speed !== '-' ? e.speed : (e.sessSpeed || '-');
  }

  function lbjShownKm(e) {
    const lib = lbjLib();
    if (lib && lib.entryShownKm) return lib.entryShownKm(e);
    return e.km && e.km !== '-' ? e.km : (e.sessKm || '-');
  }

  function clsTextOf(cls) {
    if (Array.isArray(cls)) {
      let s = '';
      cls.forEach((c) => { if (c >= 0x20 && c < 0x7F) s += String.fromCharCode(c); });
      s = s.trim();
      return s || '--';
    }
    return String(cls == null ? '' : cls).trim() || '--';
  }

  function tdcsTrainOf(e) {
    if (!e) return '--';
    return dispTrain(clsTextOf(e.cls), e.trainNo);
  }

  function lbjTypeOf(e) {
    const tt = ttLib();
    if (!tt) return '';
    return tt.trainType(e.pref || e.trainNo, parseInt(e.trainKey, 10) || 0);
  }

  function tdcsTypeOf(e) {
    const tt = ttLib();
    if (!tt) return '';
    return tt.trainType(clsTextOf(e.cls), e.trainNo || 0);
  }

  function sigNameOf(idx) {
    const lib = tdcsLib();
    if (lib && lib.sigName) return lib.sigName(idx);
    return idx < SIG_NAMES.length ? SIG_NAMES[idx] : '未知';
  }

  function sigTypeNameOf(idx) {
    const lib = tdcsLib();
    if (lib && lib.sigTypeName) return lib.sigTypeName(idx);
    return (idx >= 2 && idx < SIG_NAMES.length) ? SIG_NAMES[idx] : '未知';
  }

  function crewNameOf(idx) {
    const lib = tdcsLib();
    if (lib && lib.crewName) return lib.crewName(idx);
    return CREW_NAMES[idx & 3];
  }

  function kmPostOf(e) {
    if (!e.kmValid) return '----';
    const km = Math.floor((e.kmAbs || 0) / 1000);
    const rem = (e.kmAbs || 0) % 1000;
    return (e.kmNeg ? '-' : '') + 'K' + km + '+' + String(rem).padStart(3, '0') + (e.kmInc ? '^' : 'v');
  }

  function finiteOrNull(v) {
    return (typeof v === 'number' && isFinite(v)) ? v : null;
  }

  /* ------------------------- merged-card snapshots ------------------------- */

  function cellsDigitsOrSpace(s) {
    let digits = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c >= '0' && c <= '9') digits++;
      else if (c !== ' ') return false;
    }
    return digits > 0;
  }

  /* A valid short half: report address 1233999/1234000 (or a 65-character
   * merged page), no '?', and the train/speed/km cells are digits or spaces
   * with at least one digit each.  Dirty filler pages ("-----") fail here. */
  function pageShortValid(p) {
    const b = p && p.bcd;
    if (typeof b !== 'string' || b.length < 15) return false;
    if (!(p.addr === 1233999 || p.addr === 1234000 || b.length >= 65)) return false;
    const sh = b.slice(0, 15);
    if (sh.indexOf('?') >= 0) return false;
    return cellsDigitsOrSpace(sh.slice(0, 6)) &&
      cellsDigitsOrSpace(sh.slice(6, 9)) &&
      cellsDigitsOrSpace(sh.slice(10, 15));
  }

  function shortFromBcd(b, p) {
    const sh = b.slice(0, 15);
    const digits = sh.slice(0, 6).replace(/ /g, '');
    const sp = sh.slice(6, 9).replace(/ /g, '');
    const kr = sh.slice(10, 15).replace(/ /g, '').padStart(5, '0');
    const km = (kr.slice(0, 4) + '.' + kr.slice(4)).replace(/^0+(?=\d)/, '');
    return {
      trainKey: digits,
      trainNumber: parseInt(digits, 10) || 0,
      speed: String(parseInt(sp, 10) || 0),
      km,
      dir: p.func === 1 ? '下行' : p.func === 3 ? '上行' : (p.dir || '--'),
      addr: Number(p.addr) || 0,
      rssi: Number(p.rssi) || 0,
      time: Number(p.time) || 0,
    };
  }

  /* A complete detail half: report address 1234001/1234002 (or a 65-char
   * merged page), no '?', 8-digit registration with a known model code, a
   * route name and valid lat/lon. */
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
    if (!modelsLib()[mc]) return false;
    const lib = lbjLib();
    if (!lib || !routeOk(lib.decodeRoute(d))) return false;
    const lon = lib.dmsToDeg(d.slice(30, 39), 3, 'E');
    const lat = lib.dmsToDeg(d.slice(39, 47), 2, 'N');
    return typeof lon === 'number' && isFinite(lon) &&
      typeof lat === 'number' && isFinite(lat);
  }

  const PREF_NIB = {
    '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
    '8': 8, '9': 9, '*': 10, 'U': 11, ' ': 12, '-': 13, ')': 14, '(': 15,
  };
  function decodePrefOf(d) {
    let p = '';
    for (let i = 0; i < 2; i++) {
      const a = PREF_NIB[d[i * 2]] || 0;
      const b = PREF_NIB[d[i * 2 + 1]] || 0;
      const v = (a << 4) | b;
      if (v > 0x20 && v < 0x7F) p += String.fromCharCode(v);
    }
    return p;
  }

  function detailFromBcd(b, p) {
    const d = b.length >= 65 ? b.slice(b.length - 50) : b;
    const reg = d.slice(4, 12);
    const mc = parseInt(reg.slice(0, 3), 10);
    const lib = lbjLib();
    return {
      model: modelsLib()[mc] || '',
      modelCode: mc,
      reg,
      route: lib ? lib.decodeRoute(d) : '',
      lon: lib ? lib.dmsToDeg(d.slice(30, 39), 3, 'E') : null,
      lat: lib ? lib.dmsToDeg(d.slice(39, 47), 2, 'N') : null,
      pref: decodePrefOf(d),
      addr: Number(p.addr) || 0,
      rssi: Number(p.rssi) || 0,
      time: Number(p.time) || 0,
    };
  }

  /* Latest valid short half + latest valid detail half of a merged LBJ card.
   * Restored cards lose their raw pages (packEntry drops raw), so fall back to
   * the entry's already merged fields when raw is empty. */
  function lbjSnapshot(ent) {
    if (!ent) return null;
    let short = null;
    let detail = null;
    let firstValid = 0;
    const pages = Array.isArray(ent.raw) && ent.raw.length ? ent.raw.slice().reverse() : null;
    if (pages) {
      for (const p of pages) {
        if (pageShortValid(p)) {
          const s = shortFromBcd(p.bcd, p);
          short = s;
          if (s.time && (!firstValid || s.time < firstValid)) firstValid = s.time;
        }
        if (pageDetailValid(p)) {
          const dd = detailFromBcd(p.bcd, p);
          detail = dd;
          if (dd.time && (!firstValid || dd.time < firstValid)) firstValid = dd.time;
        }
      }
    } else {
      if (ent.hasShort) {
        const tk = String(ent.trainKey == null ? '' : ent.trainKey).replace(/[^0-9]/g, '');
        const sp = String(ent.speed == null ? '' : ent.speed).trim();
        const km = String(ent.km == null ? '' : ent.km).trim();
        if (tk && /^\d+$/.test(sp) && /^\d+(\.\d+)?$/.test(km)) {
          short = {
            trainKey: tk, trainNumber: parseInt(tk, 10) || 0,
            speed: String(parseInt(sp, 10) || 0), km,
            dir: ent.dir || (ent.func === 1 ? '下行' : ent.func === 3 ? '上行' : '--'),
            addr: Number(ent.addr) || 0, rssi: Number(ent.rssi) || 0, time: Number(ent.time) || 0,
          };
          if (short.time) firstValid = short.time;
        }
      }
      if (ent.hasDetail) {
        const reg = String(ent.reg || '');
        const model = (ent.model && ent.model !== '--') ? String(ent.model)
          : (modelsLib()[Number(ent.modelCode) || 0] || '');
        const route = String(ent.route || '').trim();
        const lat = finiteOrNull(ent.latDeg);
        const lon = finiteOrNull(ent.lonDeg);
        if (/^\d{8}$/.test(reg) && model && routeOk(route) && lat !== null && lon !== null) {
          detail = {
            model, modelCode: Number(ent.modelCode) || (parseInt(reg.slice(0, 3), 10) || 0),
            reg, route, lat, lon, pref: String(ent.pref || ''),
            addr: Number(ent.addr) || 0, rssi: Number(ent.rssi) || 0, time: Number(ent.time) || 0,
          };
          if (detail.time && (!firstValid || detail.time < firstValid)) firstValid = detail.time;
        }
      }
    }
    if (!short && !detail) return null;
    const time = firstValid || Number(ent.time) || Date.now();
    return {
      kind: 'lbj', key: 'lbj:' + ent.id, id: ent.id, time,
      short, detail, hasShort: !!short, hasDetail: !!detail, full: !!(short && detail),
      hits: Number(ent.hits) || 1,
      rssiMax: Math.max(short ? short.rssi : -999, detail ? detail.rssi : -999),
      rssiMin: Math.min(short ? short.rssi : 999, detail ? detail.rssi : 999),
    };
  }

  function tdcsSnapshot(ent) {
    if (!ent) return null;
    const cls = clsTextOf(ent.cls);
    const trainClass = cls === '--' ? '' : cls;
    const test = !!ent.test;
    const modelName = modelsLib()[ent.locoType] || '';
    const sig = sigNameOf(ent.sig);
    const sigType = sigTypeNameOf(ent.sigType);
    const crew = crewNameOf(ent.crew);
    const trainNo = Number(ent.trainNo) || 0;
    const locoNo = Number(ent.locoNo) || 0;
    const station = Number(ent.station) || 0;
    const stationExt = Number(ent.stationExt) || 0;
    const kmValid = !!ent.kmValid;
    const kmAbs = Number(ent.kmAbs) || 0;
    const cars = Number(ent.cars) || 0;
    const full = !test && trainClass !== '' && sig !== '未知' && sigType !== '未知' &&
      kmValid && cars > 0 && locoNo > 0 && station > 0;
    return {
      kind: 'tdcs', key: 'tdcs:' + ent.id, id: ent.id,
      time: Number(ent.firstTime) || Number(ent.time) || Date.now(),
      test, trainClass, trainNumber: trainNo,
      displayTrain: dispTrain(trainClass, trainNo),
      locoType: modelName, locoTypeCode: Number(ent.locoType) || 0, locoNo,
      speed: String(ent.speed == null ? '-' : ent.speed),
      weight: Number(ent.weight) || 0, length10: Number(ent.length10) || 0, cars,
      station, stationExt, section: Number(ent.section) || 0, routeCode: Number(ent.route) || 0,
      driver: Number(ent.driver) || 0, driverExt: Number(ent.driverExt) || 0,
      kmValid, kmNeg: !!ent.kmNeg, kmInc: !!ent.kmInc, kmAbs,
      rssi: Number(ent.rssi) || 0, hits: Number(ent.hits) || 1,
      sig: sig === '未知' ? '' : sig, sigType: sigType === '未知' ? '' : sigType, crew,
      full, trainType: test ? '' : tdcsTypeOf(ent),
    };
  }

  function lbjRecFromSnap(snap, ent) {
    const s = snap.short;
    const d = snap.detail;
    const pref = d ? d.pref : '';
    const trainKey = s ? s.trainKey : '';
    const trainNumber = s ? s.trainNumber : 0;
    const lat = d ? finiteOrNull(d.lat) : null;
    const lon = d ? finiteOrNull(d.lon) : null;
    return {
      kind: 'lbj', key: snap.key, id: snap.id, timeMs: snap.time,
      rssi: s ? s.rssi : (d ? d.rssi : 0),
      displayTrain: trainKey ? dispTrain(pref, trainKey) : '--',
      trainKey, trainPrefix: pref, trainNumber,
      direction: s ? s.dir : '--',
      speed: s ? s.speed : '-', km: s ? s.km : '-',
      routeName: d ? d.route : '', model: d ? d.model : '--',
      registration: d ? d.reg : '',
      hasShort: !!s, hasDetail: !!d, merged: false, hits: snap.hits,
      address: (s ? s.addr : (d ? d.addr : 0)),
      latitude: lat, longitude: lon,
      sessTrainKey: (ent && ent.sessTrainKey) || '',
      trainType: (pref && trainNumber > 0) ? lbjTypeOf({ pref, trainKey }) : '',
    };
  }

  function tdcsRecFromSnap(snap) {
    return {
      kind: 'tdcs', key: snap.key, id: snap.id, timeMs: snap.time, rssi: snap.rssi,
      displayTrain: snap.displayTrain, trainClass: snap.trainClass, trainNumber: snap.trainNumber,
      locoType: snap.locoType ? snap.locoType + ' (' + snap.locoTypeCode + ')' : '--',
      locoNo: snap.locoNo, speed: snap.speed, direction: '--',
      weight: snap.weight, length10: snap.length10, cars: snap.cars,
      station: snap.station, stationExt: snap.stationExt,
      section: snap.section, routeCode: snap.routeCode,
      driver: snap.driver ? String(snap.driver) : '--', driverExt: snap.driverExt,
      kmValid: snap.kmValid, kmNeg: snap.kmNeg, kmInc: snap.kmInc, kmAbs: snap.kmAbs,
      kmPost: kmPostOf({ kmValid: snap.kmValid, kmNeg: snap.kmNeg, kmInc: snap.kmInc, kmAbs: snap.kmAbs }),
      sig: snap.sig || '--', sigType: snap.sigType || '--', crew: snap.crew,
      testFrame: snap.test, hits: snap.hits, trainType: snap.trainType,
    };
  }

  function lbjRec(ent) {
    const snap = lbjSnapshot(ent);
    return snap ? lbjRecFromSnap(snap, ent) : null;
  }

  function tdcsRec(ent) {
    const snap = tdcsSnapshot(ent);
    return snap ? tdcsRecFromSnap(snap) : null;
  }

  /* ------------------------------- engine --------------------------------- */

  function create(opts) {
    opts = opts || {};
    const storage = opts.storage !== undefined
      ? opts.storage
      : (typeof localStorage !== 'undefined' ? localStorage : null);
    const key = opts.storageKey || 'railtnc-achv-v1';
    let catalog = null;
    let catalogSource = '';
    let rail = null;
    const trainInfoFn = opts.trainInfo || null;
    const onUnlock = opts.onUnlock || null;
    const onChange = opts.onChange || null;

    let st = emptyState();
    let routeSanitizePending = false;
    if (opts.state) st = normState(opts.state);
    else if (storage) {
      try {
        const raw = storage.getItem(key);
        if (raw) {
          const obj = JSON.parse(raw);
          const storedModel = Number(obj && obj.model) || 0;
          st = normState(obj);
          /* Older per-page stats must be rebuilt; model 4 only needs the
           * polluted route/line sets cleaned, not all counters reset. */
          if (storedModel < 4) {
            const owner = st.owner;
            const name = st.name;
            st = emptyState();
            st.owner = owner;
            st.name = name;
          } else if (storedModel !== 5) {
            routeSanitizePending = true;
          }
        }
      } catch (e) { /* corrupt: start fresh */ }
    }
    if (!st.owner) st.owner = uuid();

    const cardStates = {};
    const trainResolved = {};
    let timetableBackfilling = false;
    let currentAt = 0;
    let saveTimer = null;
    let namedDirty = true;

    if (opts.catalog) setCatalog(opts.catalog);
    if (opts.railLines) setRailLines(opts.railLines);

    /* ------------------------------ catalog ------------------------------- */

    function setCatalog(input) {
      const parsed = typeof input === 'string' ? parseCatalog(input) : parseCatalog(input);
      if (!parsed) return false;
      catalog = parsed;
      catalogSource = opts.catalogSource || catalogSource || '内置';
      namedDirty = true;
      return true;
    }

    function sanitizeRouteStats() {
      if (!rail) return false;
      const names = new Set([
        ...Object.keys(st.sets.routes || {}),
        ...Object.keys(st.sets.lbjRoutes || {}),
        ...Object.keys(st.sets.unmatchedRoutes || {}),
      ]);
      const oldTally = st.tallies.routes || {};
      const oldLbjTally = st.tallies.lbjRoutes || {};
      const oldFirst = st.tallyFirst.routes || {};
      const canonical = new Map();
      const unmatched = new Map();
      for (const name of names) {
        const count = Math.max(oldTally[name] || 0, oldLbjTally[name] || 0, 1);
        const first = oldFirst[name] || 0;
        const res = rail.resolve(name);
        if (res.lines.length) {
          const key = res.lines[0].name;
          const prev = canonical.get(key) || { count: 0, first: 0, lines: res.lines };
          prev.count = Math.max(prev.count, count);
          if (first > 0 && (!prev.first || first < prev.first)) prev.first = first;
          canonical.set(key, prev);
        } else if (routeOk(name)) {
          const prev = unmatched.get(name) || { count: 0, first: 0 };
          prev.count = Math.max(prev.count, count);
          if (first > 0 && (!prev.first || first < prev.first)) prev.first = first;
          unmatched.set(name, prev);
        }
      }
      for (const k of ['routes', 'lbjRoutes', 'unmatchedRoutes', 'railLines',
        'railGroups', 'railTrunk', 'railHsr', 'railLocal']) {
        delete st.sets[k];
        if (st.tallies) delete st.tallies[k];
        if (st.tallyFirst) delete st.tallyFirst[k];
      }
      for (const [name, info] of canonical) {
        st.sets.routes = st.sets.routes || {};
        st.sets.routes[name] = 1;
        st.sets.lbjRoutes = st.sets.lbjRoutes || {};
        st.sets.lbjRoutes[name] = 1;
        st.tallies.routes = st.tallies.routes || {};
        st.tallies.routes[name] = info.count;
        if (info.first > 0) {
          st.tallyFirst.routes = st.tallyFirst.routes || {};
          st.tallyFirst.routes[name] = info.first;
        }
        for (const line of info.lines) {
          st.sets.railLines = st.sets.railLines || {};
          st.sets.railLines[line.no] = 1;
          st.tallies.railLines = st.tallies.railLines || {};
          st.tallies.railLines[line.no] = (st.tallies.railLines[line.no] || 0) + 1;
          st.sets.railGroups = st.sets.railGroups || {};
          st.sets.railGroups[line.group] = 1;
          const bucket = line.group === 'trunk' ? 'railTrunk'
            : line.group === 'hsr' ? 'railHsr' : 'railLocal';
          st.sets[bucket] = st.sets[bucket] || {};
          st.sets[bucket][line.no] = 1;
          st.tallies[bucket] = st.tallies[bucket] || {};
          st.tallies[bucket][line.no] = (st.tallies[bucket][line.no] || 0) + 1;
        }
      }
      for (const [name, info] of unmatched) {
        st.sets.unmatchedRoutes = st.sets.unmatchedRoutes || {};
        st.sets.unmatchedRoutes[name] = 1;
        st.tallies.unmatchedRoutes = st.tallies.unmatchedRoutes || {};
        st.tallies.unmatchedRoutes[name] = info.count;
      }
      for (const id of Object.keys(st.unlocks)) {
        if (id.indexOf('line_') === 0 || id.indexOf('collect_routes_') === 0) {
          delete st.unlocks[id];
        }
      }
      for (const id of Object.keys(st.hits)) {
        if (id.indexOf('line_') === 0 || id.indexOf('collect_routes_') === 0) {
          delete st.hits[id];
        }
      }
      return true;
    }

    function setRailLines(input) {
      const parsed = buildRailCatalog(input);
      if (!parsed) return false;
      rail = parsed;
      if (routeSanitizePending) {
        routeSanitizePending = false;
        sanitizeRouteStats();
        evaluate(false);
        scheduleSave();
      }
      return true;
    }

    function setCatalogSource(s) { catalogSource = s || ''; }
    function setTrainInfo(fn) { if (typeof fn === 'function') opts.trainInfo = fn; }

    /* ----------------------------- persistence ---------------------------- */

    function save() {
      if (!storage) return;
      try { storage.setItem(key, JSON.stringify(exportState(st))); } catch (e) { /* quota */ }
    }

    function scheduleSave() {
      if (!storage) return;
      if (saveTimer) return;
      saveTimer = setTimeout(() => { saveTimer = null; save(); }, 600);
      if (saveTimer && saveTimer.unref) saveTimer.unref();
    }

    function flush() {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      save();
    }

    /* ------------------------------ profile ------------------------------- */

    function setUserName(raw) {
      const name = String(raw == null ? '' : raw).replace(/[\r\n]/g, ' ').trim().slice(0, 20);
      if (name === st.name) return;
      st.name = name;
      st.updatedAt = Date.now();
      scheduleSave();
      if (onChange) onChange();
    }

    function regenerateOwner() {
      st.owner = uuid();
      st.updatedAt = Date.now();
      scheduleSave();
      if (onChange) onChange();
      return st.owner;
    }

    /* --------------------------- stats helpers ---------------------------- */

    function add(name, delta) { st.counters[name] = (st.counters[name] || 0) + delta; }
    function maxCounter(name, v) {
      const c = st.counters[name];
      if (c === undefined || v > c) st.counters[name] = v;
    }
    function minCounter(name, v) {
      const c = st.counters[name];
      if (c === undefined || v < c) st.counters[name] = v;
    }
    function setsAdd(name, v) {
      if (!v) return false;
      const s = st.sets[name] || (st.sets[name] = {});
      if (s[v]) return false;
      s[v] = 1;
      return true;
    }
    function setsValues(name) { return st.sets[name] ? Object.keys(st.sets[name]) : []; }
    function setsSize(name) { return st.sets[name] ? Object.keys(st.sets[name]).length : 0; }
    function setsHas(name, v) { return !!(st.sets[name] && st.sets[name][v]); }

    function tally(kind, item, at) {
      const m = st.tallies[kind] || (st.tallies[kind] = {});
      m[item] = (m[item] || 0) + 1;
      const f = st.tallyFirst[kind] || (st.tallyFirst[kind] = {});
      if (f[item] === undefined) f[item] = (at > 0 ? at : Date.now());
    }

    function addModel(model) {
      const m = String(model == null ? '' : model).trim();
      if (!m || m === '--') return;
      setsAdd('models', m);
      tally('models', m, currentAt);
    }

    function regLocoNo(rec) {
      const reg = rec.registration || '';
      if (reg.length !== 8 || !/^\d+$/.test(reg)) return 0;
      return parseInt(reg.slice(3), 10) || 0;
    }

    /* ------------------------- special numbers ---------------------------- */

    function addSpecial(setName, key, value) {
      setsAdd(setName, value);
      setsAdd('specialNums', key);
    }

    function checkSpecialNumbers(rec) {
      if (rec.trainNumber > 0) {
        const s = String(rec.trainNumber);
        const key = 'train:' + s;
        if (isRepdigit(s)) addSpecial('trainRepdigit', key, s);
        if (isSequential(s)) addSpecial('trainSeq', key, s);
        if (isPalindrome(s)) addSpecial('trainPalindrome', key, s);
        if (s.length >= 3 && rec.trainNumber % 100 === 0) addSpecial('trainRound', key, s);
        if (s.length >= 4 && rec.trainNumber % 1000 === 0) addSpecial('trainRound1000', key, s);
      }
      const locoNo = rec.kind === 'lbj' ? regLocoNo(rec) : (rec.locoNo || 0);
      if (locoNo > 0) {
        const s = String(locoNo);
        const key = 'loco:' + s;
        if (isRepdigit(s)) addSpecial('locoRepdigit', key, s);
        if (isSequential(s)) addSpecial('locoSeq', key, s);
        if (isPalindrome(s)) addSpecial('locoPalindrome', key, s);
        if (isAbab(s)) addSpecial('locoAbab', key, s);
        if (isAabb(s)) addSpecial('locoAabb', key, s);
        if (s.length >= 3 && locoNo % 100 === 0) addSpecial('locoRound', key, s);
        if (s.length >= 4 && locoNo % 1000 === 0) addSpecial('locoRound1000', key, s);
      }
      let kmDigits = null;
      let kmValue = null;
      if (rec.kind === 'lbj') {
        const raw = String(rec.km == null ? '' : rec.km).trim();
        const v = parseFloat(raw);
        const d = raw.replace(/[^0-9]/g, '');
        if (isFinite(v) && d.length >= 3) { kmDigits = d; kmValue = v; }
      } else if (rec.kmValid && !rec.kmNeg) {
        kmDigits = Math.floor(rec.kmAbs / 1000) + String(rec.kmAbs % 1000).padStart(3, '0');
        kmValue = rec.kmAbs / 1000;
      }
      if (kmDigits != null && kmValue != null) {
        const key = 'km:' + kmDigits;
        if (isRepdigit(kmDigits)) addSpecial('kmRepdigit', key, kmDigits);
        if (isSequential(kmDigits)) addSpecial('kmSeq', key, kmDigits);
        if (isPalindrome(kmDigits)) addSpecial('kmPalindrome', key, kmDigits);
        if (Math.abs(kmValue - Math.round(kmValue)) < 1e-6) {
          const k = Math.round(kmValue);
          addSpecial('kmWhole', key, kmDigits);
          if (k >= 100 && k % 100 === 0) addSpecial('kmRound100', key, kmDigits);
          if (k >= 1000 && k % 1000 === 0) addSpecial('kmRound1000', key, kmDigits);
        }
      }
    }

    /* ----------------------------- rail lines ----------------------------- */

    function addRouteName(route, at, lbj) {
      const name = String(route == null ? '' : route).trim();
      if (!name) return;
      setsAdd('routes', name);
      tally('routes', name, at);
      if (lbj) setsAdd('lbjRoutes', name);
      else { setsAdd('ttLines', name); tally('ttLines', name, at); }
      if (!rail) return;
      rail.match(name).forEach((line) => {
        setsAdd('railLines', line.no);
        tally('railLines', line.no, at);
        setsAdd('railGroups', line.group);
        if (line.group === 'trunk') { setsAdd('railTrunk', line.no); tally('railTrunk', line.no, at); }
        else if (line.group === 'hsr') { setsAdd('railHsr', line.no); tally('railHsr', line.no, at); }
        else { setsAdd('railLocal', line.no); tally('railLocal', line.no, at); }
      });
    }

    /* ---------------------------- train types ----------------------------- */

    function classifyTrainType(tt, cSet, ct) {
      if (!tt) return;
      cSet('trainTypes', tt);
      ct('trainTypes', tt);
      if (tt.indexOf('班列') >= 0) {
        cSet('trainTypesB', tt);
        cSet('trainTypesFreight', tt);
        ct('trainTypesB', tt);
        ct('trainTypesFreight', tt);
      } else if (/货物|重载|煤炭|石油|冷藏|超限|直达|自备车|抢险|回送/.test(tt)) {
        cSet('trainTypesFreight', tt);
        ct('trainTypesFreight', tt);
      } else if (/旅客|普快|普客|普慢|通勤|旅游|市郊/.test(tt)) {
        cSet('trainTypesPassenger', tt);
        ct('trainTypesPassenger', tt);
      } else if (/检测|确认|试运转|快运/.test(tt)) {
        cSet('trainTypesSpecial', tt);
        ct('trainTypesSpecial', tt);
      }
    }

    /* --------------------------- named locos ------------------------------ */

    function namedMatch(model, locoNo) {
      if (!catalog || !catalog.namedLocos.length) return null;
      const m = String(model || '').trim().toUpperCase();
      if (!m || locoNo <= 0) return null;
      for (const nl of catalog.namedLocos) {
        if (nl.number !== locoNo) continue;
        if (m === nl.model.toUpperCase() || nl.aliases.some((a) => a.toUpperCase() === m)) return nl;
      }
      return null;
    }

    /* Rebuilds sets.namedLocos from every (model, number) pair heard so far;
     * new named locos added to the online catalog unlock from history too. */
    function refreshNamedLocos() {
      namedDirty = false;
      const keys = st.sets.locoKeys || {};
      const named = (catalog && catalog.namedLocos) || [];
      const out = {};
      for (const k of Object.keys(keys)) {
        const i = k.lastIndexOf('-');
        if (i <= 0) continue;
        const model = k.slice(0, i);
        const num = parseInt(k.slice(i + 1), 10);
        if (!(num > 0)) continue;
        const hit = namedMatch(model, num);
        if (hit) out[hit.key] = 1;
      }
      if (Object.keys(out).length) st.sets.namedLocos = out;
      else delete st.sets.namedLocos;
    }

    /* ------------------------------ stats --------------------------------- */

    function cardState(snap) {
      let cs = cardStates[snap.key];
      if (!cs) {
        cs = cardStates[snap.key] = {
          snap: null, counted: false, short: false, detail: false, full: false,
          up: false, down: false, zeroSpeed: false, weak: false,
          kmNeg: false, kmUp: false, kmDown: false, test: false,
          timeDone: false, tallies: {}, hits: {},
        };
      }
      return cs;
    }

    function addNumFacts(nums, trainNo, locoNo, kmDigits, kmValue) {
      if (trainNo > 0) {
        const s = String(trainNo);
        if (isRepdigit(s)) nums['page.trainRepdigit'] = 1;
        if (isSequential(s)) nums['page.trainSeq'] = 1;
        if (isPalindrome(s)) nums['page.trainPalindrome'] = 1;
        if (s.length >= 3 && trainNo % 100 === 0) nums['page.trainRound'] = 1;
        if (s.length >= 4 && trainNo % 1000 === 0) nums['page.trainRound1000'] = 1;
      }
      if (locoNo > 0) {
        const s = String(locoNo);
        if (isRepdigit(s)) nums['page.locoRepdigit'] = 1;
        if (isSequential(s)) nums['page.locoSeq'] = 1;
        if (isPalindrome(s)) nums['page.locoPalindrome'] = 1;
        if (isAbab(s)) nums['page.locoAbab'] = 1;
        if (isAabb(s)) nums['page.locoAabb'] = 1;
        if (s.length >= 3 && locoNo % 100 === 0) nums['page.locoRound'] = 1;
        if (s.length >= 4 && locoNo % 1000 === 0) nums['page.locoRound1000'] = 1;
      }
      if (kmDigits != null && kmValue != null) {
        if (isRepdigit(kmDigits)) nums['page.kmRepdigit'] = 1;
        if (isSequential(kmDigits)) nums['page.kmSeq'] = 1;
        if (isPalindrome(kmDigits)) nums['page.kmPalindrome'] = 1;
        if (Math.abs(kmValue - Math.round(kmValue)) < 1e-6) {
          const k = Math.round(kmValue);
          nums['page.kmWhole'] = 1;
          if (k >= 100 && k % 100 === 0) nums['page.kmRound100'] = 1;
          if (k >= 1000 && k % 1000 === 0) nums['page.kmRound1000'] = 1;
        }
      }
    }

    function addTimeFacts(nums, ms) {
      const d = new Date(ms);
      const hour = d.getHours();
      const dow = d.getDay();
      if (hour >= 0 && hour <= 4) nums['page.night'] = 1;
      if (hour === 5 || hour === 6) nums['page.dawn'] = 1;
      if (hour === 18 || hour === 19) nums['page.dusk'] = 1;
      if (dow === 0 || dow === 6) nums['page.weekend'] = 1;
    }

    function lbjCardFacts(snap) {
      const s = snap.short;
      const d = snap.detail;
      const nums = { 'page.lbj': 1 };
      const sets = {};
      if (s) {
        nums['page.lbj.short'] = 1;
        const sp = parseInt(s.speed, 10);
        if (isFinite(sp)) {
          nums['page.lbj.speed'] = sp;
          if (sp === 0) nums['page.lbj.zeroSpeed'] = 1;
        }
        const kmv = parseFloat(s.km);
        if (isFinite(kmv)) nums['page.lbj.km'] = kmv;
        if (s.dir === '上行') nums['page.lbj.up'] = 1;
        else if (s.dir === '下行') nums['page.lbj.down'] = 1;
      }
      if (d) nums['page.lbj.detail'] = 1;
      let locoNo = 0;
      if (d && /^\d{8}$/.test(d.reg || '')) {
        locoNo = parseInt(d.reg.slice(3), 10) || 0;
        if (locoNo > 0) {
          const hit = namedMatch(d.model, locoNo);
          if (hit) sets.pageNamed = [hit.key];
        }
      }
      let kmDigits = null;
      let kmValue = null;
      if (s) {
        const raw = String(s.km == null ? '' : s.km).trim();
        const v = parseFloat(raw);
        const dg = raw.replace(/[^0-9]/g, '');
        if (isFinite(v) && dg.length >= 3) { kmDigits = dg; kmValue = v; }
      }
      addNumFacts(nums, s ? s.trainNumber : 0, locoNo, kmDigits, kmValue);
      addTimeFacts(nums, snap.time);
      return { nums, sets, rssiMin: snap.rssiMin, rssiMax: snap.rssiMax };
    }

    function tdcsCardFacts(snap) {
      const nums = { 'page.tdcs': 1, 'page.tdcs.rssi': snap.rssi };
      const sets = {};
      if (snap.test) {
        nums['page.tdcs.test'] = 1;
      } else {
        if (snap.full) nums['page.tdcs.full'] = 1;
        const sp = parseInt(snap.speed, 10);
        if (isFinite(sp) && snap.speed !== '-') {
          nums['page.tdcs.speed'] = sp;
          if (sp === 0) nums['page.tdcs.zeroSpeed'] = 1;
        }
        nums['page.tdcs.weight'] = snap.weight;
        nums['page.tdcs.cars'] = snap.cars;
        nums['page.tdcs.length'] = snap.length10 / 10;
        if (snap.kmValid) {
          if (snap.kmNeg) nums['page.tdcs.kmNeg'] = 1;
          if (snap.kmInc) nums['page.tdcs.kmUp'] = 1;
          else nums['page.tdcs.kmDown'] = 1;
          if (!snap.kmNeg) nums['page.tdcs.km'] = snap.kmAbs / 1000;
        }
        let kmDigits = null;
        let kmValue = null;
        if (snap.kmValid && !snap.kmNeg) {
          kmDigits = Math.floor(snap.kmAbs / 1000) + String(snap.kmAbs % 1000).padStart(3, '0');
          kmValue = snap.kmAbs / 1000;
        }
        addNumFacts(nums, snap.trainNumber, snap.locoNo, kmDigits, kmValue);
        if (snap.locoType && snap.locoNo > 0) {
          const hit = namedMatch(snap.locoType, snap.locoNo);
          if (hit) sets.pageNamed = [hit.key];
        }
      }
      addTimeFacts(nums, snap.time);
      return { nums, sets };
    }

    /* Apply one merged card snapshot.  dry=true marks every property/tally/hit
     * on the card state without touching the persisted stats (used to seed
     * restored cards after a reload, so later merges only add what is new). */
    function applyCard(snap, rec, summary, dry) {
      const cs = cardState(snap);
      const at = snap.time || Date.now();
      currentAt = at;
      const d = new Date(at);
      const hour = d.getHours();
      const dow = d.getDay();
      const day = dayKey(at);
      const doAdd = (k, n) => { if (!dry) add(k, n == null ? 1 : n); };
      const doMax = (k, v) => { if (!dry) maxCounter(k, v); };
      const doMin = (k, v) => { if (!dry) minCounter(k, v); };
      const cSet = (k, v) => { if (!dry && v !== '' && v != null) setsAdd(k, v); };
      const ct = (kind, item) => {
        if (item === '' || item == null) return;
        const t = cs.tallies[kind] || (cs.tallies[kind] = {});
        if (t[item]) return;
        t[item] = 1;
        if (!dry) tally(kind, item, at);
      };
      const mark = (flag, fn) => {
        if (cs[flag]) return;
        cs[flag] = true;
        if (!dry && fn) fn();
      };
      const stampTime = (daySet) => {
        if (cs.timeDone) return;
        cs.timeDone = true;
        if (dry) return;
        st.days[day] = (st.days[day] || 0) + 1;
        st.hours = (st.hours | (1 << hour)) >>> 0;
        if (hour >= 0 && hour <= 4) add('time.night', 1);
        if (hour === 5 || hour === 6) add('time.dawn', 1);
        if (hour === 18 || hour === 19) add('time.dusk', 1);
        if (dow === 0 || dow === 6) add('time.weekend', 1);
        if (!(st.counters['time.firstAt'] > 0)) st.counters['time.firstAt'] = at;
        setsAdd(daySet, day);
      };
      cs.snap = snap;

      if (snap.kind === 'lbj') {
        const s = snap.short;
        const dd = snap.detail;
        mark('counted', () => { doAdd('count.all'); doAdd('count.lbj'); });
        stampTime('lbjDays');
        if (s) {
          mark('short', () => doAdd('lbj.short'));
          if (s.dir === '上行') mark('up', () => { doAdd('lbj.up'); cSet('lbjDirDays', day + '|up'); });
          else if (s.dir === '下行') mark('down', () => { doAdd('lbj.down'); cSet('lbjDirDays', day + '|down'); });
          const sp = parseInt(s.speed, 10);
          if (isFinite(sp) && sp === 0) mark('zeroSpeed', () => doAdd('lbj.zeroSpeed'));
          if (isFinite(sp)) doMax('lbj.maxSpeed', sp);
          const kmv = parseFloat(s.km);
          if (isFinite(kmv)) doMax('lbj.maxKm', kmv);
          cSet('lbjTrains', s.trainKey);
          ct('lbjTrains', s.trainKey);
          if (s.trainNumber > 0) {
            cSet('lbjTrainNums', String(s.trainNumber));
            cSet('allTrains', dispTrain(dd ? dd.pref : '', s.trainKey));
          }
          if (s.addr) { cSet('lbjAddrs', String(s.addr)); ct('lbjAddrs', String(s.addr)); }
        }
        if (dd) {
          mark('detail', () => doAdd('lbj.detail'));
          cSet('lbjModels', dd.model);
          cSet('models', dd.model);
          ct('models', dd.model);
          const m = String(dd.model || '').toUpperCase();
          if (m.indexOf('SS') === 0) cSet('lbjSeriesSS', dd.model);
          else if (m.indexOf('DF') === 0) cSet('lbjSeriesDF', dd.model);
          else if (m.indexOf('HX') === 0) cSet('lbjSeriesHX', dd.model);
          else if (m.indexOf('FX') === 0 || m.indexOf('CR') === 0 || m.indexOf('CJ') === 0) cSet('lbjSeriesFX', dd.model);
          if (dd.pref) { cSet('lbjPrefixes', dd.pref); ct('lbjPrefixes', dd.pref); }
          if (dd.reg) { cSet('lbjRegs', dd.reg); ct('lbjRegs', dd.reg); }
          if (dd.route) {
            const resolved = rail ? rail.resolve(dd.route) : null;
            if (resolved && resolved.lines.length) {
              const canonical = resolved.lines[0].name;
              cSet('lbjRoutes', canonical);
              cSet('routes', canonical);
              ct('routes', canonical);
              for (const line of resolved.lines) {
                cSet('railLines', line.no);
                ct('railLines', line.no);
                cSet('railGroups', line.group);
                if (line.group === 'trunk') { cSet('railTrunk', line.no); ct('railTrunk', line.no); }
                else if (line.group === 'hsr') { cSet('railHsr', line.no); ct('railHsr', line.no); }
                else { cSet('railLocal', line.no); ct('railLocal', line.no); }
              }
            } else if (resolved) {
              /* 图鉴里没有、但字符像真实线路名：单独收集，不计入 routes / 成就。 */
              if (routeOk(dd.route)) {
                cSet('unmatchedRoutes', dd.route);
                ct('unmatchedRoutes', dd.route);
              }
            } else {
              cSet('lbjRoutes', dd.route);
              cSet('routes', dd.route);
              ct('routes', dd.route);
            }
          }
          if (dd.lat != null && dd.lon != null) {
            doMax('geo.latMax', dd.lat);
            doMin('geo.latMin', dd.lat);
            doMax('geo.lonMax', dd.lon);
            doMin('geo.lonMin', dd.lon);
            const cell = Math.floor(dd.lat) + '_' + Math.floor(dd.lon);
            cSet('lbjCells', cell);
            ct('lbjCells', cell);
          }
          if (/^\d{8}$/.test(dd.reg || '')) {
            const locoNo = parseInt(dd.reg.slice(3), 10) || 0;
            if (locoNo > 0) {
              cSet('lbjLocoNos', String(locoNo));
              if (!dry && setsAdd('locoKeys', String(dd.model).toUpperCase() + '-' + locoNo)) {
                namedDirty = true;
                const hit = namedMatch(dd.model, locoNo);
                if (hit) tally('namedLocos', hit.key, at);
              }
            }
          }
          if (dd.addr) { cSet('lbjAddrs', String(dd.addr)); ct('lbjAddrs', String(dd.addr)); }
        }
        if (s && dd) mark('full', () => doAdd('lbj.full'));
        if (snap.rssiMin <= -120) mark('weak', () => doAdd('lbj.weakSignal'));
        doMax('lbj.maxRssi', snap.rssiMax);
        doMin('lbj.minRssi', snap.rssiMin);
        doMax('lbj.maxHits', snap.hits);
        if (!dry) checkSpecialNumbers(rec);
        classifyTrainType(rec && rec.trainType, cSet, ct);
      } else {
        if (snap.test) {
          mark('test', () => doAdd('tdcs.test'));
        } else {
          mark('counted', () => { doAdd('count.all'); doAdd('count.tdcs'); });
          stampTime('tdcsDays');
          if (snap.full) mark('full', () => doAdd('tdcs.full'));
          const sp = parseInt(snap.speed, 10);
          if (isFinite(sp) && snap.speed !== '-') doMax('tdcs.maxSpeed', sp);
          doMax('tdcs.maxWeight', snap.weight);
          doMax('tdcs.maxCars', snap.cars);
          doMax('tdcs.maxLength', snap.length10 / 10);
          doMax('tdcs.maxRssi', snap.rssi);
          doMin('tdcs.minRssi', snap.rssi);
          doMax('tdcs.maxHits', snap.hits);
          if (snap.kmValid) {
            if (snap.kmNeg) mark('kmNeg', () => doAdd('tdcs.kmNeg'));
            if (snap.kmInc) mark('kmUp', () => doAdd('tdcs.kmUp'));
            else mark('kmDown', () => doAdd('tdcs.kmDown'));
            if (!snap.kmNeg) doMax('tdcs.maxKm', snap.kmAbs / 1000);
          }
          if (snap.trainClass) { cSet('tdcsClasses', snap.trainClass); ct('tdcsClasses', snap.trainClass); }
          if (snap.locoType) {
            const lt = snap.locoType + ' (' + snap.locoTypeCode + ')';
            cSet('tdcsLocoTypes', lt);
            ct('tdcsLocoTypes', lt);
            cSet('models', snap.locoType);
            ct('models', snap.locoType);
            if (!dry && snap.locoNo > 0 &&
                setsAdd('locoKeys', snap.locoType.toUpperCase() + '-' + snap.locoNo)) {
              namedDirty = true;
              const hit = namedMatch(snap.locoType, snap.locoNo);
              if (hit) tally('namedLocos', hit.key, at);
            }
          }
          if (snap.locoNo > 0) { cSet('tdcsLocoNos', String(snap.locoNo)); ct('tdcsLocoNos', String(snap.locoNo)); }
          if (snap.station > 0) {
            const stKey = snap.station + '/' + snap.stationExt;
            cSet('tdcsStations', stKey);
            ct('tdcsStations', stKey);
          }
          if (snap.section > 0) { cSet('tdcsSections', String(snap.section)); ct('tdcsSections', String(snap.section)); }
          if (snap.routeCode > 0) { cSet('tdcsRoutes', String(snap.routeCode)); ct('tdcsRoutes', String(snap.routeCode)); }
          if (snap.driver > 0) {
            const dr = snap.driver + '/' + snap.driverExt;
            cSet('tdcsDrivers', dr);
            ct('tdcsDrivers', dr);
          }
          if (snap.sig) { cSet('tdcsSigs', snap.sig); ct('tdcsSigs', snap.sig); }
          if (snap.sigType) { cSet('tdcsSigTypes', snap.sigType); ct('tdcsSigTypes', snap.sigType); }
          if (snap.crew) { cSet('tdcsCrews', snap.crew); ct('tdcsCrews', snap.crew); }
          if (snap.trainNumber > 0) {
            cSet('tdcsTrainNums', String(snap.trainNumber));
            ct('tdcsTrainNums', String(snap.trainNumber));
            cSet('allTrains', snap.displayTrain);
          }
          if (!dry) checkSpecialNumbers(rec);
          classifyTrainType(rec && rec.trainType, cSet, ct);
        }
      }

      if (catalog) {
        const facts = snap.kind === 'lbj' ? lbjCardFacts(snap) : tdcsCardFacts(snap);
        for (const def of catalog.achievements) {
          const rep = def.rule.repeat;
          if (!rep || cs.hits[def.id]) continue;
          if (repeatSatisfied(rep, facts)) {
            cs.hits[def.id] = 1;
            if (!dry) {
              st.hits[def.id] = (st.hits[def.id] || 0) + 1;
              addWitness(def.id, at, summary);
            }
          }
        }
      }
    }

    /* ---------------------------- timetable ------------------------------- */

    function bureauGroup(bureau) {
      const b = String(bureau || '').trim();
      if (!b) return '';
      if (b.indexOf('广铁') === 0) return '广铁';
      if (b.indexOf('青藏') === 0) return '青藏';
      const i = b.indexOf('局');
      if (i >= 0 && i <= 3) return b.slice(0, i + 1);
      return b.length >= 2 ? b.slice(0, 2) : b;
    }

    function runningMinutes(info) {
      const stations = (info && info.stations) || [];
      if (stations.length < 2) return null;
      const first = stations[0];
      const last = stations[stations.length - 1];
      const dep = first.dep != null ? first.dep : first.arr;
      const arr = last.arr != null ? last.arr : last.dep;
      if (dep == null || arr == null) return null;
      const mins = Number(arr) - Number(dep);
      return mins > 0 ? mins : null;
    }

    function currentKmOf(rec) {
      if (rec.kind === 'lbj') {
        const v = parseFloat(rec.km);
        return isFinite(v) ? v : null;
      }
      return rec.kmValid ? (rec.kmAbs || 0) / 1000 : null;
    }

    function adjacentStations(info, rec, km) {
      const all = (info && info.stations) || [];
      if (!all.length) return [];
      let stops = all;
      const route = rec.kind === 'lbj' ? (rec.routeName || '') : '';
      if (route) {
        const r = normLine(route);
        const onLine = all.filter((s) => String(s.line || '').split('/').some((part) => {
          const pl = normLine(part);
          return pl !== '' && (pl === r || pl.indexOf(r) === 0 || r.indexOf(pl) === 0);
        }));
        if (onLine.length >= 2) stops = onLine;
      }
      let prev = null;
      let next = null;
      for (const s of stops) {
        if ((Number(s.km) || 0) <= km) prev = s;
        else { next = s; break; }
      }
      const out = [];
      const pn = prev ? String(prev.name || '').trim() : '';
      if (pn && pn !== '?') out.push(pn);
      const nn = next ? String(next.name || '').trim() : '';
      if (nn && nn !== '?' && nn !== pn) out.push(nn);
      return out;
    }

    function applyTrainInfo(rec, info) {
      const at = rec.timeMs;
      const meta = Array.isArray(info.meta) ? info.meta : [];
      const bureau = String(meta[3] || '').trim();
      if (bureau) {
        setsAdd('bureaus', bureau);
        tally('bureaus', bureau, at);
        const group = bureauGroup(bureau);
        if (group) { setsAdd('bureauGroups', group); tally('bureauGroups', group, at); }
      }
      const run = runningMinutes(info);
      if (run != null && run > 0) {
        maxCounter('time.runMax', run);
        minCounter('time.runMin', run);
      }
      const totalKm = Number(info.km) || 0;
      if (totalKm > 0) maxCounter('time.totalKmMax', totalKm);
      const stations = info.stations || [];
      if (stations.length) maxCounter('time.stopsMax', stations.length);
      const tm = String(meta[0] || '').trim();
      if (tm) { setsAdd('trainModels', tm); tally('trainModels', tm, at); }
      const curKm = currentKmOf(rec);
      if (curKm != null && stations.length) {
        for (const name of adjacentStations(info, rec, curKm)) {
          setsAdd('stations', name);
          tally('stations', name, at);
        }
      }
      /* 时刻表线路只进 ttLines，不进用户看到的「线路」收集，也不匹配线路图鉴。 */
      const ttLines = new Set();
      for (const s of stations) {
        const line = String(s.line || '').trim();
        if (!line) continue;
        for (const part of line.split('/')) {
          const nm = part.trim();
          if (nm) ttLines.add(nm);
        }
      }
      for (const nm of ttLines) {
        setsAdd('ttLines', nm);
        tally('ttLines', nm, at);
      }
    }

    function trainInfoFor(rec) {
      const fn = opts.trainInfo || trainInfoFn;
      if (typeof fn !== 'function') return null;
      const no = String(rec.displayTrain || '').replace(/\*$/, '').trim();
      if (!no || no === '--') return null;
      try { return fn(no); } catch (e) { return null; }
    }

    function resolveTrainInfo(rec) {
      if (!rec || !(rec.trainNumber > 0)) return;
      if (trainResolved[rec.key]) return;
      const info = trainInfoFor(rec);
      if (!info) return;
      trainResolved[rec.key] = 1;
      applyTrainInfo(rec, info);
      st.timetableVersion = '1';
      st.updatedAt = Date.now();
      evaluate(true, rec.timeMs, summaryOf(rec));
      scheduleSave();
      if (onChange) onChange();
    }

    function ensureTimetable(lbjEntries, tdcsEntries) {
      if (!(opts.trainInfo || trainInfoFn) || timetableBackfilling) return;
      const pending = [];
      (lbjEntries || []).forEach((e) => {
        const r = lbjRec(e);
        if (r && r.trainNumber > 0 && !trainResolved[r.key]) pending.push(r);
      });
      (tdcsEntries || []).forEach((e) => {
        const r = tdcsRec(e);
        if (r && r.trainNumber > 0 && !trainResolved[r.key]) pending.push(r);
      });
      if (!pending.length) return;
      timetableBackfilling = true;
      try {
        let changed = false;
        for (const r of pending) {
          const info = trainInfoFor(r);
          trainResolved[r.key] = 1;
          if (info) { applyTrainInfo(r, info); changed = true; }
        }
        if (changed) {
          st.timetableVersion = '1';
          evaluate(false);
          st.updatedAt = Date.now();
          scheduleSave();
          if (onChange) onChange();
        }
      } finally {
        timetableBackfilling = false;
      }
    }

    /* ------------------------- witnesses / hits --------------------------- */

    function summaryOf(rec) {
      let s = '';
      const train = rec.displayTrain;
      if (train && train !== '--') s += train;
      if (rec.trainType) s += (s ? ' ' : '') + rec.trainType;
      if (rec.kind === 'lbj') {
        const model = (rec.model && rec.model !== '--') ? rec.model : '';
        const loco = regLocoNo(rec);
        const mv = (model + ' ' + (loco > 0 ? loco : '')).trim();
        if (mv) s += (s ? ' · ' : '') + mv;
        if (rec.routeName) s += ' · ' + rec.routeName;
        if (rec.speed && rec.speed !== '-' && rec.speed !== '') s += ' · ' + rec.speed + 'km/h';
        if (rec.km && rec.km !== '-' && rec.km !== '') s += ' · K' + rec.km;
      } else {
        const base = String(rec.locoType || '').split(' (')[0].trim();
        const mv = (base + ' ' + (rec.locoNo > 0 ? rec.locoNo : '')).trim();
        if (mv) s += (s ? ' · ' : '') + mv;
        if (rec.kmValid) s += ' · ' + rec.kmPost;
        if (rec.weight > 0) s += ' · ' + rec.weight + 't';
        if (rec.cars > 0) s += ' · ' + rec.cars + '辆';
        if (rec.sig && rec.sig !== '--' && rec.sig !== '未知') s += ' · ' + rec.sig;
      }
      if (!s) s = rec.kind === 'lbj' ? '接近预警' : '车次校核';
      return s.length > 84 ? s.slice(0, 84) : s;
    }

    function addWitness(id, at, text) {
      if (!text) return;
      const list = st.witnesses[id] || (st.witnesses[id] = []);
      list.push({ t: at, s: text });
      while (list.length > MAX_WITNESSES) list.shift();
    }

    function witnessesOf(id) { return (st.witnesses[id] || []).slice(); }
    function hitCount(id) { return st.hits[id] || 0; }

    /* ----------------------------- card facts ----------------------------- */

    function repeatSatisfied(c, p) {
      if (c.set) {
        const s = (p.sets && p.sets[c.set]) || [];
        if (c.any.length && !c.any.some((x) => s.indexOf(x) >= 0)) return false;
        if (c.all.length && !c.all.every((x) => s.indexOf(x) >= 0)) return false;
        return true;
      }
      if (!c.metric) return true;
      /* LBJ cards carry both valid halves: a weak-signal threshold looks at
       * the weakest half, a strong-signal threshold at the strongest. */
      if (c.metric === 'page.lbj.rssi' && p.rssiMin !== undefined) {
        const v = (c.op === '<=' || c.op === '<') ? p.rssiMin : p.rssiMax;
        return compare(v, c.op, c.target);
      }
      /* A fact that this kind of card does not carry must not match
       * (0 would wrongly satisfy negative targets like RSSI >= -50). */
      if (!Object.prototype.hasOwnProperty.call(p.nums, c.metric)) return false;
      return compare(p.nums[c.metric], c.op, c.target);
    }

    /* ------------------------------ metrics ------------------------------- */

    function intersectCount(a, b) {
      const A = st.sets[a] || {};
      const B = st.sets[b] || {};
      const ka = Object.keys(A);
      const kb = Object.keys(B);
      const small = ka.length <= kb.length ? ka : kb;
      const big = ka.length <= kb.length ? B : A;
      let n = 0;
      for (const k of small) if (big[k]) n++;
      return n;
    }

    function bothDirDays(setName) {
      const s = st.sets[setName] || {};
      const both = {};
      for (const e of Object.keys(s)) {
        const i = e.lastIndexOf('|');
        if (i <= 0) continue;
        const d = e.slice(0, i);
        const dir = e.slice(i + 1);
        if (dir === 'up' && s[d + '|down']) both[d] = 1;
        if (dir === 'down' && s[d + '|up']) both[d] = 1;
      }
      return Object.keys(both).length;
    }

    function longestStreak() {
      const keys = Object.keys(st.days);
      if (!keys.length) return 0;
      const dates = keys.map((k) => Date.parse(k + 'T00:00:00Z')).filter((v) => isFinite(v)).sort((a, b) => a - b);
      if (!dates.length) return 0;
      let best = 1;
      let cur = 1;
      for (let i = 1; i < dates.length; i++) {
        const gap = Math.round((dates[i] - dates[i - 1]) / 86400000);
        if (gap === 1) { cur++; if (cur > best) best = cur; } else if (gap > 1) cur = 1;
      }
      return best;
    }

    function popcount(x) {
      let n = 0;
      let v = x >>> 0;
      while (v) { n += v & 1; v >>>= 1; }
      return n;
    }

    function metric(name) {
      if (name.indexOf('distinct.') === 0) return setsSize(name.slice(9));
      const c = st.counters;
      switch (name) {
        case 'time.days': return Object.keys(st.days).length;
        case 'time.streak': return longestStreak();
        case 'time.hoursCovered': return popcount(st.hours);
        case 'time.maxPerDay': {
          let m = 0;
          for (const k of Object.keys(st.days)) if (st.days[k] > m) m = st.days[k];
          return m;
        }
        case 'time.bothKindsDays': return intersectCount('lbjDays', 'tdcsDays');
        case 'time.lbjBothDirDays': return bothDirDays('lbjDirDays');
        case 'time.tdcsBothDirDays': return bothDirDays('tdcsDirDays');
        case 'time.crossTrains': return intersectCount('lbjTrainNums', 'tdcsTrainNums');
        case 'time.crossLocos': return intersectCount('lbjLocoNos', 'tdcsLocoNos');
        case 'geo.latMax': return c['geo.latMax'] !== undefined ? c['geo.latMax'] : -90;
        case 'geo.latMin': return c['geo.latMin'] !== undefined ? c['geo.latMin'] : 90;
        case 'geo.lonMax': return c['geo.lonMax'] !== undefined ? c['geo.lonMax'] : -180;
        case 'geo.lonMin': return c['geo.lonMin'] !== undefined ? c['geo.lonMin'] : 180;
        case 'geo.latSpan': return (c['geo.latMax'] !== undefined && c['geo.latMin'] !== undefined)
          ? c['geo.latMax'] - c['geo.latMin'] : 0;
        case 'lbj.maxRssi': return c['lbj.maxRssi'] !== undefined ? c['lbj.maxRssi'] : -200;
        case 'tdcs.maxRssi': return c['tdcs.maxRssi'] !== undefined ? c['tdcs.maxRssi'] : -200;
        case 'lbj.minRssi': return c['lbj.minRssi'] !== undefined ? c['lbj.minRssi'] : 0;
        case 'tdcs.minRssi': return c['tdcs.minRssi'] !== undefined ? c['tdcs.minRssi'] : 0;
        case 'time.runMin': return c['time.runMin'] !== undefined ? c['time.runMin'] : 1e9;
        default: return c[name] !== undefined ? c[name] : 0;
      }
    }

    function condSatisfied(c) {
      if (c.set) {
        const s = st.sets[c.set] || {};
        if (c.any.length && !c.any.some((x) => s[x])) return false;
        if (c.all.length && !c.all.every((x) => s[x])) return false;
        return true;
      }
      if (!c.metric) return true;
      return compare(metric(c.metric), c.op, c.target);
    }

    function isSatisfied(rule) {
      if (rule.metric && !compare(metric(rule.metric), rule.op, rule.target)) return false;
      return rule.conds.every(condSatisfied);
    }

    function progress(def) {
      const r = def.rule;
      const condOk = r.conds.every(condSatisfied);
      if (!r.metric) return condOk ? 1 : 0;
      const cur = metric(r.metric);
      const sat = compare(cur, r.op, r.target);
      let p;
      if (r.op === '>=' || r.op === '>') {
        if (sat) p = 1;
        else if (r.target > 0) p = Math.max(0, Math.min(1, cur / r.target));
        else if (r.target < 0) p = Math.max(0, Math.min(1, 1 - (r.target - cur) / Math.abs(r.target)));
        else p = 0;
      } else {
        p = sat ? 1 : 0;
      }
      if (!condOk) p = Math.min(p, 0.99);
      return p;
    }

    function progressText(def) {
      const r = def.rule;
      if (!r.metric) return '';
      const cur = metric(r.metric);
      if (r.op === '>=' || r.op === '>') return fmtNum(cur) + ' / ' + fmtNum(r.target);
      return compare(cur, r.op, r.target) ? '已达成' : '未达成';
    }

    /* --------------------------- collections ------------------------------ */

    function collectionFull(key) {
      switch (key) {
        case 'models': {
          const m = modelsLib();
          const out = [];
          const seen = {};
          for (const k of Object.keys(m)) {
            if (!seen[m[k]]) { seen[m[k]] = 1; out.push(m[k]); }
          }
          return out;
        }
        case 'trainTypes': return ALL_TYPES.slice();
        case 'tdcsSigs':
        case 'tdcsSigTypes': return SIG_NAMES.slice();
        case 'tdcsCrews': return CREW_NAMES.slice();
        case 'lbjAddrs': return ['1233999', '1234000', '1234001', '1234002'];
        case 'namedLocos': return catalog ? catalog.namedLocos.map((n) => n.key) : [];
        case 'railGroups': return rail ? rail.groupIds() : null;
        case 'railTrunk': return rail ? rail.trunkNos() : null;
        default: return null;
      }
    }

    function displayItem(key, item) {
      if (key === 'namedLocos' && catalog) {
        const nl = catalog.namedLocos.find((n) => n.key === item);
        if (nl) return nl.name + ' ' + nl.key;
      }
      if ((key === 'railLines' || key === 'railTrunk' || key === 'railHsr' || key === 'railLocal') && rail) {
        return rail.display(item);
      }
      if (key === 'railGroups' && rail) return rail.groupLabel(item);
      return item;
    }

    function collectionPercent(def) {
      const r = def.rule;
      if (r.metric.indexOf('distinct.') === 0) {
        if (!(r.target > 0)) return null;
        return Math.floor(Math.max(0, Math.min(1, metric(r.metric) / r.target)) * 100);
      }
      const c = r.conds.find((x) => x.set && x.all.length);
      if (!c) return null;
      const s = st.sets[c.set] || {};
      return Math.floor(c.all.filter((x) => s[x]).length * 100 / c.all.length);
    }

    function collectionInfo(def) {
      const r = def.rule;
      let key;
      let full = null;
      if (r.metric.indexOf('distinct.') === 0) {
        key = r.metric.slice('distinct.'.length);
        full = collectionFull(key);
      } else {
        const c = r.conds.find((x) => x.set && x.all.length);
        if (!c) return null;
        key = c.set;
        full = c.all.slice();
      }
      const collected = [];
      const seen = {};
      const counts = st.tallies[key] || {};
      const firsts = st.tallyFirst[key] || {};
      for (const item of Object.keys(counts)) {
        if (seen[item]) continue;
        seen[item] = 1;
        collected.push({ name: displayItem(key, item), count: counts[item], firstAt: firsts[item] || 0 });
      }
      const set = st.sets[key] || {};
      for (const item of Object.keys(set)) {
        if (seen[item]) continue;
        seen[item] = 1;
        collected.push({ name: displayItem(key, item), count: 1, firstAt: firsts[item] || 0 });
      }
      collected.sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name));
      const missing = [];
      if (full) {
        for (const item of full) if (!seen[item]) missing.push(displayItem(key, item));
      }
      let percent;
      if (full && full.length) percent = Object.keys(seen).filter((x) => full.indexOf(x) >= 0).length / full.length;
      else if (r.metric && r.target > 0) percent = metric(r.metric) / r.target;
      else percent = 0;
      return { percent: Math.max(0, Math.min(1, percent)), collected, missing };
    }

    /* ------------------------------ evaluate ------------------------------ */

    function evaluate(notify, at, summary) {
      if (!catalog) return 0;
      if (namedDirty) refreshNamedLocos();
      const now = Date.now();
      let count = 0;
      for (const def of catalog.achievements) {
        if (Object.prototype.hasOwnProperty.call(st.unlocks, def.id)) continue;
        if (isSatisfied(def.rule)) {
          st.unlocks[def.id] = now;
          count++;
          if (!def.rule.repeat && summary) addWitness(def.id, at > 0 ? at : now, summary);
          if (notify && onUnlock) {
            try { onUnlock(def); } catch (e) { /* UI error must not break stats */ }
          }
        }
      }
      if (count > 0) st.updatedAt = now;
      return count;
    }

    /* ------------------------------- events ------------------------------- */

    function handleEvent(snap, rec, summary) {
      if (!catalog || !snap) return 0;
      applyCard(snap, rec, summary, false);
      st.updatedAt = Date.now();
      const n = evaluate(true, snap.time, summary);
      resolveTrainInfo(rec);
      scheduleSave();
      if (onChange) onChange();
      return n;
    }

    /* `page`, `isNew` and `pageAdded` are kept for API compatibility: the
     * engine always reads the merged card, so a duplicate page or frame can
     * never count twice. */
    function onLbj(ent, page, isNew, pageAdded) {
      if (!ent) return 0;
      const snap = lbjSnapshot(ent);
      if (!snap) return 0;
      const rec = lbjRecFromSnap(snap, ent);
      return handleEvent(snap, rec, summaryOf(rec));
    }

    function onTdcs(ent, page, isNew, pageAdded) {
      if (!ent) return 0;
      const snap = tdcsSnapshot(ent);
      if (!snap) return 0;
      const rec = tdcsRecFromSnap(snap);
      return handleEvent(snap, rec, summaryOf(rec));
    }

    function backfill(lbjEntries, tdcsEntries) {
      const items = [];
      (lbjEntries || []).forEach((e) => {
        const snap = lbjSnapshot(e);
        if (!snap) return;
        const rec = lbjRecFromSnap(snap, e);
        items.push({ snap, rec, summary: summaryOf(rec) });
      });
      (tdcsEntries || []).forEach((e) => {
        const snap = tdcsSnapshot(e);
        if (!snap) return;
        const rec = tdcsRecFromSnap(snap);
        items.push({ snap, rec, summary: summaryOf(rec) });
      });
      items.sort((a, b) => a.snap.time - b.snap.time);
      if (st.backfilled) {
        /* Restored cards: mark what is already in the saved stats without
         * touching it, so a later page merging into them only adds the delta. */
        for (const it of items) {
          const cs = cardStates[it.snap.key];
          if (!cs || !cs.snap) applyCard(it.snap, it.rec, it.summary, true);
          if (st.timetableVersion && it.rec.trainNumber > 0) trainResolved[it.rec.key] = 1;
        }
        return 0;
      }
      let unlocked = 0;
      for (const it of items) {
        applyCard(it.snap, it.rec, it.summary, false);
        if (catalog) unlocked += evaluate(false, it.snap.time, it.summary);
      }
      st.backfilled = true;
      st.updatedAt = Date.now();
      scheduleSave();
      if (onChange) onChange();
      return unlocked;
    }

    /* --------------------------- import / export -------------------------- */

    function decodeImport(raw) {
      const t = String(raw == null ? '' : raw).trim();
      if (!t) return null;
      if (t.indexOf(SHARE_PREFIX) === 0) {
        try { return b64DecodeUtf8(t.slice(SHARE_PREFIX.length).replace(/\s+/g, '')); } catch (e) { return null; }
      }
      if (t.charAt(0) === '{') return t;
      try {
        const dec = b64DecodeUtf8(t);
        return dec.trim().charAt(0) === '{' ? dec : null;
      } catch (e) { return null; }
    }

    function importState(raw, merge) {
      const text = decodeImport(raw);
      if (!text) return { ok: false, message: '导入内容不是有效的成就数据' };
      let obj;
      try { obj = JSON.parse(text); } catch (e) { return { ok: false, message: '导入内容不是有效的成就数据' }; }
      if (!obj || typeof obj !== 'object' || (!obj.unlocks && !obj.counters && !obj.sets)) {
        return { ok: false, message: '导入内容不是有效的成就数据' };
      }
      const imp = normState(obj);
      const impOwner = typeof obj.owner === 'string' ? obj.owner : '';
      if (!merge) {
        st.counters = {};
        st.sets = {};
        st.days = {};
        st.unlocks = {};
        st.hits = {};
        st.tallies = {};
        st.tallyFirst = {};
        st.witnesses = {};
        st.hours = 0;
      }
      if (impOwner && (!st.owner || !merge)) st.owner = impOwner;
      if (imp.name && (!st.name || !merge)) st.name = imp.name.slice(0, 20);
      for (const k of Object.keys(imp.counters)) {
        const v = imp.counters[k];
        const cur = st.counters[k];
        if (cur === undefined) st.counters[k] = v;
        else st.counters[k] = MIN_COUNTERS[k] ? Math.min(cur, v) : Math.max(cur, v);
      }
      for (const k of Object.keys(imp.sets)) {
        const target = st.sets[k] || (st.sets[k] = {});
        for (const x of Object.keys(imp.sets[k])) target[x] = 1;
      }
      st.hours = (st.hours | imp.hours) >>> 0;
      for (const k of Object.keys(imp.days)) {
        st.days[k] = Math.max(st.days[k] || 0, imp.days[k]);
      }
      for (const k of Object.keys(imp.unlocks)) {
        const v = imp.unlocks[k];
        st.unlocks[k] = st.unlocks[k] === undefined ? v : Math.min(st.unlocks[k], v);
      }
      for (const k of Object.keys(imp.hits)) {
        st.hits[k] = Math.max(st.hits[k] || 0, imp.hits[k]);
      }
      for (const kind of Object.keys(imp.tallies)) {
        const target = st.tallies[kind] || (st.tallies[kind] = {});
        for (const k of Object.keys(imp.tallies[kind])) target[k] = Math.max(target[k] || 0, imp.tallies[kind][k]);
      }
      for (const kind of Object.keys(imp.tallyFirst)) {
        const target = st.tallyFirst[kind] || (st.tallyFirst[kind] = {});
        for (const k of Object.keys(imp.tallyFirst[kind])) {
          const v = imp.tallyFirst[kind][k];
          if (!(v > 0)) continue;
          target[k] = (target[k] === undefined || target[k] <= 0) ? v : Math.min(target[k], v);
        }
      }
      for (const id of Object.keys(imp.witnesses)) {
        const list = st.witnesses[id] || (st.witnesses[id] = []);
        const known = {};
        list.forEach((w) => { known[w.t + '|' + w.s] = 1; });
        for (const w of imp.witnesses[id]) {
          const k = w.t + '|' + w.s;
          if (known[k]) continue;
          known[k] = 1;
          list.push({ t: w.t, s: w.s });
        }
        list.sort((a, b) => a.t - b.t);
        while (list.length > MAX_WITNESSES) list.shift();
      }
      st.backfilled = true;
      st.updatedAt = Date.now();
      namedDirty = true;
      sanitizeRouteStats();
      const newly = evaluate(false);
      flush();
      if (onChange) onChange();
      return { ok: true, newly, message: '导入成功：本机已解锁 ' + Object.keys(st.unlocks).length + ' 项' + (newly > 0 ? '（新增 ' + newly + ' 项）' : '') };
    }

    function exportJson(indent) {
      const obj = exportState(st);
      return JSON.stringify(obj, null, indent || 0);
    }

    function shareCode() {
      return SHARE_PREFIX + b64EncodeUtf8(JSON.stringify(exportState(st)));
    }

    function reevaluate(notify) {
      const n = evaluate(!!notify);
      if (n > 0) {
        st.updatedAt = Date.now();
        scheduleSave();
        if (onChange) onChange();
      }
      return n;
    }

    function unlocksSorted() {
      if (!catalog) return [];
      return catalog.achievements
        .filter((a) => st.unlocks[a.id] !== undefined)
        .sort((a, b) => (st.unlocks[b.id] || 0) - (st.unlocks[a.id] || 0));
    }

    const api = {
      /* state */
      state: () => st,
      setState(obj) { st = normState(obj); if (!st.owner) st.owner = uuid(); namedDirty = true; if (onChange) onChange(); },
      profile: () => ({ owner: st.owner, name: st.name }),
      setUserName, regenerateOwner,
      /* catalog */
      setCatalog, setRailLines, setCatalogSource, setTrainInfo,
      catalog: () => catalog,
      catalogSource: () => catalogSource,
      /* events */
      onLbj, onTdcs, backfill, ensureTimetable, reevaluate,
      /* evaluation helpers */
      metric, progress, progressText, hitCount, witnessesOf,
      collectionPercent, collectionInfo, unlocksSorted,
      /* import / export / persistence */
      importState, exportJson, shareCode, save, flush,
    };
    return api;
  }

  const api = {
    create, parseCatalog, buildRailCatalog, normLine, normState, exportState,
    SHARE_PREFIX, ALL_TYPES, SIG_NAMES, CREW_NAMES,
  };
  global.RailAchv = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
