/* LBJ固件伴侣 web page: Web Serial / Web Bluetooth transport, tables and map. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const state = {
    link: null,                     /* { kind: 'usb'|'ble', name, write, close } */
    connected: false,
    encrypted: true,                /* XOR key: always on VCP, probed on BLE   */
    parser: null,
    vcp: null,                      /* 0x0740 poll parser (resident firmware) */
    stock: null,                    /* K10 stock 0x02BC/0x0740 parser (BLE)   */
    proto: null,                    /* 'stock' | 'k5' | 'bits' after probing */
    stockSess: 0,                   /* session u32 sent in the last 0x02BC    */
    pushed: [],                     /* stock push keys the next poll repeats  */
    report: false,                  /* true: firmware pushes decoded pages  */
    legacy: null,                   /* bit-pipe parser while probing        */
    pollHandle: null,
    handshake: null,
    handshakeTimer: null,
    reports: 0,
    drops: 0,
    lastRssi: -128,
    lastModeByte: 2,
    lastReport: null,
    lastReportMs: 0,
    lastPollAt: 0,                  /* when the last 0x0740 was written      */
    lastSeq: null,
    lastMode: null,
    wantMode: null,                 /* mode the user asked for, unconfirmed */
    modeTries: 0,
    lastFrame: null,
    frames: 0,
    gaps: 0,
    overflows: 0,
    tab: 'lbj',
    pos: null,
    detail: { open: false, entry: null, kind: null, selected: null },
    showAll: false,
    showRawOnly: false,             /* Android default: hide raw-only cards  */
    bleConnecting: false,           /* a Web Bluetooth connect is in flight */
    pausedHidden: false,            /* BLE poll paused while page is hidden  */
    mapCtrl: null,
    mapData: null,
    lastVer: '',
    fwVer: '',                      /* Version[] from the 0x0515 handshake   */
    isK10: false,                   /* 0x0515 HardwareModel/CalibrationFormat */
    sessionTs: 0,                   /* timestamp sent in the last 0x0514      */
    pending: new Map(),             /* reply id -> {resolve,reject,timer}     */
    requestChain: Promise.resolve(),/* serialize VCP setting requests         */
    radioPageOpen: false,
    tablesDeferred: false,
    rssiHistory: [],
    lastNewLbj: 0,
    lastNewTdcs: 0,
    logImporting: false,            /* a flash log import is in flight */
    lbjStore: new RailLbj.LbjStore(),
    tdcsStore: new RailTdcs.TdcsStore(),
  };
  state.lbj = new RailLbj.LbjDecoder(state.lbjStore);
  state.tdcs = new RailTdcs.TdcsDecoder(state.tdcsStore);

  /* Receive log, same shape as the Android app's RailDebug panel.  The page
   * used to print five summary lines, so "the radio never sent it" and "the
   * wire lost a byte" looked identical. */
  const RailLogApi = globalThis.RailLog || null;
  const debugLog = RailLogApi ? RailLogApi.create() : {
    body: () => false, ingest: () => {}, note: () => {}, pollSent: () => {},
    bad: () => {}, countAddr: () => {}, clear: () => {}, entries: () => [],
    summary: () => '', addrText: () => '', dump: () => '',
    counters: { bodies: 0, records: 0, pushes: 0, polls: 0, empty: 0,
                drops: 0, pollsSent: 0, bad: 0 },
    lastBody: () => 0,
  };
  const describeLbj = (addr, bcd) => (RailLogApi
    ? RailLogApi.describeLbj(addr, bcd)
    : addr + ' ' + String(bcd || '').length + 'c');

  try {
    if (typeof localStorage !== 'undefined') {
      const p = JSON.parse(localStorage.getItem('railtnc-pos') || 'null');
      if (p && isFinite(p.lat) && isFinite(p.lon)) {
        state.pos = { lat: Number(p.lat), lon: Number(p.lon) };
      }
    }
  } catch (e) { /* no stored position */ }

  /* ---- localStorage: the decoded entries survive a page refresh ---- */
  /* v2: v1 only saved the LBJ field list and silently dropped every TDCS
   * field except trainNo/speed/route, so an old store renders as NaN. */
  const STORE_KEY = 'railtnc-store-v2';
  const WAVE_KEEP = 20;          /* waveform kept for the newest entries  */
  const ENTRY_KEEP = 600;        /* room for the 512 LBJ + 256 TNC flash log */
  let saveTimer = null;

  function packWave(w) {
    if (!w || !w.bits) return null;
    return {
      t0: w.t0, len: w.len, sync: w.sync,
      b: w.bits.map((bits) => RailProtocol.bitsToHex(bits)),
    };
  }

  function unpackWave(w) {
    if (!w || !w.b) return null;
    return {
      t0: w.t0, len: w.len, sync: w.sync,
      bits: w.b.map((h) => RailProtocol.hexToBits(h, w.len)),
    };
  }

  /* Per-card raw pages survive a reload like Android's rawPages/rawPageTimes.
   * LBJ pages are stored compactly (only what the detail panel and the
   * achievements snapshot read); TDCS raw is a plain byte array. */
  function packRawPage(p) {
    if (!p || typeof p !== 'object') return null;
    return {
      t: p.time || 0,
      a: p.addr || 0,
      f: p.func == null ? 0 : p.func,
      r: p.rssi == null ? 0 : p.rssi,
      b: String(p.bcd == null ? '' : p.bcd),
    };
  }

  function unpackRawPage(o) {
    if (!o || typeof o !== 'object') return null;
    if (typeof o.b === 'string') {
      return {
        time: Number(o.t) || 0,
        addr: Number(o.a) || 0,
        func: Number(o.f) || 0,
        rssi: Number(o.r) || 0,
        bcd: o.b,
        len: o.b.length,
      };
    }
    return o;
  }

  function packEntry(e, withWave) {
    /* Keep every decoded field, LBJ or TDCS.  A fixed key list silently lost
     * new fields whenever either decoder grew. */
    const o = {};
    for (const k of Object.keys(e)) {
      if (k === 'wave' || k === 'raw') continue;
      const v = e[k];
      if (v === undefined || typeof v === 'function') continue;
      o[k] = v;
    }
    if (Array.isArray(e.raw) && e.raw.length) {
      if (typeof e.raw[0] === 'number') o.raw = e.raw.slice();
      else {
        const pages = e.raw.map(packRawPage).filter(Boolean);
        if (pages.length) o.raw = pages;
      }
    }
    if (withWave && e.wave) o.wave = packWave(e.wave);
    return o;
  }

  function packStore(s) {
    /* LBJ entries are pushed (oldest first), TDCS unshifts (newest first);
     * sort by time so both keep the newest ENTRY_KEEP and the waveform of the
     * newest WAVE_KEEP.  raw is newest-first in both stores. */
    const ents = s.entries.slice()
      .sort((a, b) => (a.time || 0) - (b.time || 0))
      .slice(-ENTRY_KEEP);
    const eFrom = Math.max(0, ents.length - WAVE_KEEP);
    const raws = s.raw.slice(0, ENTRY_KEEP);
    return {
      nextId: s.nextId,
      entries: ents.map((e, i) => packEntry(e, i >= eFrom)),
      raw: raws.map((e, i) => packEntry(e, i < WAVE_KEEP)),
    };
  }

  function restoreStore(s, d) {
    if (!d) return;
    const items = (arr) => (arr || []).map((o) => {
      const e = {};
      for (const k of Object.keys(o)) {
        if (k === 'wave' || k === 'raw') continue;
        e[k] = o[k];
      }
      if (Array.isArray(o.raw)) {
        e.raw = typeof o.raw[0] === 'number'
          ? o.raw.slice()
          : o.raw.map(unpackRawPage).filter(Boolean);
      } else {
        e.raw = [];
      }
      e.wave = unpackWave(o.wave);
      return e;
    });
    s.entries = items(d.entries);
    s.raw = items(d.raw);
    s.nextId = d.nextId || (s.entries.length + 1);
    s.version = (s.version || 0) + 1;
  }

  function writeState() {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        v: 2,
        lbj: packStore(state.lbjStore),
        tdcs: packStore(state.tdcsStore),
      }));
    } catch (e) { /* quota or file:// */ }
  }

  function saveState() {
    if (typeof localStorage === 'undefined' || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      writeState();
    }, 800);
  }

  if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('beforeunload', writeState);
  }

  try {
    if (typeof localStorage !== 'undefined') {
      const d = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (d && d.v === 2) {
        restoreStore(state.lbjStore, d.lbj);
        restoreStore(state.tdcsStore, d.tdcs);
      }
    }
  } catch (e) { /* corrupt store: start empty */ }

  /* Older page loads kept one TDCS row per >500 ms report.  Fold them into the
   * newest row before the "new card" baseline is taken, so restored data
   * neither shows duplicates nor flashes. */
  if (state.tdcsStore.coalesce) state.tdcsStore.coalesce();
  /* Old LBJ rows predate the Android-aligned fields: migrate, fold the old
   * duplicates, then drop rows that carry nothing. */
  if (state.lbjStore.migrate) state.lbjStore.migrate();
  if (state.lbjStore.coalesce) state.lbjStore.coalesce();
  if (state.lbjStore.prune) state.lbjStore.prune();

  /* Restored entries are not "new": only a page that arrives after this load
   * flashes. */
  state.lastNewLbj = state.lbjStore.entries.reduce(
    (m, e) => Math.max(m, e.id || 0), 0);
  state.lastNewTdcs = state.tdcsStore.entries.reduce(
    (m, e) => Math.max(m, e.id || 0), 0);

  /* --------------------------- achievements (成就) ------------------------ */
  /* Engine: js/achievements.js (same data format as the Android app).  State
   * lives in localStorage under railtnc-achv-v1; the catalog and rail line
   * table are fetched from ../archive/ (online) or data/*.js (offline ZIP). */
  const AchvApi = globalThis.RailAchv || null;
  const ACHV_CAT_KEY = 'railtnc-achv-v1-def';
  const ACHV_RAIL_KEY = 'railtnc-achv-v1-rail';
  let achv = null;
  let achvTimer = null;
  let achvCategory = 'all';
  let achvRarity = 'all';
  let achvStatus = 'all';
  let achvQuery = '';
  let achvTriedTimetable = false;
  const ACHV_REC_KEY = 'railtnc-achv-records-collapsed';
  let achvRecordsCollapsed = false;
  try { achvRecordsCollapsed = localStorage.getItem(ACHV_REC_KEY) === '1'; } catch (e) { /* ignore */ }
  if (AchvApi) {
    let cachedCat = null;
    let cachedRail = null;
    try { cachedCat = JSON.parse(localStorage.getItem(ACHV_CAT_KEY) || 'null'); } catch (e) { /* ignore */ }
    try { cachedRail = JSON.parse(localStorage.getItem(ACHV_RAIL_KEY) || 'null'); } catch (e) { /* ignore */ }
    achv = AchvApi.create({
      storage: (typeof localStorage !== 'undefined') ? localStorage : null,
      storageKey: 'railtnc-achv-v1',
      catalog: cachedCat && cachedCat.text ? cachedCat.text : null,
      railLines: cachedRail && cachedRail.text ? cachedRail.text : null,
      catalogSource: cachedCat && cachedCat.text ? '缓存' : '',
      trainInfo: (no) => (globalThis.RailGeo && RailGeo.ready()) ? RailGeo.trainInfo(no) : null,
      onUnlock: (def) => {
        achvToast('🏆 解锁成就：' + def.name);
        if (state.tab === 'achv') scheduleAchvRender();
      },
      onChange: () => { if (state.tab === 'achv') scheduleAchvRender(); },
    });
    /* Fold the restored cards into the stats once (upgrade from an older
     * page without achievements); clearing records never clears this. */
    try { achv.backfill(state.lbjStore.entries, state.tdcsStore.entries); } catch (e) { /* ignore */ }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function fmtTime(ms) {
    if (!ms) return '--';
    return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });
  }

  function verdict(e) {
    if (e.err) return '<span class="bad">!</span>';
    if (e.cor) return '<span class="warn">*</span>';
    return '<span class="ok">ok</span>';
  }

  function fmtKm(m) {
    if (!m.kmValid) return '----';
    const km = Math.floor(m.kmAbs / 1000);
    const rem = m.kmAbs % 1000;
    return (m.kmNeg ? '-' : '') + 'K' + km + '+' +
           String(rem).padStart(3, '0') + (m.kmInc ? '^' : 'v');
  }

  function clsText(cls) {
    const s = cls.map((c) => (c >= 0x20 && c < 0x7F) ?
      String.fromCharCode(c) : '.').join('').trim();
    return s || '--';
  }

  function tdcsTrain(m) {
    return String(m.trainNo).padStart(7, '0');
  }

  /* Card / table train label, Android style: D + 000846 -> D846. */
  function tdcsDisplay(e) {
    if (!e) return '--';
    return RailLbj.displayTrain(clsText(e.cls), e.trainNo);
  }

  function lbjTrain(e) {
    if (!e) return '--';
    if (RailLbj.entryTrainNo) return RailLbj.entryTrainNo(e);
    return e.trainNo || '--';
  }

  function shownSpeed(e) {
    if (RailLbj.entryShownSpeed) return RailLbj.entryShownSpeed(e);
    return e.speed || '-';
  }

  function shownKm(e) {
    if (RailLbj.entryShownKm) return RailLbj.entryShownKm(e);
    return e.km || '-';
  }

  /* The timetable key is the printed series prefix + number.  A bare number
   * stays bare: 00886 must not be looked up as G886.  TDCS carries the prefix
   * in the class field, LBJ in the decoded pref field. */
  function trainKeyOf(e, kind) {
    if (!e) return '';
    let prefix = '';
    if (kind === 'tdcs') {
      prefix = clsText(e.cls).replace(/[^A-Za-z]/g, '').trim();
    } else {
      prefix = String(e.pref || '').replace(/[^A-Za-z]/g, '').trim();
    }
    const rawNo = String(e.trainNo == null ? '' : e.trainNo).trim().toUpperCase();
    const digits = rawNo.replace(/[^0-9]/g, '');
    const inNo = (/^[A-Z]*/.exec(rawNo) || [''])[0];
    return ((inNo || prefix) + digits).toUpperCase();
  }

  function tdcsLoco(m) {
    const name = RailLbj.modelName(m.locoType);
    return (name !== '--' ? name : m.locoType) + ' ' + m.locoNo;
  }

  function tdcsLocoType(e) {
    const name = RailLbj.modelName(e.locoType);
    return (name !== '--' ? name : e.locoType) + ' (' + e.locoType + ')';
  }

  function lbjType(e) {
    if (typeof RailTrainType === 'undefined') return '';
    return RailTrainType.trainType(e.pref || e.trainNo,
                                   parseInt(e.trainKey, 10));
  }

  function tdcsType(e) {
    if (typeof RailTrainType === 'undefined') return '';
    return RailTrainType.trainType(clsText(e.cls), e.trainNo);
  }

  function pageKind(e) {
    /* Card/page kind comes from the two halves (Android railFields():
     * 短报文+详情 / 详情 / 短报文).  Old restored raw pages may lack the
     * flags, so fall back to the old det/merged fields. */
    const hasShort = e.hasShort !== undefined ? !!e.hasShort
      : (!!e.merged || !e.det);
    const hasDetail = e.hasDetail !== undefined ? !!e.hasDetail
      : (!!e.det || !!e.merged);
    if (hasShort && hasDetail) return '合并';
    if (hasDetail) return '详情';
    if (hasShort) return '短块';
    return '原始';
  }

  function rawHex(raw) {
    if (!raw) return '';
    return raw.map((b) => b.toString(16).padStart(2, '0')).join(' ');
  }

  function fmtDateTime(ms) {
    if (!ms) return '--';
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  }

  function fmtT(tMs) {
    if (tMs == null) return '--';
    return (tMs / 1000).toFixed(1) + ' s';
  }

  function distanceKm(lat1, lon1, lat2, lon2) {
    const R = 6371.0088;
    const rad = Math.PI / 180;
    const dLat = (lat2 - lat1) * rad;
    const dLon = (lon2 - lon1) * rad;
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) *
      Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  function lbjDistance(e) {
    if (!state.pos || e.latDeg == null || e.lonDeg == null) return null;
    return distanceKm(state.pos.lat, state.pos.lon, e.latDeg, e.lonDeg);
  }

  function fmtDist(km) {
    if (km == null) return '--';
    if (km >= 1000) return '>999 km';
    return km.toFixed(1) + ' km';
  }

  function setPos(lat, lon) {
    state.pos = { lat, lon };
    try {
      localStorage.setItem('railtnc-pos', JSON.stringify(state.pos));
    } catch (e) { /* file:// may refuse */ }
    const btn = $('btn-geo');
    if (btn) {
      btn.textContent = '已定位';
      btn.classList.add('ok');
    }
    note('接收点已设置');
    scheduleTables();
  }

  function clearPos() {
    state.pos = null;
    try {
      localStorage.removeItem('railtnc-pos');
    } catch (e) { /* ignore */ }
    const btn = $('btn-geo');
    if (btn) {
      btn.textContent = '定位';
      btn.classList.remove('ok');
    }
    note('接收点已清除');
    scheduleTables();
  }

  function note(msg) {
    $('conn-note').textContent = msg || '';
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer && timer.unref) timer.unref();
    });
  }

  function onFrame(f) {
    state.frames++;
    state.lastFrame = f;

    /* v3: a block stream, not a burst.  `gap` (mode change, host reconnect, a
     * timed-out write) and a mode change are the only reasons to reset the
     * framers; a v2 start flag means the same thing.  A seq jump is a frame
     * the CRC rejected - also a hole. */
    if (f.start || f.gap || f.mode !== state.lastMode) {
      state.lbj.reset();
      state.tdcs.reset();
      state.lastSeq = f.seq;
      if (f.gap || f.start) state.gaps++;
    } else if (state.lastSeq !== null &&
               f.seq !== ((state.lastSeq + 1) & 0xFF)) {
      state.gaps++;
      state.lbj.reset();
      state.tdcs.reset();
    }
    state.lastMode = f.mode;
    state.lastSeq = f.seq;

    /* The legacy bit-stream mode has no per-page bodies, and logging every
     * 9.4 Hz block would flush the ring in a minute.  Only the discontinuities
     * are worth a line; the counters show the rest. */
    if (f.gap || f.start || f.ovf) {
      debugLog.note('位流 v' + f.version + ' seq ' + f.seq + ' ' +
        (f.mode ? 'TDCS' : 'LBJ') + ' rssi ' + f.rssi + ' drops ' + f.drops +
        (f.gap ? ' GAP' : '') + (f.start ? ' START' : '') +
        (f.ovf ? ' OVF' : ''));
      scheduleDebug();
    }

    if (f.ovf) {
      state.overflows++;
      state.lbj.reset();
      state.tdcs.reset();
    }

    /* The radio is the source of truth for the mode; the chip only turns
     * solid when a block that says so arrives (see modeConfirmed()). */
    if (state.wantMode !== null && f.mode === state.wantMode)
      modeConfirmed();

    const t = f.tMs >>> 0;
    if (f.mode === 0) {
      if (state.lbj.pending.size && state.lbj.lastMsgMs &&
          ((t - state.lbj.lastMsgMs) >>> 0) > 500) {
        state.lbj.commitPending();
      }
    } else if (state.tdcs.framers.some((fr) => fr.state && fr.bits > 800)) {
      /* A framer that synced on noise (or lost the carrier) never sees the
       * stream stop, so a wall-clock flush would cut the next real frame: the
       * blocks keep coming at 9.4 Hz.  The bit count is the only safe rule -
       * drop a framer that has been in state for 800 bits without completing
       * (the resident's TDCS_STALL_TICKS). */
      state.tdcs.stall();
    }

    if (f.mode === 0) state.lbj.push(f.bits, f.soft, f);
    else state.tdcs.push(f.bits, f.soft, f);

    if (f.end) {
      if (f.mode === 0) state.lbj.end();
      else state.tdcs.end();
    }

    const ver = (state.lbjStore.version || 0) + ':' +
                (state.tdcsStore.version || 0);
    if (ver !== state.lastVer) {
      state.lastVer = ver;
      scheduleTables();
      saveState();
    }

    updateStatus(f);
    scheduleRender();
  }

  /* ---- resident-firmware monitor (0x0740 poll) -------------------------
   * The radio decodes (PA4 sampler, BCH, CRC, popup); each finished page is
   * handed over as raw data: an LBJ page's address/func/BCD text or a TDCS
   * 45-byte frame.  The page parses it exactly like the popup does, so the
   * two can be compared row by row. */
  function onVcpMessage(msgType, data) {
    const waiter = state.pending.get(msgType);
    if (waiter) {
      state.pending.delete(msgType);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(data);
    }
    if (msgType === RailVcp.MSG_DEV_INFO_RESP) {
      /* REPLY_0514_t body: Version[16] then flags/challenge.  Show it so a K10
       * flash can be told apart from the K1 this page was first written for. */
      acceptVersion(data, '0x0515');
      return;
    }
    if (msgType !== RailVcp.MSG_MONITOR_RESP) return;
    handleRailBody(data, 'poll');
  }

  /* K10 stock (vendor) protocol over BLE: 0x02BD handshake, 0x0741 poll reply,
   * 0x0744 unsolicited push.  The body layout is the same as the K5 one, so
   * both paths go through handleRailBody(). */
  function onStockMessage(cmd, data) {
    if (cmd === RailK10.MSG_HANDSHAKE_RESP) {
      acceptVersion(data, '0x02BD');
      return;
    }
    if (cmd === RailK10.MSG_PUSH) {
      handleRailBody(data, 'push');
      return;
    }
    if (cmd === RailK10.MSG_MONITOR_RESP) handleRailBody(data, 'poll');
  }

  /* Version[] + HardwareModel from either handshake.  HardwareModel 2 with
   * CalibrationFormat 2 is the UV-K10 Pro; this is what tells a K10 module
   * apart from a K1 behind a K-head adapter. */
  function acceptVersion(data, idText) {
    let ver = '';
    for (let i = 0; i < 16 && i < data.length; i++) {
      const ch = data[i];
      if (!ch) break;
      ver += String.fromCharCode(ch);
    }
    state.fwVer = ver.trim();
    state.isK10 = data.length >= 20 && data[18] === 2 && data[19] === 2;
    debugLog.note('握手 ' + idText + ' “' + state.fwVer + '”' +
      (state.isK10 ? '（UV-K10 Pro）' : '') + '，时间已推送');
    scheduleDebug();
    const usb = $('chip-usb');
    if (usb && state.link) {
      usb.textContent = linkLabel() + (state.fwVer ? ' ' + state.fwVer : '');
      usb.classList.add('ok');
    }
    if (state.handshake) {
      const done = state.handshake;
      state.handshake = null;
      if (state.handshakeTimer) {
        clearTimeout(state.handshakeTimer);
        state.handshakeTimer = null;
      }
      done(true);
    }
    updateControls();
  }

  function recKey(r) {
    return r.type === 'lbj'
      ? 'l' + r.addr + ':' + r.func + ':' + r.bcd
      : 't' + Array.prototype.join.call(r.frame, ',');
  }

  function handleRailBody(data, kind) {
    if (kind !== 'push') replyArrived();

    const st = RailVcp.status(data);
    state.lastRssi = st.rssi;
    state.lastModeByte = st.mode;
    if (st.drops) state.drops += st.drops;

    const usb = $('chip-usb');
    if (usb) {
      usb.textContent = linkLabel();
      usb.classList.add('ok');
    }
    const chip = $('chip-mode');
    if (chip) {
      chip.textContent = st.mode === 0 ? 'LBJ'
        : st.mode === 1 ? 'TDCS' : '其它';
      chip.classList.remove('pending');
    }
    const rssi = $('chip-rssi');
    if (rssi) rssi.textContent = st.rssi + ' dBm';
    state.rssiHistory.push({ rssi: st.rssi, mode: st.mode === 1 ? 1 : 0 });
    if (state.rssiHistory.length > 120) state.rssiHistory.shift();
    scheduleRender();

    const all = RailVcp.records(data, st.len);
    /* A stock push leaves the record in the radio's ring, so the next 0x0740
     * poll returns it again; drop the copy the push already delivered.  The
     * keys are cleared by the first poll reply (that reply drains the ring). */
    let records = all;
    if (kind === 'push' && state.proto === 'stock') {
      for (const r of all) state.pushed.push(recKey(r));
    } else if (kind === 'poll' && state.pushed.length) {
      records = [];
      for (const r of all) {
        const at = state.pushed.indexOf(recKey(r));
        if (at >= 0) state.pushed.splice(at, 1);
        else records.push(r);
      }
      state.pushed.length = 0;
    }
    /* A K5 0x0741 that arrives while a poll is outstanding is its reply; one
     * that arrives later came from the radio's own 10 ms push tick (v5.6.19).
     * The 150 ms window is the same one the Android app uses.  A K-head bridge
     * never pushes: everything it sends answers a poll (a 152-byte reply takes
     * ~40 ms at 38400).  The stock K10 link says it outright: 0x0744 = push,
     * 0x0741 = the reply to our 0x0740. */
    const khead = state.link && state.link.dialect === 'khead';
    const push = kind === 'push' ? true
      : (khead ? false : !(Date.now() - state.lastPollAt <= 150));
    debugLog.body({
      push, cmd: kind === 'push' ? '0744' : '0741', len: st.len,
      drops: st.drops, mode: st.mode,
      rssi: st.rssi, recs: records.length,
      descs: records.map((r) => (r.type === 'lbj'
        ? describeLbj(r.addr, r.bcd)
        : 'TDCS ' + r.frame.length + 'c')),
    });
    for (const r of records) {
      if (r.type === 'lbj') debugLog.countAddr(r.addr);
      onReport(r);
    }
    scheduleDebug();
  }

  /* What the page itself carried, before it is folded into a card: a detail
   * page has no train number of its own, so the card's number must not be
   * printed here or two cards look identical in the log. */
  function lbjIngestText(r) {
    const e = RailLbj.parseMsg({
      addr: r.addr, func: r.func, bcd: r.bcd, len: r.len,
      err: 0, cor: 0, time: 0, rssi: 0, tMs: 0,
    }, { sess: '', sessValid: false, pref: '' });
    const short = e.trainKey
      ? '短 ' + e.trainKey + ' ' + e.speed + 'km/h ' + e.km
      : '';
    const detail = e.det
      ? '详 ' + (e.pref || '无前缀') + (e.reg ? ' 车号' + e.reg : '')
      : '';
    if (e.det && e.merged) return short + ' | ' + detail;
    return e.det ? detail : (short || 'raw ' + String(r.bcd || '').length + 'c');
  }

  function onReport(r) {
    state.reports++;
    state.lastReport = r;
    state.lastReportMs = Date.now();

    if (r.type === 'lbj') {
      const beforeId = state.lbjStore.nextId;
      const ent = state.lbjStore.upsert({
        addr: r.addr, func: r.func, bcd: r.bcd, len: r.len,
        err: 0, cor: 0, time: Date.now(), rssi: state.lastRssi,
        tMs: 0, wave: null,
      });
      const verdict = ent
        ? (ent.id === beforeId ? '新卡 #' : '并入 #') + ent.id +
          (ent.rawOnly ? '（仅原始码）' : '')
        : state.lbjStore.lastVerdict === 'blocked'
          ? '丢弃（军列）'
          : state.lbjStore.lastVerdict === 'addr'
            ? '不入表（非报告地址）'
            : state.lbjStore.lastVerdict === 'time'
              ? '丢弃（授时页）'
              : '丢弃';
      debugLog.ingest(lbjIngestText(r), verdict);
      if (ent && achv) {
        try {
          achv.onLbj(ent, state.lbjStore.lastPage, ent.id === beforeId,
            state.lbjStore.lastPageAdded !== false);
        } catch (e) { /* achievements must never break decoding */ }
      }
    } else if (r.type === 'tdcs') {
      const m = RailTdcs.parse(r.frame);
      if (!m) {
        debugLog.ingest('TDCS ' + r.frame.length + 'c', '丢弃（CRC/格式）');
      } else if (RailProtocol.blockedTrain(m.trainNo)) {
        debugLog.ingest('TDCS ' + tdcsTrain(m), '丢弃（军列）');
      } else {
        m.time = Date.now();
        m.rssi = state.lastRssi;
        m.tMs = 0;
        m.wave = null;
        const beforeId = state.tdcsStore.nextId;
        const ent = state.tdcsStore.upsert(m);
        state.tdcs.counters.frames++;
        debugLog.ingest(
          'TDCS ' + tdcsTrain(m) + ' ' + m.speed + 'km/h ' + fmtKm(m),
          (ent.id === beforeId ? '新卡 #' : '并入 #') + ent.id
        );
        if (ent && achv) {
          try {
            achv.onTdcs(ent, m, ent.id === beforeId,
              state.tdcsStore.lastPageAdded !== false);
          } catch (e) { /* ignore */ }
        }
      }
    }

    const ver = (state.lbjStore.version || 0) + ':' +
                (state.tdcsStore.version || 0);
    if (ver !== state.lastVer) {
      state.lastVer = ver;
      scheduleTables();
      saveState();
    }
    scheduleDebug();
  }

  function updateStatus(f) {
    const usb = $('chip-usb');
    usb.textContent = state.link ? linkLabel() : 'NO LINK';
    usb.classList.toggle('ok', !!state.link);
    const want = state.wantMode;
    const shown = want === null ? f.mode : want;
    $('chip-mode').textContent = want === null
      ? (f.mode ? 'TDCS' : 'LBJ')
      : ((want ? 'TDCS' : 'LBJ') + '…');
    $('chip-mode').classList.toggle('pending', want !== null);
    $('chip-rssi').textContent = f.rssi + ' dBm';
    state.rssiHistory.push({ rssi: f.rssi, mode: f.mode });
    if (state.rssiHistory.length > 120) state.rssiHistory.shift();
    const bl = $('btn-lbj');
    const bt = $('btn-tdcs');
    if (bl) bl.classList.toggle('primary', shown === 0);
    if (bt) bt.classList.toggle('primary', shown === 1);
  }

  function css(name, fallback) {
    try {
      const v = getComputedStyle(document.documentElement)
        .getPropertyValue(name).trim();
      return v || fallback;
    } catch (e) {
      return fallback;
    }
  }

  function drawRssi() {
    const cv = $('rssi-chart');
    if (!cv || !cv.getContext) return;
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    const w = cv.width;
    const h = cv.height;
    ctx.clearRect(0, 0, w, h);
    const hist = state.rssiHistory;
    if (!hist.length) return;
    let lo = Infinity;
    let hi = -Infinity;
    for (const p of hist) {
      if (p.rssi < lo) lo = p.rssi;
      if (p.rssi > hi) hi = p.rssi;
    }
    lo -= 2;
    hi += 2;
    if (hi - lo < 10) {
      const mid = (hi + lo) / 2;
      lo = mid - 5;
      hi = mid + 5;
    }
    lo = Math.max(-130, lo);
    hi = Math.min(-20, hi);
    const x = (i) => (i * (w - 1)) / Math.max(1, hist.length - 1);
    const y = (v) => h - 1 - ((v - lo) * (h - 2)) / (hi - lo);
    ctx.strokeStyle = css('--border', '#e5e7eb');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, h - 0.5);
    ctx.lineTo(w, h - 0.5);
    ctx.stroke();
    ctx.lineWidth = 1.5;
    for (let i = 1; i < hist.length; i++) {
      ctx.strokeStyle = hist[i].mode
        ? css('--success', '#10b981')
        : css('--accent', '#3b82f6');
      ctx.beginPath();
      ctx.moveTo(x(i - 1), y(hist[i - 1].rssi));
      ctx.lineTo(x(i), y(hist[i].rssi));
      ctx.stroke();
    }
  }

  let renderPending = false;
  function scheduleRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => {
      renderPending = false;
      drawRssi();
    });
  }

  let tablesPending = false;

  function selectionInside() {
    if (typeof window === 'undefined' || !window.getSelection) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const node = sel.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return !!(el && el.closest &&
      el.closest('#lbj-table, #tdcs-table, #lbj-raw, #tdcs-raw, ' +
                 '#lbj-detail, #tdcs-detail, #detail-fields, #detail-route, #debug'));
  }

  function scheduleTables() {
    if (tablesPending) return;
    tablesPending = true;
    requestAnimationFrame(() => {
      tablesPending = false;
      if (selectionInside()) {
        state.tablesDeferred = true;
        note('有新数据，清除选择后刷新');
        return;
      }
      state.tablesDeferred = false;
      note(state.connected ? '已连接，等待电台数据...' : '');
      renderTables();
    });
  }

  function render() {
    renderTables();
    drawRssi();
  }

  function renderTables() {
    renderLbj();
    renderTdcs();
    renderRaw();
    renderDebug();
    if (state.detail.open && state.detail.kind === 'lbj' &&
        state.mapCtrl && globalThis.RailGeo && RailGeo.ready()) {
      state.mapCtrl.setData(mapTracks(), state.pos);
    }
  }

  function renderLbj() {
    const all = state.lbjStore.entries.slice().sort((a, b) => b.time - a.time);
    const rows = state.showRawOnly ? all : all.filter((e) => !e.rawOnly);
    const showDist = !!state.pos;
    const th = $('lbj-th-dist');
    if (th) th.hidden = !showDist;
    const tb = document.querySelector('#lbj-table tbody');
    tb.textContent = '';
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="' + (showDist ? 13 : 12) +
        '" class="empty">' + (all.length ? '暂无完整记录（可勾选“显示原始码”）' :
        '等待 LBJ 数据...') + '</td></tr>';
    }
    let newest = state.lastNewLbj;
    for (const e of rows) {
      const tr = document.createElement('tr');
      if (e.id > state.lastNewLbj) tr.className = 'flash';
      if (e.id > newest) newest = e.id;
      tr.innerHTML =
        `<td>${fmtTime(e.time)}</td>` +
        `<td>${esc(lbjType(e))}</td>` +
        `<td class="num">${esc(lbjTrain(e))}</td>` +
        `<td>${esc(e.dir || '--')}</td>` +
        `<td class="num">${esc(shownSpeed(e))}</td>` +
        `<td class="num">${esc(shownKm(e))}</td>` +
        `<td>${esc(e.model || '--')}${e.modelCode == null ? '' : ' (' + e.modelCode + ')'}</td>` +
        `<td class="num">${esc(e.reg || '--')}</td>` +
        `<td>${esc(e.route || '--')}</td>` +
        (showDist ? `<td class="num">${fmtDist(lbjDistance(e))}</td>` : '') +
        `<td class="num">${e.addr}</td>` +
        `<td>${verdict(e)}</td>` +
        `<td class="num">${e.rssi} dBm</td>`;
      tr.addEventListener('click', () => showLbjDetail(e));
      tb.appendChild(tr);
    }
    renderLbjCards(rows, all.length);
    state.lastNewLbj = newest;
  }

  /* Mobile card list: the same entries as the desktop table, laid out like
   * the Android app's cards.  CSS decides which of the two is visible. */
  function renderLbjCards(rows, total) {
    const box = $('lbj-cards');
    if (!box) return;
    box.textContent = '';
    if (!rows.length) {
      const d = document.createElement('div');
      d.className = 'rc-empty';
      d.textContent = total ? '暂无完整记录（可勾选“显示原始码”）' : '等待 LBJ 数据...';
      box.appendChild(d);
      return;
    }
    for (const e of rows) {
      const card = document.createElement('div');
      card.className = 'rec-card' + (e.id > state.lastNewLbj ? ' flash' : '');
      const type = lbjType(e);
      const model = (e.model && e.model !== '--')
        ? e.model + (e.modelCode == null ? '' : ' (' + e.modelCode + ')')
        : '--';
      card.innerHTML =
        `<div class="rc-top">` +
          `<span class="rc-train">${esc(lbjTrain(e))}</span>` +
          `<span class="rc-dir">${esc(e.dir || '--')}</span>` +
          (type ? `<span class="rc-type">${esc(type)}</span>` : '') +
          `<span class="rc-time mono">${fmtTime(e.time)}</span>` +
        `</div>` +
        `<div class="rc-mid">` +
          `<span><b>${esc(shownSpeed(e))}</b> km/h</span>` +
          `<span>${esc(shownKm(e))}</span>` +
          `<span>${esc(model)}</span>` +
          `<span class="mono">${esc(e.reg || '--')}</span>` +
          (e.route ? `<span>${esc(e.route)}</span>` : '') +
        `</div>` +
        `<div class="rc-bot mono">` +
          `<span>${e.addr}</span>` +
          `<span>${e.rssi} dBm</span>` +
          (state.pos ? `<span>${esc(fmtDist(lbjDistance(e)))}</span>` : '') +
          `<span>${pageKind(e)}${e.hits > 1 ? ' ×' + e.hits : ''}</span>` +
          (e.err ? '<span class="bad">!</span>' : (e.cor ? '<span class="warn">*</span>' : '')) +
        `</div>`;
      card.addEventListener('click', () => showLbjDetail(e));
      box.appendChild(card);
    }
  }

  /* Every page that was folded into this card, oldest first, each with the
   * moment the page arrived.  A 65-character merged page is split into its
   * short (15) and detail (50) halves, both sharing the page's timestamp, the
   * same way the Android card and the radio's own history show it. */
  function rawPagesHtml(rows, kind) {
    const list = (rows || []).slice()
      .sort((a, b) => (a.time || 0) - (b.time || 0));
    if (!list.length) return '';
    let html = '<div class="detail-raw"><h4>原始报文 <span class="muted">' +
      list.length + ' 页</span></h4>';
    for (const p of list) {
      if (kind === 'tdcs') {
        html += '<div class="raw-page">' +
          '<span class="rp-time mono">' + fmtTime(p.time) + '</span>' +
          '<span class="rp-meta mono">' + p.speed + 'km/h ' +
            esc(fmtKm(p)) + '</span>' +
          '<span class="rp-code mono">' + rawHex(p.raw) + '</span>' +
          '</div>';
        continue;
      }
      const s = String(p.bcd || '');
      const parts = s.length >= 65
        ? [s.slice(0, 15), s.slice(s.length - 50)]
        : [s];
      parts.forEach((part, i) => {
        html += '<div class="raw-page">' +
          '<span class="rp-time mono">' + (i === 0 ? fmtTime(p.time) : '') +
            '</span>' +
          '<span class="rp-meta mono">' + p.addr + ' ' + s.length + 'c' +
            '</span>' +
          '<span class="rp-code mono">' + esc(part) + '</span>' +
          '</div>';
      });
    }
    return html + '</div>';
  }

  function lbjFieldsHtml(e) {
    const borrow = !e.trainKey && e.sessTrainKey ? '（借用上一短页，仅显示）' : '';
    return `<h3>${esc(lbjTrain(e))} ${esc(e.dir || '')} ${esc(lbjType(e))}</h3>` +
      '<dl>' +
      `<dt>车次</dt><dd>${esc(lbjTrain(e))}${borrow}</dd>` +
      `<dt>类型</dt><dd>${esc(lbjType(e) || '--')}</dd>` +
      `<dt>页</dt><dd>${pageKind(e)}${e.hits > 1 ? ' · ×' + e.hits : ''}</dd>` +
      `<dt>地址</dt><dd>${e.addr} · func ${e.func} · ${verdict(e)}</dd>` +
      `<dt>速度</dt><dd>${esc(shownSpeed(e))} km/h</dd>` +
      `<dt>公里标</dt><dd>${esc(shownKm(e))}</dd>` +
      `<dt>车型</dt><dd>${esc(e.model || '--')} (${e.modelCode == null ? '--' : e.modelCode})</dd>` +
      `<dt>车号</dt><dd>${esc(e.reg || '--')}</dd>` +
      `<dt>线路</dt><dd>${esc(e.route || '--')}</dd>` +
      `<dt>坐标</dt><dd>${esc(e.lon || '--')} ${esc(e.lat || '--')}</dd>` +
      `<dt>距离</dt><dd>${fmtDist(lbjDistance(e))}</dd>` +
      `<dt>RSSI</dt><dd>${e.rssi} dBm</dd>` +
      `<dt>原始 BCD</dt><dd class="mono">${esc(e.bcd || '')}</dd>` +
      `<dt>时间</dt><dd>${fmtDateTime(e.time)}</dd>` +
      `<dt>T+</dt><dd>${fmtT(e.tMs)}</dd>` +
      '</dl>' +
      rawPagesHtml(e.raw, 'lbj');
  }

  function showLbjDetail(e) {
    openDetail(e, 'lbj');
  }

  function renderTdcs() {
    const rows = state.tdcsStore.entries.slice().sort((a, b) => b.time - a.time);
    const tb = document.querySelector('#tdcs-table tbody');
    tb.textContent = '';
    if (!rows.length) {
      tb.innerHTML = '<tr><td colspan="22" class="empty">等待 TDCS 数据...</td></tr>';
    }
    let newest = state.lastNewTdcs;
    for (const e of rows) {
      const tr = document.createElement('tr');
      if (e.id > state.lastNewTdcs) tr.className = 'flash';
      if (e.id > newest) newest = e.id;
      tr.innerHTML =
        `<td>${fmtTime(e.time)}</td>` +
        `<td>${esc(tdcsType(e))}</td>` +
        `<td>${esc(clsText(e.cls))}</td>` +
        `<td class="num">${esc(tdcsDisplay(e))}</td>` +
        `<td>${esc(RailTdcs.sigName(e.sig))}</td>` +
        `<td>${esc(RailTdcs.sigTypeName(e.sigType))}</td>` +
        `<td>${esc(RailTdcs.crewName(e.crew))}</td>` +
        `<td>${esc(tdcsLocoType(e))}</td>` +
        `<td class="num">${e.locoExt}</td>` +
        `<td class="num">${e.locoNo}</td>` +
        `<td class="num">${esc(fmtKm(e))}</td>` +
        `<td class="num">${e.speed} km/h</td>` +
        `<td class="num">${e.weight} t</td>` +
        `<td class="num">${(e.length10 / 10).toFixed(1)}</td>` +
        `<td class="num">${e.cars}</td>` +
        `<td class="num">${e.station}</td>` +
        `<td class="num">${e.stationExt}</td>` +
        `<td class="num">${e.section}</td>` +
        `<td class="num">${e.route}</td>` +
        `<td class="num">${e.driver}</td>` +
        `<td class="num">${e.driverExt}</td>` +
        `<td class="num">${e.rssi} dBm</td>`;
      tr.addEventListener('click', () => showTdcsDetail(e));
      tb.appendChild(tr);
    }
    renderTdcsCards(rows);
    state.lastNewTdcs = newest;
  }

  function renderTdcsCards(rows) {
    const box = $('tdcs-cards');
    if (!box) return;
    box.textContent = '';
    if (!rows.length) {
      const d = document.createElement('div');
      d.className = 'rc-empty';
      d.textContent = '等待 TDCS 数据...';
      box.appendChild(d);
      return;
    }
    for (const e of rows) {
      const card = document.createElement('div');
      card.className = 'rec-card' + (e.id > state.lastNewTdcs ? ' flash' : '');
      const type = tdcsType(e);
      card.innerHTML =
        `<div class="rc-top">` +
          `<span class="rc-train">${esc(tdcsDisplay(e))}</span>` +
          (type ? `<span class="rc-type">${esc(type)}</span>` : '') +
          `<span class="rc-time mono">${fmtTime(e.time)}</span>` +
        `</div>` +
        `<div class="rc-mid">` +
          `<span><b>${e.speed}</b> km/h</span>` +
          `<span>${esc(fmtKm(e))}</span>` +
          `<span>${esc(tdcsLoco(e))}</span>` +
          `<span>${esc(RailTdcs.sigName(e.sig))}</span>` +
        `</div>` +
        `<div class="rc-bot mono">` +
          `<span>${e.cars} 辆</span>` +
          `<span>${e.weight} t</span>` +
          `<span>${e.rssi} dBm</span>` +
          `<span>×${e.hits || 1}</span>` +
        `</div>`;
      card.addEventListener('click', () => showTdcsDetail(e));
      box.appendChild(card);
    }
  }

  function tdcsFieldsHtml(e) {
    return `<h3>${esc(tdcsDisplay(e))} ${esc(tdcsType(e) || '--')} ${esc(RailTdcs.sigName(e.sig))}</h3>` +
      '<dl>' +
      `<dt>类型</dt><dd>${esc(tdcsType(e) || '--')}</dd>` +
      `<dt>车次</dt><dd>${esc(tdcsDisplay(e))}（${tdcsTrain(e)}）</dd>` +
      `<dt>信号</dt><dd>${esc(RailTdcs.sigName(e.sig))} / ${esc(RailTdcs.sigTypeName(e.sigType))}</dd>` +
      `<dt>本补</dt><dd>${esc(RailTdcs.crewName(e.crew))}</dd>` +
      `<dt>车次种类</dt><dd>${esc(clsText(e.cls))}</dd>` +
      `<dt>机车</dt><dd>${esc(tdcsLocoType(e))} / ${e.locoNo} / ext ${e.locoExt}</dd>` +
      `<dt>公里标</dt><dd>${esc(fmtKm(e))}</dd>` +
      `<dt>速度</dt><dd>${e.speed} km/h</dd>` +
      `<dt>总重</dt><dd>${e.weight} t</dd>` +
      `<dt>计长</dt><dd>${(e.length10 / 10).toFixed(1)}</dd>` +
      `<dt>辆数</dt><dd>${e.cars}</dd>` +
      `<dt>车站号</dt><dd>${e.station} / ext ${e.stationExt}</dd>` +
      `<dt>区段号</dt><dd>${e.section}</dd>` +
      `<dt>实际交路</dt><dd>${e.route}</dd>` +
      `<dt>司机号</dt><dd>${e.driver} / ext ${e.driverExt}</dd>` +
      `<dt>状态</dt><dd>${e.test ? 'TEST' : 'ok'} / CRC ${e.crcOk ? 'ok' : 'bad'}</dd>` +
      `<dt>RSSI</dt><dd>${e.rssi} dBm</dd>` +
      `<dt>原始帧</dt><dd class="mono">${rawHex(e.raw)}</dd>` +
      `<dt>时间</dt><dd>${fmtDateTime(e.time)}</dd>` +
      `<dt>T+</dt><dd>${fmtT(e.tMs)}</dd>` +
      '</dl>' +
      rawPagesHtml(state.tdcsStore.raw
        .filter((x) => x.trainNo === e.trainNo)
        .slice(0, 20), 'tdcs');
  }

  function showTdcsDetail(e) {
    openDetail(e, 'tdcs');
  }

  /* ---- three-column detail dialog ------------------------------------- */

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => reject(new Error('数据加载失败'));
      const head = document.head || document.documentElement || document.body;
      if (head && head.appendChild) head.appendChild(s);
      else resolve();
    });
  }

  /* Online timetable tables: fetch with byte progress, then run the script
   * from a Blob URL.  file:// keeps the plain <script> path (no XHR). */
  function loadTimetableScript(src, onProgress) {
    return new Promise((resolve, reject) => {
      if (!globalThis.XMLHttpRequest || globalThis.location.protocol === 'file:') {
        loadScript(src).then(resolve, reject);
        return;
      }
      const xhr = new XMLHttpRequest();
      xhr.open('GET', src, true);
      xhr.onprogress = (ev) => {
        if (!onProgress) return;
        const guess = src.indexOf('routes.js') >= 0 ? 11000000 : 1100000;
        const total = ev.lengthComputable && ev.total > 0 ? ev.total : guess;
        onProgress(Math.min(0.99, ev.loaded / total));
      };
      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) {
          reject(new Error('HTTP ' + xhr.status));
          return;
        }
        const blob = new Blob([xhr.responseText], { type: 'text/javascript' });
        const url = URL.createObjectURL(blob);
        loadScript(url).then(() => {
          URL.revokeObjectURL(url);
          resolve();
        }, (e) => {
          URL.revokeObjectURL(url);
          reject(e);
        });
      };
      xhr.onerror = () => reject(new Error('数据加载失败'));
      xhr.send();
    });
  }

  function ensureMapData(onProgress) {
    if (state.mapData && !onProgress) return state.mapData;
    if (state.mapData && onProgress) {
      return state.mapData.then(() => onProgress(1));
    }
    state.mapData = (async () => {
      if (globalThis.RailGeo && RailGeo.ready()) {
        if (onProgress) onProgress(1);
        return;
      }
      /* Offline build: the tables ship inside the ZIP, nothing is fetched from
       * the network.  They are plain `window.ROUTE_DATA = {...}` scripts, so a
       * <script> tag works from file:// where fetch()/XHR would be blocked.
       * The online single-file build sets RAILTNC_DATA_BASE to the timetable
       * host, because a lone HTML file cannot carry the ~9.5 MB tables. */
      const base = globalThis.RAILTNC_DATA_BASE || 'data/';
      if (globalThis.RAILTNC_DATA_BASE) {
        await loadTimetableScript(base + 'routes.js', (p) => onProgress && onProgress(p * 0.9));
        await loadTimetableScript(base + 'meta.js', (p) => onProgress && onProgress(0.9 + p * 0.1));
      } else {
        if (onProgress) onProgress(0.2);
        await loadScript(base + 'routes.js');
        if (onProgress) onProgress(0.8);
        try { await loadScript(base + 'meta.js'); }
        catch (e) { /* the route table alone is enough */ }
        if (onProgress) onProgress(1);
      }
    })().catch((e) => {
      state.mapData = null;
      throw e;
    });
    return state.mapData;
  }

  function parseKm(s) {
    const m = /K(\d+)\+(\d+)/.exec(String(s == null ? '' : s));
    return m ? Number(m[1]) * 1000 + Number(m[2]) : null;
  }

  function renderRouteColumn(no) {
    const e = state.detail.entry;
    const lbj = state.detail.kind === 'lbj';
    const entryKm = e ? (lbj ? shownKm(e) : e.km) : '';
    const entrySpeed = e ? (lbj ? shownSpeed(e) : e.speed) : '';
    const key = String(no || state.detail.selected ||
                        (e && (lbj ? lbjTrain(e) : tdcsDisplay(e))) || '');
    const info = globalThis.RailGeo ? RailGeo.trainInfo(key) : null;
    let html;
    if (!info) {
      html = `<h3 class="route-head">${esc(key || '--')}</h3>` +
        '<div class="route-sub">未找到经由，只显示收到的信息</div>' +
        '<dl>' +
        `<dt>类型</dt><dd>${esc(lbjType(e) || '--')}</dd>` +
        `<dt>线路</dt><dd>${esc((e && e.route) || '--')}</dd>` +
        `<dt>公里标</dt><dd>${esc(entryKm || '--')}</dd>` +
        `<dt>速度</dt><dd>${esc(entrySpeed || '--')} km/h</dd>` +
        `<dt>时间</dt><dd>${fmtDateTime(e && e.time)}</dd>` +
        '</dl>';
    } else {
      const km = parseKm(entryKm);
      let here = -1;
      if (km != null) {
        let best = Infinity;
        info.stations.forEach((s, i) => {
          const d = Math.abs((s.km || 0) - km);
          if (d < best) { best = d; here = i; }
        });
        if (best > 50000) here = -1;
      }
      let rows = '';
      info.stations.forEach((s, i) => {
        rows += `<tr class="${i === here ? 'here' : ''}">` +
          `<td class="num">${i + 1}</td>` +
          `<td>${esc(s.name || '--')}</td>` +
          `<td class="mono">${RailGeo.fmtMin(s.arr)} / ${RailGeo.fmtMin(s.dep)}</td>` +
          `<td class="num">${s.km}</td>` +
          `<td>${esc(String(s.line).split('/')[0])}</td></tr>`;
      });
      const meta = info.meta || [];
      const chips = [];
      if (meta[0]) chips.push('车型 ' + esc(meta[0]));
      if (meta[3]) chips.push('担当 ' + esc(meta[3]));
      if (info.variants > 1) chips.push(info.variants + ' 个运行区段');
      html = `<h3 class="route-head">${esc(info.no)} · ` +
        `${esc(info.from || '--')} → ${esc(info.to || '--')}</h3>` +
        `<div class="route-sub">${info.km} km · ${info.stations.length} 站` +
        `${chips.length ? '<br>' + chips.map((c) =>
          '<span class="chip route-line">' + c + '</span>').join('') : ''}</div>` +
        '<table class="route-table"><thead><tr>' +
        '<th>#</th><th>站</th><th>到 / 发</th><th>km</th><th>线路</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table>';
    }
    $('detail-route').innerHTML = html;
  }

  function onMapSelect(no) {
    state.detail.selected = String(no);
    renderRouteColumn(no);
    if (!state.showAll && state.mapCtrl && state.detail.open &&
        state.detail.kind === 'lbj') {
      state.mapCtrl.setData(mapTracks(), state.pos);
    }
  }

  /* By default the map shows only the train whose row was clicked.  The
   * checkbox in the detail header opts into all reported trains. */
  function mapTracks() {
    const all = globalThis.RailGeo ? RailGeo.fixTracks(state.lbjStore.raw) : [];
    if (state.showAll) return all;
    return all.filter((t) => t.no === String(state.detail.selected || ''));
  }

  function openDetail(e, kind) {
    if (!e) return;
    state.detail.open = true;
    state.detail.entry = e;
    state.detail.kind = kind;
    state.detail.selected = trainKeyOf(e, kind);
    const title = kind === 'lbj'
      ? `${lbjTrain(e)} ${e.dir || ''} ${lbjType(e)}`
      : `${tdcsDisplay(e)} ${tdcsType(e) || ''}`;
    $('detail-title').textContent = title.trim();
    $('detail-fields').innerHTML = kind === 'lbj'
      ? lbjFieldsHtml(e) : tdcsFieldsHtml(e);
    $('detail-panel').classList.remove('hidden');
    document.body.classList.add('detail-open');
    renderRouteColumn();

    if (kind !== 'lbj') {
      if (state.mapCtrl) state.mapCtrl.show(false);
      $('map-status').textContent = '该记录无经纬度';
      return;
    }
    $('map-status').textContent = '数据加载中…';
    ensureMapData().then(() => {
      if (!state.detail.open || state.detail.kind !== 'lbj') return;
      if (state.mapCtrl) {
        state.mapCtrl.setData(mapTracks(), state.pos);
        state.mapCtrl.show(true);
      }
    }).catch(() => {
      if (state.detail.open) $('map-status').textContent = '数据加载失败';
    });
  }

  function closeDetail() {
    state.detail.open = false;
    state.detail.entry = null;
    $('detail-panel').classList.add('hidden');
    document.body.classList.remove('detail-open');
    if (state.mapCtrl) state.mapCtrl.show(false);
  }

  function renderRaw() {
    renderLbjRaw();
    renderTdcsRaw();
  }

  /* Three slicer traces over the page's window: per pixel column the min/max
   * bit level is filled, so a toggle shows as a band.  The red line is the
   * POCSAG sync (LBJ) or the TDCS sync at the window start. */
  function drawWave(cv, wave) {
    const ctx = cv.getContext && cv.getContext('2d');
    if (!ctx || !wave || !wave.bits || !wave.len) return;
    const w = cv.width;
    const h = cv.height;
    const n = wave.len;
    ctx.clearRect(0, 0, w, h);
    const bandH = Math.floor(h / 3);
    const colors = [css('--accent', '#3b82f6'), css('--text', '#111827'),
                    css('--success', '#10b981')];
    for (let s = 0; s < 3; s++) {
      const bits = wave.bits[s];
      if (!bits) continue;
      const base = s * bandH + bandH - 2;
      ctx.fillStyle = colors[s];
      for (let x = 0; x < w; x++) {
        const i0 = Math.floor((x * n) / w);
        const i1 = Math.max(i0 + 1, Math.floor(((x + 1) * n) / w));
        let lo = 1;
        let hi = 0;
        for (let i = i0; i < i1 && i < n; i++) {
          const v = bits[i] ? 1 : 0;
          if (v < lo) lo = v;
          if (v > hi) hi = v;
        }
        const yTop = base - 1 - hi * (bandH - 3);
        const yBot = base - 1 - lo * (bandH - 3);
        ctx.fillRect(x, yTop, 1, Math.max(1, yBot - yTop + 1));
      }
    }
    if (wave.sync != null && wave.sync >= 0) {
      const x = Math.floor((wave.sync * w) / n);
      ctx.strokeStyle = css('--danger', '#ef4444');
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, h);
      ctx.stroke();
    }
  }

  function paintWaves(box, rows) {
    if (!box.querySelectorAll) return;
    const cvs = box.querySelectorAll('canvas.wave');
    for (let k = 0; k < cvs.length; k++) {
      const cv = cvs[k];
      const idx = cv.dataset && cv.dataset.i != null ? Number(cv.dataset.i) : k;
      const e = rows[idx];
      if (e && e.wave) drawWave(cv, e.wave);
    }
  }

  function waveHtml(e, i) {
    if (!e.wave || !e.wave.len) return '';
    return `<canvas class="wave" width="200" height="36" data-i="${i}"></canvas>` +
      `<div class="wave-note">三路 slicer 位流 · 同步线 · ` +
      `${(e.wave.len / 1200).toFixed(1)} s</div>`;
  }

  function renderLbjRaw() {
    const box = $('lbj-raw');
    const rows = state.lbjStore.raw.slice(0, 80);
    if (!rows.length) {
      box.innerHTML = '<div class="empty">暂无 LBJ 原始页</div>';
      return;
    }
    box.innerHTML = rows.map((e, i) =>
      `<div class="raw-item">` +
      `<div class="raw-head">` +
      `<span class="mono">${fmtDateTime(e.time)}</span>` +
      `<span class="mono">T+${fmtT(e.tMs)}</span>` +
      `<span>${esc(lbjType(e) || '--')}</span>` +
      `<span class="mono">${esc(e.trainNo || '--')} ${esc(e.dir || '')}</span>` +
      `</div>` +
      `<div class="raw-fields">` +
      `<span>速度 ${esc(e.speed || '-')}</span>` +
      `<span>公里标 ${esc(e.km || '-')}</span>` +
      `<span>车型 ${esc(e.model || '--')}(${e.modelCode == null ? '--' : e.modelCode})</span>` +
      `<span>车号 ${esc(e.reg || '--')}</span>` +
      `<span>线路 ${esc(e.route || '--')}</span>` +
      `<span>经度 ${esc(e.lon || '--')}</span>` +
      `<span>纬度 ${esc(e.lat || '--')}</span>` +
      `<span>距离 ${fmtDist(lbjDistance(e))}</span>` +
      `<span>地址 ${e.addr} func ${e.func} ${pageKind(e)}</span>` +
      `<span>BCH ${verdict(e)}</span>` +
      `<span>RSSI ${e.rssi} dBm</span>` +
      `</div>` +
      `<div class="mono raw-code">${esc(e.bcd || '')}</div>` +
      waveHtml(e, i) +
      `</div>`).join('');
    paintWaves(box, rows);
  }

  function renderTdcsRaw() {
    const box = $('tdcs-raw');
    const rows = state.tdcsStore.raw.slice(0, 80);
    if (!rows.length) {
      box.innerHTML = '<div class="empty">暂无 TDCS 原始帧</div>';
      return;
    }
    box.innerHTML = rows.map((e, i) =>
      `<div class="raw-item">` +
      `<div class="raw-head">` +
      `<span class="mono">${fmtDateTime(e.time)}</span>` +
      `<span class="mono">T+${fmtT(e.tMs)}</span>` +
      `<span>${esc(tdcsType(e) || '--')}</span>` +
      `<span class="mono">${tdcsTrain(e)}</span>` +
      `</div>` +
      `<div class="raw-fields">` +
      `<span>信号 ${esc(RailTdcs.sigName(e.sig))}/${esc(RailTdcs.sigTypeName(e.sigType))}</span>` +
      `<span>本补 ${esc(RailTdcs.crewName(e.crew))}</span>` +
      `<span>车次种类 ${esc(clsText(e.cls))}</span>` +
      `<span>机车 ${esc(tdcsLocoType(e))} ${e.locoNo} ext ${e.locoExt}</span>` +
      `<span>公里标 ${esc(fmtKm(e))}</span>` +
      `<span>速度 ${e.speed} km/h</span>` +
      `<span>总重 ${e.weight} t</span>` +
      `<span>计长 ${(e.length10 / 10).toFixed(1)}</span>` +
      `<span>辆数 ${e.cars}</span>` +
      `<span>车站 ${e.station}/${e.stationExt}</span>` +
      `<span>区段 ${e.section}</span>` +
      `<span>交路 ${e.route}</span>` +
      `<span>司机 ${e.driver}/${e.driverExt}</span>` +
      `<span>状态 ${e.test ? 'TEST' : 'ok'} CRC ${e.crcOk ? 'ok' : 'bad'}</span>` +
      `<span>RSSI ${e.rssi} dBm</span>` +
      `</div>` +
      `<div class="mono raw-code">${rawHex(e.raw)}</div>` +
      waveHtml(e, i) +
      `</div>`).join('');
    paintWaves(box, rows);
  }

  let debugPending = false;

  /* The log updates on its own: an empty poll reply changes the counters but
   * not a store version, so renderTables() would never run for it. */
  function scheduleDebug() {
    if (debugPending) return;
    debugPending = true;
    const raf = globalThis.requestAnimationFrame;
    if (raf) raf(() => { debugPending = false; renderDebug(); });
    else setTimeout(() => { debugPending = false; renderDebug(); }, 50);
  }

  /* A selection inside the log is being read or copied: leave the DOM alone
   * until it is cleared, like scheduleTables() does for the tables. */
  function debugSelected() {
    if (typeof window === 'undefined' || !window.getSelection) return false;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    const node = sel.anchorNode;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return !!(el && el.closest && el.closest('#debug'));
  }

  function renderDebug() {
    const box = $('debug');
    if (!box) return;
    const c = debugLog.counters;
    const last = debugLog.lastBody();
    let text = '收 ' + c.bodies + '(推' + c.pushes + '/轮' + c.polls + ')' +
      ' · 丢 ' + c.drops + ' · 已发 ' + c.pollsSent + ' · 坏帧 ' + c.bad +
      ' · 最后 ' + (last ? fmtTime(last) : '--');
    if (!state.report && state.frames > 0) {
      text += ' · 位流 ' + state.frames + ' 帧 · 间隙 ' + state.gaps +
        ' · 溢出 ' + state.overflows;
    }
    const sum = $('debug-summary');
    if (sum) sum.textContent = text;
    if (debugSelected()) return;

    const rows = debugLog.entries();
    const nearBottom =
      box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    if (!rows.length) {
      box.innerHTML = '<div class="ln ln-empty">暂无数据。连接后这里会出现每一帧 ' +
        '0x0741 和每条记录的判定结果。</div>';
      return;
    }
    const stamp = RailLogApi ? RailLogApi.clock : fmtTime;
    box.innerHTML = rows.map((l) =>
      '<div class="ln ln-' + l.tag + '">' +
      '<span class="ln-t">' + stamp(l.t) + '</span>' +
      '<span class="ln-tag">' + l.tag + '</span>' +
      '<span class="ln-text">' + esc(l.text) + '</span>' +
      '</div>').join('');
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  function updateControls() {
    const on = state.connected;
    /* The LBJ/TDCS buttons write the overlay app's "RT" command; a resident
     * firmware (K5 or the K10 stock protocol) only reports, the channel is
     * chosen on the radio. */
    const modeOk = on && state.proto !== 'stock';
    for (const id of ['btn-lbj', 'btn-tdcs']) {
      const el = $(id);
      if (el) el.disabled = !modeOk;
    }
    const rs = $('btn-radio-settings');
    if (rs) {
      rs.disabled = !on || state.proto === 'stock';
      rs.title = state.proto === 'stock'
        ? 'K10 蓝牙只走原厂协议，本页的频道/设置编辑器需要 USB-C 连接'
        : '电台设置 / 信道编辑';
    }
    /* The two flash logs live in the resident firmware and are read with
     * 0x0738; the stock K10 protocol and the bit-pipe app do not answer it. */
    const logOk = on && state.proto === 'k5' && !state.logImporting;
    for (const id of ['btn-import-lbj-log', 'btn-import-tnc-log']) {
      const el = $(id);
      if (el) el.disabled = !logOk;
    }
  }

  async function sendCommand(cmd, arg) {
    if (!state.link) return;
    try {
      await state.link.write(new Uint8Array([0x52, 0x54, cmd, arg]));
    } catch (e) { /* the radio is gone; polling stops on disconnect */ }
  }

  /* ---- mode request, acknowledged by the radio ----
   * Clicking a mode only states a wish: the chip shows "TDCS…" until a data
   * block that says mode=TDCS actually arrives, and the command is repeated
   * every 500 ms (four tries) because the radio's command reader polls in its
   * 100 ms housekeeping slot.  Without this the page used to show the new mode
   * even when the radio never heard the command. */
  let modeTimer = null;

  function modeConfirmed() {
    if (modeTimer) {
      clearTimeout(modeTimer);
      modeTimer = null;
    }
    if (state.wantMode !== null) note('电台已切换到 ' + (state.wantMode ? 'TDCS' : 'LBJ'));
    state.wantMode = null;
    state.modeTries = 0;
    /* onFrame() calls updateStatus() with this same block right after, so the
     * chip turns solid there without a second RSSI sample. */
  }

  function modeSend() {
    if (state.wantMode === null) return;
    state.modeTries++;
    sendCommand(1, state.wantMode);
    if (state.modeTries >= 4) {
      note('电台没有确认切换，请检查连接');
      state.wantMode = null;
      state.modeTries = 0;
      if (state.lastFrame) updateStatus(state.lastFrame);
      return;
    }
    modeTimer = setTimeout(modeSend, 500);
    if (modeTimer && modeTimer.unref) modeTimer.unref();
  }

  function requestMode(m) {
    if (!state.connected) {
      note('先连接电台');
      return;
    }
    state.wantMode = m;
    state.modeTries = 0;
    if (modeTimer) clearTimeout(modeTimer);
    modeTimer = null;
    if (state.lastFrame) updateStatus(state.lastFrame);
    modeSend();
  }

  async function sendBytes(bytes) {
    if (!state.link) return;
    await state.link.write(bytes);
  }

  /* One request/reply exchange on the VCP command channel.  The radio answers
   * 0x051B with 0x051C, 0x051D with 0x051E, 0x073x with 0x073x+1; a request is
   * serialized because the firmware has one command buffer per port. */
  function vcpRequest(sendType, payload, replyType, timeoutMs) {
    const run = () => new Promise((resolve, reject) => {
      if (!state.link) {
        reject(new Error('未连接电台'));
        return;
      }
      if (state.pending.has(replyType)) {
        reject(new Error('上一条命令还没结束'));
        return;
      }
      const timer = setTimeout(() => {
        if (state.pending.get(replyType) === entry) state.pending.delete(replyType);
        reject(new Error('电台没有回复'));
      }, timeoutMs || 2000);
      const entry = {
        timer,
        resolve: (data) => { clearTimeout(timer); resolve(data); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
      state.pending.set(replyType, entry);
      sendBytes(RailVcp.makePacket(sendType, payload, state.encrypted))
        .catch((error) => {
          if (state.pending.get(replyType) === entry) state.pending.delete(replyType);
          entry.reject(error);
        });
    });
    const next = state.requestChain.then(run, run);
    state.requestChain = next.catch(() => {});
    return next;
  }

  /* Fresh 0x0514 session; the timestamp is what 0x051B/0x051D and 0x073x
   * authenticate with.  Returns the Version[] text. */
  async function beginRadioSession() {
    if (!state.link) throw new Error('未连接电台');
    const ts = (Math.floor(Date.now() / 1000) >>> 0);
    const data = await vcpRequest(RailVcp.MSG_DEV_INFO,
      RailVcp.devInfoData(ts), RailVcp.MSG_DEV_INFO_RESP, 1800);
    state.sessionTs = ts;
    let ver = '';
    for (let i = 0; i < 16 && i < data.length; i++) {
      if (!data[i]) break;
      ver += String.fromCharCode(data[i]);
    }
    state.fwVer = ver.trim();
    return state.fwVer;
  }

  /* Build the 0x051B payload without a helper leaking into vcp.js callers. */
  function readEepromChunk(offset, size) {
    const d = new Uint8Array(12);
    const v = new DataView(d.buffer);
    v.setUint16(0, offset & 0xFFFF, true);
    d[2] = size & 0xFF;
    v.setUint32(4, state.sessionTs >>> 0, true);
    return vcpRequest(RailVcp.MSG_READ_EEPROM, d,
      RailVcp.MSG_READ_EEPROM_RESP, 2500);
  }

  async function readEepromRange(offset, length) {
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const n = Math.min(128, length - done);
      const data = await readEepromChunk(offset + done, n);
      if (data.length < 4 || data[2] < n) throw new Error('EEPROM 读取长度不对');
      out.set(data.subarray(4, 4 + n), done);
      done += n;
    }
    return out;
  }

  async function writeEepromRange(offset, bytes) {
    let done = 0;
    while (done < bytes.length) {
      const n = Math.min(240, bytes.length - done);
      const chunk = bytes.subarray(done, done + n);
      const d = new Uint8Array(8 + n);
      const v = new DataView(d.buffer);
      v.setUint16(0, (offset + done) & 0xFFFF, true);
      d[2] = n & 0xFF;
      v.setUint32(4, state.sessionTs >>> 0, true);
      d.set(chunk, 8);
      const reply = await vcpRequest(RailVcp.MSG_WRITE_EEPROM, d,
        RailVcp.MSG_WRITE_EEPROM_RESP, 2500);
      if (reply.length < 2) throw new Error('EEPROM 写入没有确认');
      done += n;
    }
  }

  async function readFlashRange(address, length, onProgress) {
    const out = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const n = Math.min(128, length - done);
      const d = new Uint8Array(10);
      const v = new DataView(d.buffer);
      v.setUint32(0, (address + done) >>> 0, true);
      v.setUint16(4, n, true);
      v.setUint32(6, state.sessionTs >>> 0, true);
      const reply = await vcpRequest(RailVcp.MSG_FLASH_READ, d,
        RailVcp.MSG_FLASH_READ_RESP, 3000);
      if (reply.length < 7 || reply[6] !== 0) throw new Error('Flash 读取失败');
      const got = reply[4] | (reply[5] << 8);
      out.set(reply.subarray(7, 7 + Math.min(got, n)), done);
      done += n;
      if (onProgress) onProgress(done / length);
    }
    return out;
  }

  /* ---- radio flash logs -> the normal LBJ / TNC lists --------------------
   * LBJ records hold the summary only (no raw page and no coordinates), so an
   * imported card shows just the fields the log has. TNC records keep the raw
   * 45-byte frame, which RailTdcs.parse() turns into the same entry shape as a
   * live report. Imported entries carry an importKey and are never merged into
   * a live card; importing the same zone twice skips what is already here. */
  function importLbjImage(image) {
    const res = globalThis.RailRadioLog.parseLbjLog(image);
    const store = state.lbjStore;
    const now = Date.now();
    const have = new Set(store.entries.map((e) => e.importKey).filter(Boolean));
    let maxUp = 0;
    for (const row of res.rows) if (row.uptime > maxUp) maxUp = row.uptime;
    let added = 0;
    let duplicate = 0;
    for (const row of res.rows) {
      const key = 'lbj:' + row.seq + ':' + row.wallMs + ':' + row.train;
      if (have.has(key)) { duplicate++; continue; }
      const pref = String(row.pref || '').replace(/[^A-Za-z]/g, '').toUpperCase();
      const digits = String(row.digits || '').replace(/[^0-9]/g, '');
      const trainKey = digits;
      const trainNumber = digits ? (parseInt(digits, 10) || 0) : 0;
      const speed = row.speed === '' ? '-' : String(row.speed);
      const km = row.km === '' ? '-' : row.km;
      const hasShort = row.speed !== '' || row.km !== '' || !!digits;
      const hasDetail = row.modelCode != null || !!row.loco || !!row.route;
      const det = hasDetail;
      const merged = hasShort && hasDetail;
      let model = '';
      if (row.modelCode != null) {
        const nm = RailLbj.modelName(row.modelCode);
        model = (nm && nm !== '--') ? nm : String(row.modelCode);
      }
      const time = row.wallMs ||
        (now - Math.max(0, maxUp - (row.uptime || 0)) * 1000);
      const dir = row.direction || '--';
      const func = dir === 'UP' ? 3 : dir === 'DN' ? 1 : 0;
      const e = {
        id: store.nextId++, time, firstTime: time, hits: 1,
        imported: true, importKey: key, source: 'radio-lbj-log', logSeq: row.seq,
        addr: hasDetail ? 1234002 : 1234000, func, err: 0, cor: 0,
        bcd: '', len: 0, report: true, det, merged,
        hasShort, hasDetail, have: hasShort || hasDetail,
        rssi: 0, tMs: 0, wave: null, raw: [],
        dir, pref, trainKey, trainNumber, speed, km,
        model, modelCode: row.modelCode, reg: row.loco, route: row.route,
        quality: 0, rawOnly: !(trainNumber > 0),
        lastShortTime: hasShort ? time : undefined,
        lastDetailTime: hasDetail ? time : undefined,
      };
      e.trainNo = trainKey ? RailLbj.displayTrain(pref, trainKey) : '--';
      e.displayTrain = RailLbj.entryTrainNo(e);
      e.shownSpeed = RailLbj.entryShownSpeed(e);
      e.shownKm = RailLbj.entryShownKm(e);
      store.entries.push(e);
      have.add(key);
      added++;
    }
    if (added) {
      store.version = (store.version || 0) + 1;
      state.lastNewLbj = Math.max(state.lastNewLbj, store.nextId - 1);
    }
    return { added, duplicate, badCrc: res.badCrc };
  }

  function importTncImage(image) {
    const res = globalThis.RailRadioLog.parseTncLog(image);
    const store = state.tdcsStore;
    const now = Date.now();
    const have = new Set(store.entries.map((e) => e.importKey).filter(Boolean));
    let maxUp = 0;
    for (const row of res.rows) if (row.uptime > maxUp) maxUp = row.uptime;
    let added = 0;
    let duplicate = 0;
    let badFrame = 0;
    for (const row of res.rows) {
      const key = 'tnc:' + row.seq + ':' + row.wallMs + ':' + row.rssi;
      if (have.has(key)) { duplicate++; continue; }
      const m = RailTdcs.parse(row.frame);
      if (!m) { badFrame++; continue; }
      const time = row.wallMs ||
        (now - Math.max(0, maxUp - (row.uptime || 0)) * 1000);
      m.time = time;
      m.rssi = row.rssi;
      m.tMs = 0;
      m.wave = null;
      const e = Object.assign({}, m, {
        id: store.nextId++, time, firstTime: time, hits: 1,
        imported: true, importKey: key, source: 'radio-tnc-log', logSeq: row.seq,
      });
      store.entries.unshift(e);
      have.add(key);
      added++;
    }
    if (added) {
      store.version = (store.version || 0) + 1;
      state.lastNewTdcs = Math.max(state.lastNewTdcs, store.nextId - 1);
    }
    return { added, duplicate, badCrc: res.badCrc, badFrame };
  }

  async function importRadioLog(kind) {
    if (state.logImporting) return;
    if (!state.link || state.proto !== 'k5') {
      note('先连接常驻固件（USB 或蓝牙），位流模式和原厂 K10 协议不能读取日志');
      return;
    }
    const lbj = kind === 'lbj';
    const base = lbj ? RailRadioLog.LBJ_BASE : RailRadioLog.TNC_BASE;
    const size = lbj ? RailRadioLog.LBJ_SIZE : RailRadioLog.TNC_SIZE;
    state.logImporting = true;
    updateControls();
    note((lbj ? '正在读取电台 LBJ 日志…' : '正在读取电台 TNC 日志…') + ' 0%');
    try {
      await beginRadioSession();
      const image = await readFlashRange(base, size, (f) => {
        note((lbj ? '正在读取电台 LBJ 日志… ' : '正在读取电台 TNC 日志… ') +
          Math.round(f * 100) + '%');
      });
      const r = lbj ? importLbjImage(image) : importTncImage(image);
      if (r.added) {
        scheduleTables();
        saveState();
      }
      const extra = r.badCrc ? '，校验错 ' + r.badCrc + ' 条' : '';
      const badF = r.badFrame ? '，无效帧 ' + r.badFrame + ' 条' : '';
      note((lbj ? '已导入 LBJ 日志：新增 ' : '已导入 TNC 日志：新增 ') +
        r.added + ' 条，重复 ' + r.duplicate + ' 条' + extra + badF);
    } catch (e) {
      note('导入失败：' + (e && e.message ? e.message : String(e)));
    } finally {
      state.logImporting = false;
      updateControls();
    }
  }

  async function eraseFlashSector(address) {
    const d = new Uint8Array(8);
    const v = new DataView(d.buffer);
    v.setUint32(0, address >>> 0, true);
    v.setUint32(4, state.sessionTs >>> 0, true);
    const reply = await vcpRequest(RailVcp.MSG_FLASH_ERASE, d,
      RailVcp.MSG_FLASH_ERASE_RESP, 5000);
    if (reply.length < 5 || reply[4] !== 0) throw new Error('Flash 擦除失败');
  }

  async function writeFlashRange(address, bytes) {
    let done = 0;
    while (done < bytes.length) {
      const n = Math.min(128, bytes.length - done);
      const d = new Uint8Array(10 + n);
      const v = new DataView(d.buffer);
      v.setUint32(0, (address + done) >>> 0, true);
      v.setUint16(4, n, true);
      v.setUint32(6, state.sessionTs >>> 0, true);
      d.set(bytes.subarray(done, done + n), 10);
      const reply = await vcpRequest(RailVcp.MSG_FLASH_WRITE, d,
        RailVcp.MSG_FLASH_WRITE_RESP, 3000);
      if (reply.length < 7 || reply[6] !== 0) throw new Error('Flash 写入失败');
      done += n;
    }
  }

  async function rebootRadio() {
    await sendBytes(RailVcp.rebootPacket(state.encrypted));
  }

  function stopPolling() {
    if (state.pollHandle) {
      clearInterval(state.pollHandle);
      clearTimeout(state.pollHandle);
      state.pollHandle = null;
    }
    /* Release a poll still waiting for its reply, so a disconnect cannot
     * leave the loop parked on a promise that never settles. */
    if (pollReply) {
      const done = pollReply;
      pollReply = null;
      done();
    }
  }

  /* A K-head BLE bridge is a 38400 8N1 UART on the radio side: one 152-byte
   * 0x0741 takes ~40 ms, so the next poll must not overlap it.  The Android
   * app's loop is "poll, wait up to 150 ms for the reply, pad the cycle to
   * 200 ms"; USB keeps its plain 200 ms interval. */
  function startPolling() {
    stopPolling();
    if (state.link && state.link.kind === 'ble') {
      const timer = setTimeout(pollNext, 0);
      if (timer && timer.unref) timer.unref();
      state.pollHandle = timer;
      return;
    }
    const timer = setInterval(() => { poll(); }, 200);
    if (timer && timer.unref) timer.unref();
    state.pollHandle = timer;
  }

  async function pollNext() {
    if (!state.connected || !state.report) return;
    await poll();
    if (!state.connected || !state.report) return;
    const timer = setTimeout(pollNext, 0);
    if (timer && timer.unref) timer.unref();
    state.pollHandle = timer;
  }

  /* One outstanding poll at a time; the events stay queued in the radio until
   * a reply is read, so a missed reply (the VCP reply path drops one when the
   * IN endpoint is busy) costs latency, never a page. */
  let pollBusy = false;
  let pollReply = null;             /* resolver waiting for this poll's 0x0741 */

  function replyArrived() {
    if (!pollReply) return;
    const done = pollReply;
    pollReply = null;
    done();
  }

  function awaitPollReply(timeoutMs) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pollReply = null;
        resolve();
      }, timeoutMs);
      if (timer && timer.unref) timer.unref();
      pollReply = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /* The stock K10 link pushes 0x0744 by itself and drops a push while a reply
   * is queued (firmware K10_BLE_TxBusy).  The iOS app uses the same split:
   * push is primary and the 0x0740 poll is a 2 s catch-up / ring drain, which
   * also leaves the BLE TX queue free for pushes most of the time. */
  function pollPacket() {
    if (state.proto === 'stock') return RailK10.monitorPacket();
    return RailVcp.monitorPacket(state.encrypted);
  }

  async function poll() {
    if (!state.connected || !state.report || pollBusy) return;
    pollBusy = true;
    const started = Date.now();
    state.lastPollAt = started;
    debugLog.pollSent();
    try {
      await sendBytes(pollPacket());
    } catch (e) { /* next tick retries */ }
    if (state.link && state.link.kind === 'ble') {
      await awaitPollReply(150);
      const cycle = state.proto === 'stock' ? 2000 : 200;
      const spent = Date.now() - started;
      if (spent < cycle) await sleep(cycle - spent);
    }
    pollBusy = false;
  }

  function awaitDevInfo(timeoutMs) {
    return new Promise((resolve) => {
      state.handshake = resolve;
      const timer = setTimeout(() => {
        state.handshakeTimer = null;
        const done = state.handshake;
        state.handshake = null;
        if (done) done(false);
      }, timeoutMs);
      if (timer && timer.unref) timer.unref();
      state.handshakeTimer = timer;
    });
  }

  function linkLabel() {
    if (!state.link) return 'NO LINK';
    if (state.link.kind !== 'ble') {
      return (state.isK10 || /railradio/i.test(state.fwVer || '')) ? 'USB-C·K10' : 'USB';
    }
    if (state.link.profile === 'dx32') return 'BLE·DX32';
    if (state.link.dialect === 'khead') return 'BLE·K头';
    if (state.link.dialect === 'k10') {
      /* The FF12 module is the K10's own, but only the handshake says which
       * protocol the firmware behind it speaks. */
      return state.proto === 'stock' ? 'BLE·K10'
        : state.proto === 'k5' ? 'BLE·K5模块' : 'BLE·K10模块';
    }
    return state.proto === 'stock' ? 'BLE·原厂' : 'BLE';
  }

  /* "0000ff02-0000-1000-8000-00805f9b34fb" -> "0xFF02" for the debug log. */
  function shortUuidText(uuid) {
    const m = /^0{4}([0-9a-f]{4})-/i.exec(String(uuid || ''));
    return m ? '0x' + m[1].toUpperCase() : String(uuid || '');
  }

  function feed(bytes) {
    /* One framing at a time: a stock reply only has a real CRC where the K5
     * reply has a fixed tail, so two parsers would swallow each other's
     * frames.  Which one is attached is decided by identify(). */
    if (state.stock) state.stock.push(bytes);
    else if (state.vcp) state.vcp.push(bytes);
    if (state.legacy) state.legacy.push(bytes);
  }

  function badFrameHandler(info) {
    const head = (info.head || [])
      .map((v) => v.toString(16).toUpperCase().padStart(2, '0'))
      .join(' ');
    debugLog.bad('len=' + info.len + ' ' + head);
    scheduleDebug();
  }

  function makeParsers() {
    state.vcp = new RailVcp.Parser(onVcpMessage, {
      encrypted: state.encrypted, onBad: badFrameHandler,
    });
    state.parser = new RailProtocol.Parser(onFrame);
    state.stock = null;
    state.legacy = null;
  }

  /* The K10 stock link: CRC-8408 frames only, so the K5 parser must not be
   * attached at the same time (see feed()). */
  function makeStockParser() {
    state.stock = new RailK10.Parser(onStockMessage, { onBad: badFrameHandler });
    state.vcp = null;
    state.parser = null;
    state.legacy = null;
  }

  function setLinkButtons(on) {
    $('btn-connect').disabled = on || state.bleConnecting;
    const ble = $('btn-ble');
    if (ble) ble.disabled = on || state.bleConnecting || !RailBle.supported();
    const rs = $('btn-radio-settings');
    if (rs) rs.disabled = !on;
    $('btn-disconnect').disabled = !on;
  }

  function beginSession(link) {
    state.link = link;
    state.encrypted = true;
    state.fwVer = '';
    state.isK10 = false;
    state.proto = null;
    state.stockSess = 0;
    state.pushed.length = 0;
    makeParsers();
    state.report = false;
    state.reports = 0;
    state.drops = 0;
    state.lastSeq = null;
    state.lastMode = null;
    state.connected = true;
    state.pausedHidden = false;
    state.rssiHistory.length = 0;
    setLinkButtons(true);
    updateControls();
    note('正在识别电台…');
    debugLog.note('连接 ' + linkLabel() +
      (link.name && link.name !== link.kind ? ' · ' + link.name : ''));
    if (link.kind === 'ble') {
      if (link.profile === 'dx32') {
        debugLog.note('BLE 方言：DX32-PS1AT · FF00 · 写 ' +
          shortUuidText(link.writeUuid) + ' / 通知 ' +
          shortUuidText(link.notifyUuid) + ' · ' +
          (link.chunkSize || 20) + ' B 分片');
        debugLog.note('模块串口 ' + (link.baudText || '38400') +
          '；不读写 0xAE10（DX32 无此特征）；USB 直连不受影响');
      } else {
        const dialect = link.dialect === 'khead' ? 'K 头适配器（K5 协议）'
          : link.dialect === 'k10' ? 'K10 内置模块（先试原厂 0x02BC，再试 K5 0x0514）'
          : '通用透传（先试 K5 0x0514，再试原厂 0x02BC）';
        debugLog.note('BLE 方言：' + dialect +
          (link.service ? ' · 服务 ' + String(link.service).slice(4, 8).toUpperCase() : '') +
          (link.writeUuid
            ? ' · 写 ' + shortUuidText(link.writeUuid) +
              (link.writeType ? '（' + (link.writeType === 'nr' ? '无回执' : '回执') + '）' : '') +
              ' / 通知 ' + shortUuidText(link.notifyUuid)
            : ''));
        if (link.dialect === 'khead') {
          const baud = link.baud || 38400;
          debugLog.note('模块串口 AE10 = ' + baud + '（连接时自动写入）；电台 K 头保持 ' +
            baud + '（K1 原厂即如此，无需改菜单）；USB 直连不受影响');
        }
      }
    }
    scheduleDebug();
  }

  async function endSession(message) {
    stopPolling();
    for (const entry of state.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      try { entry.reject(new Error('连接已断开')); } catch (e) { /* gone */ }
    }
    state.pending.clear();
    if (globalThis.RailRadioSettings) globalThis.RailRadioSettings.onDisconnect();
    if (state.handshakeTimer) {
      clearTimeout(state.handshakeTimer);
      state.handshakeTimer = null;
    }
    if (state.handshake) {
      const done = state.handshake;
      state.handshake = null;
      done(false);
    }
    const link = state.link;
    state.link = null;
    if (link) {
      try {
        await link.close();
      } catch (e) { /* already closed */ }
    }
    state.connected = false;
    state.pausedHidden = false;
    state.report = false;
    state.fwVer = '';
    state.isK10 = false;
    state.proto = null;
    state.stockSess = 0;
    state.pushed.length = 0;
    state.legacy = null;
    state.vcp = null;
    state.stock = null;
    state.parser = null;
    state.wantMode = null;
    if (modeTimer) {
      clearTimeout(modeTimer);
      modeTimer = null;
    }
    const chip = $('chip-usb');
    if (chip) {
      chip.textContent = 'NO LINK';
      chip.classList.remove('ok');
    }
    setLinkButtons(false);
    updateControls();
    if (message) note(message);
    debugLog.note('断开' + (message ? '：' + message : ''));
    scheduleDebug();
  }

  /* Tell the resident firmware apart from the bit-pipe app.  The BLE attempt
   * also tries an unencrypted frame, because the vendor firmware's Bluetooth
   * channel is plain while our resident bridge uses the VCP XOR. */
  async function handshake(timeoutMs, encrypted) {
    state.encrypted = encrypted !== false;
    state.stock = null;
    state.legacy = null;
    if (!state.parser) state.parser = new RailProtocol.Parser(onFrame);
    state.vcp = new RailVcp.Parser(onVcpMessage, {
      encrypted: state.encrypted, onBad: badFrameHandler,
    });
    const answered = awaitDevInfo(timeoutMs || 900);
    const ts = (Math.floor(Date.now() / 1000) >>> 0);
    state.sessionTs = ts;
    try {
      await sendBytes(RailVcp.devInfoPacket(state.encrypted, ts));
    } catch (e) { /* no writer: the timeout falls back */ }

    const ok = await answered;
    if (ok) {
      state.proto = 'k5';
      state.report = true;
      state.legacy = null;
      updateControls();
      debugLog.note('识别为常驻固件（K5 协议）：0x0740 轮询' +
        (state.fwVer ? ' · ' + state.fwVer : ''));
      startPolling();
      poll();
    } else {
      state.report = false;
      state.legacy = state.parser;
      debugLog.note('识别为位流模式：0x0744');
    }
    scheduleDebug();
    return ok;
  }

  /* K10 Pro stock handshake: plain CRC-8408 frame, 0x02BC -> 0x02BD.  The
   * reply body's HardwareModel tells us it is a K10 even before the version
   * string is read. */
  async function handshakeStock(timeoutMs) {
    makeStockParser();
    const answered = awaitDevInfo(timeoutMs || 1200);
    /* The timestamp is Unix seconds too: the radio writes its RTC from it. */
    const ts = (Math.floor(Date.now() / 1000) >>> 0);
    state.stockSess = ((ts ^ 0x4B313050) >>> 0) || 1;
    try {
      await sendBytes(RailK10.handshakePacket(state.stockSess, ts));
    } catch (e) { /* no writer: the timeout falls back */ }

    const ok = await answered;
    if (ok) {
      state.proto = 'stock';
      state.report = true;
      state.encrypted = false;
      state.parser = null;
      state.legacy = null;
      updateControls();
      debugLog.note('识别为原厂协议（K10 蓝牙）：0x0740 轮询 + 0x0744 推送' +
        (state.fwVer ? ' · ' + state.fwVer : ''));
      startPolling();
      poll();
    } else {
      state.report = false;
      debugLog.note('原厂握手 0x02BC 无应答（' + (timeoutMs || 1200) + ' ms）');
    }
    scheduleDebug();
    return ok;
  }

  /* Which protocol does this link speak?  The GATT table already hints at the
   * device (ble.js: 0xFF12 = K10's own module, 0xFF00 = a K-head adapter), but
   * only the handshake proves it.  0x02BC is never sent over USB: a K10 on
   * USB-C speaks the K5 set, and an unknown command there is not worth the
   * risk. */
  async function identify() {
    const ble = !!state.link && state.link.kind === 'ble';
    const hint = ble && state.link ? state.link.dialect : '';
    if (ble && hint === 'k10') {
      if (await handshakeStock(1200)) return 'stock';
    }
    if (await handshake(900, true)) return 'k5';
    if (await handshake(900, false)) return 'k5';
    if (ble && hint !== 'k10') {
      if (await handshakeStock(1200)) return 'stock';
    }
    state.proto = 'bits';
    state.stock = null;
    /* The last stock probe detached both resident parsers; the bit-pipe app
     * still needs its block parser. */
    if (!state.parser) state.parser = new RailProtocol.Parser(onFrame);
    state.legacy = state.parser;
    return 'bits';
  }

  async function connect() {
    if (state.connected) return;
    if (!('serial' in navigator)) {
      note('这个浏览器不支持 Web Serial，请用桌面版 Chrome / Edge / Opera。');
      return;
    }
    try {
      const port = await navigator.serial.requestPort();
      /* 38400 is the firmware's UART (K head); the radio's own USB CDC
       * ignores the requested rate, so one value works for both cables. */
      await port.open({ baudRate: 38400 });
      if (typeof port.setSignals === 'function') {
        try {
          await port.setSignals({ dataTerminalReady: true, requestToSend: true });
        } catch (e) { /* older Chrome */ }
      }
      const reader = port.readable.getReader();
      const link = {
        kind: 'usb',
        name: 'USB',
        async write(bytes) {
          if (!port.writable) throw new Error('USB 不可写');
          const w = port.writable.getWriter();
          try {
            await w.write(bytes);
          } finally {
            w.releaseLock();
          }
        },
        async close() {
          try {
            await reader.cancel();
            reader.releaseLock();
          } catch (e) { /* already closed */ }
          try {
            await port.close();
          } catch (e) { /* already closed */ }
        },
      };
      beginSession(link);

      const pump = (async () => {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) feed(value);
        }
      })();

      const proto = await identify();
      if (!state.link) return;                /* disconnected during the handshake */
      const k10 = state.isK10 || /railradio/i.test(state.fwVer || '');
      note(proto !== 'bits' ? ('已连接：电台解码，页面接收' +
                 (k10 ? '（K10：在电台上把信道调制设为 LBJ/TDC；K头需关闭 GPS）' : ''))
               : '已连接（LBJ固件伴侣），等待电台数据...');

      await pump;
    } catch (e) {
      note('连接失败：' + (e && e.message ? e.message : e));
    } finally {
      if (state.link && state.link.kind === 'usb') await endSession('已断开');
    }
  }

  function onBleClosed() {
    if (state.link && state.link.kind === 'ble') {
      endSession('蓝牙连接已断开，点“连接蓝牙”重连');
    }
  }

  async function connectBle() {
    /* Web Bluetooth requestDevice/connect is slow and cannot be cancelled
     * once the chooser is open.  Without this lock a second click starts a
     * second RailBle.connect on the same device; both attach FFF3 listeners
     * and every frame is fed twice, which also breaks the GATT link. */
    if (state.bleConnecting) return;
    if (state.connected) {
      note('先断开当前连接');
      return;
    }
    if (!RailBle.supported()) {
      note('这个浏览器不支持 Web Bluetooth，请用 Chrome / Edge 打开 HTTPS 页面。');
      return;
    }
    if (globalThis.isSecureContext === false) {
      note('蓝牙需要 HTTPS 或 127.0.0.1 打开本页。');
      return;
    }
    const bleProfile = (typeof window !== 'undefined' && window.RAILTNC_BLE_PROFILE) || '';
    state.bleConnecting = true;
    const bleBtn = $('btn-ble');
    if (bleBtn) {
      bleBtn.disabled = true;
      bleBtn.textContent = '连接中…';
      bleBtn.title = '正在连接蓝牙电台…';
    }
    note(bleProfile === 'dx32'
      ? '选择 DX32-PS1AT（未连接前才能发 AT 指令）…'
      : '选择电台的蓝牙设备…');
    let link;
    try {
      link = await RailBle.connect({
        onData: feed,
        onClose: onBleClosed,
        profile: bleProfile,
      });
    } catch (e) {
      note('蓝牙连接失败：' + (e && e.message ? e.message : e));
      return;
    } finally {
      state.bleConnecting = false;
      if (bleBtn) {
        bleBtn.textContent = '连接蓝牙';
        bleBtn.title = '通过蓝牙（BLE）连接电台';
        bleBtn.disabled = state.connected || !RailBle.supported();
      }
      if ($('btn-connect')) $('btn-connect').disabled = state.connected;
    }
    if (state.connected) {                    /* another session won the race */
      try { await link.close(); } catch (e) { /* already gone */ }
      return;
    }

    beginSession(link);
    const proto = await identify();
    if (state.link !== link) return;          /* disconnected meanwhile */
    if (proto !== 'bits') {
      note('已连接（' + linkLabel() + '）：电台解码，页面接收' +
        (state.proto === 'stock' ? '；0x0744 推送 + 0x0740 轮询兜底' : ''));
    } else if (link.profile === 'dx32') {
      note('蓝牙已连接（DX32-PS1AT，串口 ' + (link.baudText || '38400') +
           '），但电台没有应答：确认 AT+NOTI=00 已关、K 头插好、' +
           '电台与适配器同为 38400；USB 直连不受影响。');
    } else if (link.dialect === 'khead') {
      /* link.baud is the value read back from 0xAE10; null means the module has
       * no readable register, so do not claim a rate there. */
      const baud = link.baud ? link.baud + ' 已设置' : '未读到';
      note('蓝牙已连接（K 头适配器，模块串口 ' + baud +
           '），但电台没有应答：确认电台 K 头是 ' + (link.baud || 38400) +
           '（K1 原厂默认）、适配器已插好；USB 直连不受影响。');
    } else if (link.dialect === 'k10') {
      note('蓝牙已连接（K10 内置模块），但原厂 0x02BC 和 K5 0x0514 都没有应答：' +
           '确认固件已刷 K10 版、菜单「GPS&BLE → 蓝牙」已打开；' +
           'USB 直连不受影响。');
    } else {
      note('蓝牙已连接（' + link.name + '），但电台没有应答；' +
           '确认蓝牙 TNC 桥已打开。');
    }
  }

  function disconnect() {
    return endSession('已断开');
  }

  function setTab(name) {
    state.tab = name;
    for (const b of document.querySelectorAll('.tab')) {
      b.classList.toggle('active', b.dataset.tab === name);
    }
    for (const p of document.querySelectorAll('.panel')) {
      p.classList.toggle('hidden', p.id !== 'panel-' + name);
    }
    if (name === 'raw' && state.detail.open) closeDetail();
    if (name === 'achv') openAchvTab();
  }

  /* ---------------------------- achievements UI --------------------------- */

  function achvPad2(n) { return n < 10 ? '0' + n : '' + n; }
  function achvFmt(ms) {
    if (!ms) return '--';
    const d = new Date(ms);
    return achvPad2(d.getMonth() + 1) + '-' + achvPad2(d.getDate()) + ' ' +
      achvPad2(d.getHours()) + ':' + achvPad2(d.getMinutes());
  }
  function achvDay(ms) {
    if (!ms) return '--';
    const d = new Date(ms);
    return achvPad2(d.getMonth() + 1) + '-' + achvPad2(d.getDate());
  }
  function achvRarityLabel(r) {
    return { rare: '稀有', epic: '史诗', legendary: '传说' }[r] || '普通';
  }
  function achvNum(v) {
    if (typeof v !== 'number' || !isFinite(v)) return String(v);
    return Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : String(Math.round(v * 10) / 10);
  }
  function achvNote(msg) {
    const el = $('achv-note');
    if (el) el.textContent = msg;
  }
  function achvToast(msg) {
    try {
      let el = $('achv-toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'achv-toast';
        el.className = 'achv-toast';
        document.body.appendChild(el);
      }
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(achvToast._t);
      achvToast._t = setTimeout(() => el.classList.remove('show'), 3200);
    } catch (e) { /* ignore */ }
  }
  function copyText(text) {
    const s = String(text == null ? '' : text);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(s).catch(() => {});
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch (e) { /* ignore */ }
    return Promise.resolve();
  }
  function scheduleAchvRender() {
    if (achvTimer) return;
    achvTimer = setTimeout(() => { achvTimer = null; renderAchv(); }, 200);
  }
  function renderAchv() {
    if (!achv || state.tab !== 'achv') return;
    renderAchvProfile();
    applyAchvRecordsCollapsed();
    renderAchvRecords();
    renderAchvChips();
    renderAchvGrid();
  }
  function applyAchvRecordsCollapsed() {
    const el = $('achv-records');
    const btn = $('achv-records-toggle');
    if (el) el.classList.toggle('collapsed', achvRecordsCollapsed);
    if (btn) {
      btn.textContent = achvRecordsCollapsed ? '展开' : '收起';
      btn.setAttribute('aria-expanded', achvRecordsCollapsed ? 'false' : 'true');
    }
  }
  function applyCatalogText(text, source) {
    if (!achv) return false;
    if (!achv.setCatalog(text)) return false;
    achv.setCatalogSource(source);
    achv.reevaluate(false);
    if (state.tab === 'achv') renderAchv();
    return true;
  }
  function loadAchvCatalog(force) {
    if (!achv) return Promise.resolve(false);
    const now = Date.now();
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(ACHV_CAT_KEY) || 'null'); } catch (e) { /* ignore */ }
    if (!force && cached && cached.text && now - (cached.fetchedAt || 0) < 6 * 3600 * 1000) {
      return Promise.resolve(true);
    }
    const offline = !globalThis.RAILTNC_DATA_BASE;
    if (offline) {
      /* Offline ZIP: data/achievements.js sets window.RAIL_ACHIEVEMENTS. */
      return loadScript('data/achievements.js')
        .then(() => {
          if (globalThis.RAIL_ACHIEVEMENTS) {
            applyCatalogText(JSON.stringify(globalThis.RAIL_ACHIEVEMENTS), '离线');
            return true;
          }
          throw new Error('data/achievements.js 无数据');
        })
        .catch((e) => {
          if (cached && cached.text) { applyCatalogText(cached.text, '缓存'); return true; }
          achvNote('成就列表加载失败：' + (e && e.message ? e.message : e));
          return false;
        });
    }
    return fetch('../archive/achievements.json?t=' + now)
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then((text) => {
        applyCatalogText(text, '网络');
        try { localStorage.setItem(ACHV_CAT_KEY, JSON.stringify({ fetchedAt: Date.now(), text })); } catch (e) { /* ignore */ }
        return true;
      })
      .catch((e) => {
        if (cached && cached.text) {
          applyCatalogText(cached.text, '缓存');
          achvNote('成就列表获取失败，使用缓存');
          return true;
        }
        achvNote('成就列表加载失败：' + (e && e.message ? e.message : e));
        return false;
      });
  }
  function loadAchvRail(force) {
    if (!achv) return Promise.resolve(false);
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem(ACHV_RAIL_KEY) || 'null'); } catch (e) { /* ignore */ }
    if (!force && cached && cached.text) return Promise.resolve(true);
    const offline = !globalThis.RAILTNC_DATA_BASE;
    if (offline) {
      return loadScript('data/rail_lines.js')
        .then(() => {
          if (globalThis.RAIL_LINES) { achv.setRailLines(globalThis.RAIL_LINES); return true; }
          return false;
        })
        .catch(() => false);
    }
    return fetch('../archive/rail_lines.json?t=' + Date.now())
      .then((r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.text();
      })
      .then((text) => {
        achv.setRailLines(text);
        try { localStorage.setItem(ACHV_RAIL_KEY, JSON.stringify({ fetchedAt: Date.now(), text })); } catch (e) { /* ignore */ }
        return true;
      })
      .catch(() => {
        if (cached && cached.text) { achv.setRailLines(cached.text); return true; }
        return false;
      });
  }
  function openAchvTab() {
    if (!achv) return;
    renderAchv();
    if (!achv.catalog()) {
      achvNote('正在加载成就列表…');
      loadAchvCatalog(false).then(() => { renderAchv(); });
      loadAchvRail(false).then(() => { if (achv.catalog()) renderAchv(); });
    }
    if (globalThis.RailGeo && RailGeo.ready()) {
      achv.ensureTimetable(state.lbjStore.entries, state.tdcsStore.entries);
      renderAchv();
    } else if (!achvTriedTimetable) {
      achvTriedTimetable = true;
      loadAchvRail(false).then(() => { if (state.tab === 'achv') renderAchv(); });
    }
  }
  let achvTtLoading = false;
  function achvTtProgress(p, text) {
    const wrap = $('achv-tt-progress');
    const bar = $('achv-tt-bar');
    const label = $('achv-tt-text');
    const btn = $('achv-load-tt');
    if (wrap) wrap.classList.toggle('hidden', p == null);
    if (bar && p != null) bar.style.width = Math.round(Math.max(0, Math.min(1, p)) * 100) + '%';
    if (label) label.textContent = text || (p != null ? Math.round(p * 100) + '%' : '');
    if (btn) btn.textContent = p == null ? '加载时刻表补全' : '加载中…';
  }
  function achvLoadTimetable() {
    if (!achv || achvTtLoading) return;
    achvTtLoading = true;
    achvNote('正在加载时刻表数据（约 9.5 MB），完成后统计局段/运行时长/车站…');
    achvTtProgress(0, '0%');
    ensureMapData((p) => achvTtProgress(p, Math.round(p * 100) + '%')).then(() => {
      achvTtProgress(1, '100%');
      achv.ensureTimetable(state.lbjStore.entries, state.tdcsStore.entries);
      if (state.tab === 'achv') renderAchv();
      achvNote('时刻表已加载：局段、运行时长、车站与区间线路已计入');
      setTimeout(() => achvTtProgress(null), 1200);
    }).catch((e) => {
      achvTtProgress(null);
      achvNote('时刻表加载失败：' + (e && e.message ? e.message : e));
    }).then(() => {
      achvTtLoading = false;
    });
  }
  function renderAchvProfile() {
    const el = $('achv-profile');
    if (!el || !achv) return;
    el.innerHTML =
      '<div class="achv-avatar">🙂</div>' +
      '<div class="achv-who">' +
      '<div class="achv-name">本机成就进度' +
      '<span class="tag">' + esc(achv.catalogSource() || '') + '</span></div>' +
      '</div>';
  }
  function achvAchFor(metricName, value) {
    const cat = achv.catalog();
    if (!cat) return null;
    let best = null;
    for (const a of cat.achievements) {
      const r = a.rule;
      if (r.metric !== metricName || r.conds.length) continue;
      if (r.op === '>=' || r.op === '>') {
        if (value >= r.target && (!best || r.target > best.rule.target)) best = a;
      } else if (r.op === '<=' || r.op === '<') {
        if (value <= r.target && (!best || r.target < best.rule.target)) best = a;
      }
    }
    return best;
  }
  function renderAchvRecords() {
    const el = $('achv-records');
    if (!el || !achv) return;
    if (!achv.catalog()) { el.innerHTML = ''; return; }
    const st = achv.state();
    const cards = [];
    function rec(icon, label, valueText, unit, def) {
      let sub = '';
      if (def) {
        const at = st.unlocks[def.id];
        sub = '<b>' + esc(def.name) + '</b>' + (at ? ' <span class="r-time">· ' + achvFmt(at) + ' 解锁</span>' : '');
      }
      cards.push('<div class="achv-rec' + (valueText ? '' : ' empty') + '">' +
        '<div class="r-top"><span class="ic">' + icon + '</span>' + esc(label) + '</div>' +
        '<div class="r-val">' + (valueText ? esc(valueText) + (unit ? '<small>' + esc(unit) + '</small>' : '') : '—') + '</div>' +
        (sub ? '<div class="r-sub">' + sub + '</div>' : '') + '</div>');
    }
    function add(icon, label, metric, unit) {
      let v = achv.metric(metric);
      if (metric === 'tdcs.maxRssi' && v <= -200) v = 0;
      rec(icon, label, v ? achvNum(v) : '', unit, v ? achvAchFor(metric, v) : null);
    }
    function addMax(icon, label, metrics, unit) {
      let bestM = null;
      let bestV = null;
      metrics.forEach((m) => {
        const v = achv.metric(m);
        if (m === 'tdcs.maxRssi' && v <= -200) return;
        if (bestV === null || v > bestV) { bestV = v; bestM = m; }
      });
      rec(icon, label, bestV ? achvNum(bestV) : '', unit, bestV ? achvAchFor(bestM, bestV) : null);
    }
    addMax('🚀', '最快速度', ['lbj.maxSpeed', 'tdcs.maxSpeed'], 'km/h');
    add('⚖️', '最大总重', 'tdcs.maxWeight', 't');
    add('🚃', '最长编组', 'tdcs.maxCars', '辆');
    add('📏', '最大计长', 'tdcs.maxLength', '');
    addMax('🛤️', '最远公里标', ['lbj.maxKm', 'tdcs.maxKm'], 'km');
    addMax('📶', '最强信号', ['lbj.maxRssi', 'tdcs.maxRssi'], 'dBm');
    add('💥', '单日最多', 'time.maxPerDay', '条');
    add('🔥', '最长连击', 'time.streak', '天');
    add('🚆', '最多车型', 'distinct.models', '种');
    add('🗺️', '最多线路', 'distinct.routes', '条');
    add('🔤', '最全车次类型', 'distinct.trainTypes', '种');
    add('🚩', '最多铁路局', 'distinct.bureauGroups', '个');
    add('🚉', '最多局段', 'distinct.bureaus', '个');
    const runMax = achv.metric('time.runMax');
    rec('🕙', '最长运行', runMax ? achvNum(Math.round(runMax / 6) / 10) : '', '小时',
      runMax ? achvAchFor('time.runMax', runMax) : null);
    let runMin = achv.metric('time.runMin');
    if (!(runMin > 0) || runMin >= 1e8) runMin = 0;
    rec('🚏', '最短运行', runMin ? achvNum(runMin) : '', '分钟',
      runMin ? achvAchFor('time.runMin', runMin) : null);
    add('🛣️', '全程最远', 'time.totalKmMax', 'km');
    add('🚄', '列车车型', 'distinct.trainModels', '种');
    add('🚉', '最多车站', 'distinct.stations', '个');
    add('🛤️', '图鉴线路', 'distinct.railLines', '条');
    add('🚩', '线路分组', 'distinct.railGroups', '组');
    const cat = achv.catalog();
    const byId = {};
    cat.achievements.forEach((a) => { byId[a.id] = a; });
    let maxHit = null;
    let maxN = 0;
    Object.keys(st.hits).forEach((id) => {
      const n = st.hits[id];
      if (n > maxN && byId[id]) { maxN = n; maxHit = byId[id]; }
    });
    rec('🎰', '最多达成次数', maxHit ? maxN + ' 次' : '', '', maxHit);
    let latest = null;
    let latestAt = 0;
    Object.keys(st.unlocks).forEach((id) => {
      const at = st.unlocks[id];
      if (at > latestAt && byId[id]) { latestAt = at; latest = byId[id]; }
    });
    cards.push('<div class="achv-rec' + (latest ? '' : ' empty') + '">' +
      '<div class="r-top"><span class="ic">🕒</span>最近解锁</div>' +
      '<div class="r-val">' + (latest ? esc(latest.name) : '—') + '</div>' +
      (latest ? '<div class="r-sub"><b>' + esc(latest.icon + ' ' + latest.desc) + '</b>' +
        (latestAt ? ' <span class="r-time">· ' + achvFmt(latestAt) + ' 解锁</span>' : '') + '</div>' : '') +
      '</div>');
    el.innerHTML = cards.join('');
  }
  function renderAchvChips() {
    const el = $('achv-chips');
    if (!el || !achv) return;
    const cat = achv.catalog();
    if (!cat) { el.innerHTML = ''; return; }
    const st = achv.state();
    const cats = cat.categories.slice().sort((a, b) => a.order - b.order);
    const have = {};
    Object.keys(st.unlocks).forEach((id) => { have[id] = 1; });
    const unlockedTotal = cat.achievements.filter((a) => have[a.id]).length;
    let html = '<button class="achv-chip' + (achvCategory === 'all' ? ' active' : '') +
      '" data-cat="all">全部 ' + unlockedTotal + '/' + cat.achievements.length + '</button>';
    cats.forEach((c) => {
      const items = cat.achievements.filter((a) => a.category === c.id);
      if (!items.length) return;
      const n = items.filter((a) => have[a.id]).length;
      html += '<button class="achv-chip' + (achvCategory === c.id ? ' active' : '') +
        '" data-cat="' + esc(c.id) + '">' + esc(c.name) + ' ' + n + '/' + items.length + '</button>';
    });
    ['all', 'common', 'rare', 'epic', 'legendary'].forEach((r) => {
      html += '<button class="achv-chip ' + r + (achvRarity === r ? ' active' : '') +
        '" data-rar="' + r + '">' + (r === 'all' ? '全部稀有度' : achvRarityLabel(r)) + '</button>';
    });
    el.innerHTML = html;
    Array.prototype.forEach.call(el.querySelectorAll('[data-cat]'), (b) => {
      b.addEventListener('click', () => {
        achvCategory = b.getAttribute('data-cat');
        renderAchvChips();
        renderAchvGrid();
      });
    });
    Array.prototype.forEach.call(el.querySelectorAll('[data-rar]'), (b) => {
      b.addEventListener('click', () => {
        achvRarity = b.getAttribute('data-rar');
        renderAchvChips();
        renderAchvGrid();
      });
    });
  }
  function renderAchvGrid() {
    const grid = $('achv-grid');
    const empty = $('achv-empty');
    if (!grid || !achv) return;
    const cat = achv.catalog();
    if (!cat) {
      grid.innerHTML = '';
      empty.hidden = false;
      empty.textContent = '成就列表未加载（点「刷新列表」重试）';
      return;
    }
    const st = achv.state();
    const q = achvQuery.trim().toLowerCase();
    const list = cat.achievements.filter((a) => {
      if (achvCategory !== 'all' && a.category !== achvCategory) return false;
      if (achvRarity !== 'all' && a.rarity !== achvRarity) return false;
      const isUnlocked = st.unlocks[a.id] !== undefined;
      if (achvStatus === 'unlocked' && !isUnlocked) return false;
      if (achvStatus === 'locked' && isUnlocked) return false;
      if (!q) return true;
      return (a.id + ' ' + a.name + ' ' + a.desc + ' ' + a.category + ' ' + a.rarity)
        .toLowerCase().indexOf(q) >= 0;
    });
    empty.hidden = list.length > 0;
    empty.textContent = '没有匹配的成就';
    if (!list.length) { grid.innerHTML = ''; return; }
    grid.innerHTML = list.map((a) => {
      const unlocked = st.unlocks[a.id] !== undefined;
      const hide = a.hidden && !unlocked;
      const hits = achv.hitCount(a.id);
      const pct = achv.collectionPercent(a);
      const prog = achv.progress(a);
      const ptext = achv.progressText(a);
      const r = a.rarity;
      let foot;
      if (unlocked) {
        foot = '<span class="ok">已解锁</span>' +
          (hits > 0 ? '<span class="hit">达成 ' + hits + ' 次</span>' : '') +
          '<span>' + achvFmt(st.unlocks[a.id]) + '</span>';
      } else {
        foot = '<span>' + esc(ptext || '未解锁') + '</span>' +
          (pct != null ? '<span class="pct">' + pct + '%</span>' : '') +
          '<span class="pts">' + a.points + ' 点</span>';
      }
      const barPct = unlocked ? 100 : Math.round(Math.max(0, Math.min(1, prog)) * 100);
      return '<div class="achv-card ' + r + (unlocked ? ' unlocked' : ' locked') + '" data-id="' + esc(a.id) + '">' +
        '<div class="head"><span class="icon">' + (hide ? '❓' : esc(a.icon)) + '</span>' +
        '<span class="name">' + (hide ? '???' : esc(a.name)) + '</span>' +
        '<span class="rarity ' + r + '">' + (hide ? '隐藏' : achvRarityLabel(r)) + '</span></div>' +
        '<div class="desc">' + (hide ? '隐藏成就，解锁后揭晓' : esc(a.desc)) + '</div>' +
        (unlocked ? '' : '<div class="bar"><i style="width:' + barPct + '%"></i></div>') +
        '<div class="foot">' + foot + '</div></div>';
    }).join('');
    Array.prototype.forEach.call(grid.querySelectorAll('.achv-card'), (el) => {
      el.addEventListener('click', () => openAchvDetail(el.getAttribute('data-id')));
    });
  }
  function closeAchvDetail() {
    const el = $('achv-detail');
    if (el) el.classList.add('hidden');
  }
  function openAchvDetail(id) {
    const el = $('achv-detail');
    if (!el || !achv) return;
    const cat = achv.catalog();
    if (!cat) return;
    const def = cat.achievements.find((a) => a.id === id);
    if (!def) return;
    const st = achv.state();
    const unlocked = st.unlocks[id] !== undefined;
    const hits = achv.hitCount(id);
    const col = achv.collectionInfo(def);
    const wits = achv.witnessesOf(id);
    const catName = cat.categories.find((c) => c.id === def.category);
    const hide = def.hidden && !unlocked;
    let html = '<div class="achv-sheet">' +
      '<div class="mhead"><span class="micon">' + (hide ? '❓' : esc(def.icon)) + '</span>' +
      '<div><h3>' + (hide ? '???' : esc(def.name)) + '</h3>' +
      '<div class="meta">' + esc(catName ? catName.name : def.category) + ' · ' +
      achvRarityLabel(def.rarity) + ' · ' + def.points + ' 点 · <code>' + esc(def.id) + '</code></div></div></div>' +
      '<div class="mdesc">' + (hide ? '隐藏成就，解锁后揭晓。' : esc(def.desc)) + '</div>';
    if (unlocked) {
      html += '<div class="box"><div><b>解锁时间</b>：' + achvFmt(st.unlocks[id]) + '</div>' +
        (hits > 0 ? '<div><b>达成次数</b>：已达成 ' + hits + ' 次</div>' : '') + '</div>';
    } else {
      const pct = achv.collectionPercent(def);
      html += '<div class="box"><div><b>进度</b>：' + esc(achv.progressText(def) || '未解锁') +
        (pct != null ? '（' + pct + '%）' : '') + '</div></div>';
    }
    if (col) {
      const pct = Math.round(col.percent * 100);
      const total = col.missing.length ? col.collected.length + col.missing.length : 0;
      html += '<div class="box"><div><b>子进度</b>：已收集 ' + col.collected.length +
        (total ? ' / ' + total : '') + '（' + pct + '%）</div><div class="chips">' +
        col.collected.map((it) => '<span class="achv-pill">' + esc(it.name) +
          (it.count > 1 ? ' ×' + it.count : '') +
          (it.firstAt > 0 ? ' · ' + achvDay(it.firstAt) : '') + '</span>').join('') +
        col.missing.map((m) => '<span class="achv-pill miss">' + esc(m) + '</span>').join('') +
        '</div></div>';
    }
    if (wits.length) {
      html += '<div class="box"><div><b>相关卡片（' + wits.length + '）</b></div>' +
        wits.slice().reverse().map((w) => '<div class="achv-wit"><span class="t">' +
          achvFmt(w.t) + '</span><span>' + esc(w.s) + '</span></div>').join('') + '</div>';
    }
    html += '<div class="mfoot"><button id="achv-detail-close" class="btn" type="button">关闭</button></div></div>';
    el.innerHTML = html;
    el.classList.remove('hidden');
    $('achv-detail-close').addEventListener('click', closeAchvDetail);
  }
  function achvImportText(text) {
    if (!achv) return;
    const res = achv.importState(text, true);
    achvNote(res.message);
    if (res.ok) renderAchv();
  }
  function achvDownload() {
    if (!achv) return;
    const blob = new Blob([achv.exportJson(2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date();
    a.href = url;
    a.download = 'lbj-achievements-' + d.getFullYear() + achvPad2(d.getMonth() + 1) +
      achvPad2(d.getDate()) + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 500);
    achvNote('已导出成就 JSON（合并导入不会覆盖本机数据）');
  }

  /* ------------------------- card records import/export ------------------- */

  function cardsExportJson() {
    const lbj = state.lbjStore.entries.map((e) => ({
      hits: e.hits || 1,
      time: e.time,
      rssi: e.rssi,
      raw: (e.raw || []).map((p) => ({
        addr: p.addr, func: p.func, bcd: p.bcd,
        rssi: p.rssi == null ? e.rssi : p.rssi,
        time: p.time || e.time,
      })),
    })).filter((c) => c.raw.length);
    const tdcs = state.tdcsStore.entries.map((e) => ({
      hits: e.hits || 1,
      time: e.time,
      rssi: e.rssi,
      raw: Array.from(e.raw || []),
    })).filter((c) => c.raw.length >= 45);
    return JSON.stringify({
      kind: 'lbj-cards', schema: 1, exportedAt: Date.now(), lbj, tdcs,
    }, null, 2);
  }

  function cardsDownload() {
    const blob = new Blob([cardsExportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date();
    a.href = url;
    a.download = 'lbj-cards-' + d.getFullYear() + achvPad2(d.getMonth() + 1) +
      achvPad2(d.getDate()) + '.json';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 500);
    achvNote('已导出 LBJ/TDCS 卡片 JSON');
  }

  function cardsImportText(text) {
    let obj;
    try { obj = JSON.parse(String(text || '')); } catch (e) {
      return { ok: false, message: '卡片文件不是有效 JSON' };
    }
    if (!obj || obj.kind !== 'lbj-cards' || (!Array.isArray(obj.lbj) && !Array.isArray(obj.tdcs))) {
      return { ok: false, message: '不是卡片数据（需要 lbj-cards JSON）' };
    }
    const touchedLbj = [];
    const touchedTdcs = [];
    for (const card of obj.lbj || []) {
      let ent = null;
      const pages = (card.raw || []).slice()
        .sort((a, b) => (a.time || 0) - (b.time || 0));
      for (const p of pages) {
        if (!p || typeof p.bcd !== 'string') continue;
        ent = state.lbjStore.upsert({
          addr: p.addr, func: p.func, bcd: p.bcd, len: p.bcd.length,
          err: 0, cor: 0, time: p.time || card.time || Date.now(),
          rssi: p.rssi == null ? (card.rssi || 0) : p.rssi, tMs: 0, wave: null,
        });
      }
      if (ent) {
        ent.hits = Math.max(ent.hits || 1, card.hits || 1);
        touchedLbj.push(ent);
      }
    }
    for (const card of obj.tdcs || []) {
      if (!Array.isArray(card.raw) || card.raw.length < 45) continue;
      const m = RailTdcs.parse(new Uint8Array(card.raw));
      if (!m) continue;
      m.time = card.time || Date.now();
      m.rssi = card.rssi || 0;
      m.tMs = 0;
      m.wave = null;
      const ent = state.tdcsStore.upsert(m);
      ent.hits = Math.max(ent.hits || 1, card.hits || 1);
      touchedTdcs.push(ent);
    }
    saveState();
    if (achv && achv.catalog()) {
      for (const ent of touchedLbj) achv.onLbj(ent, null, true, true);
      for (const ent of touchedTdcs) achv.onTdcs(ent, null, true, true);
    }
    scheduleTables();
    if (state.tab === 'achv') renderAchv();
    render();
    return {
      ok: true,
      message: '已合并卡片：LBJ ' + touchedLbj.length + ' 张，TDCS ' + touchedTdcs.length + ' 张',
    };
  }

  $('btn-connect').addEventListener('click', connect);
  $('btn-disconnect').addEventListener('click', disconnect);
  /* Phones have no Web Serial: hide the USB button instead of failing on
   * every tap, and point the operator at Bluetooth. */
  if (!('serial' in navigator)) {
    const usbBtn = $('btn-connect');
    if (usbBtn) {
      usbBtn.hidden = true;
      usbBtn.disabled = true;
    }
    note('手机请点“连接蓝牙”（需 HTTPS）；电脑可用 USB 或蓝牙');
  }
  const btnBle = $('btn-ble');
  if (btnBle) {
    btnBle.disabled = !RailBle.supported();
    if (btnBle.disabled) {
      btnBle.title = '这个浏览器不支持 Web Bluetooth（Chrome / Edge，HTTPS）';
    } else {
      btnBle.title = '通过蓝牙（BLE）连接电台';
      btnBle.addEventListener('click', connectBle);
    }
  }
  const btnLbj = $('btn-lbj');
  const btnTdcs = $('btn-tdcs');
  if (btnLbj) btnLbj.addEventListener('click', () => { requestMode(0); });
  if (btnTdcs) btnTdcs.addEventListener('click', () => { requestMode(1); });
  const btnImportLbj = $('btn-import-lbj-log');
  const btnImportTnc = $('btn-import-tnc-log');
  if (btnImportLbj) btnImportLbj.addEventListener('click', () => { void importRadioLog('lbj'); });
  if (btnImportTnc) btnImportTnc.addEventListener('click', () => { void importRadioLog('tnc'); });
  $('btn-geo').addEventListener('click', () => {
    if (!navigator.geolocation) {
      note('浏览器不支持定位');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => setPos(p.coords.latitude, p.coords.longitude),
      (e) => note('定位失败：' + e.message),
      { enableHighAccuracy: true, timeout: 10000 });
  });
  document.addEventListener('selectionchange', () => {
    if (state.tablesDeferred && !selectionInside()) {
      state.tablesDeferred = false;
      note(state.connected ? '已连接，等待电台数据...' : '');
      renderTables();
    }
  });
  for (const b of document.querySelectorAll('.tab')) {
    b.addEventListener('click', () => setTab(b.dataset.tab));
  }

  if (state.pos) {
    const btn = $('btn-geo');
    if (btn) {
      btn.textContent = '已定位';
      btn.classList.add('ok');
    }
  }

  if (globalThis.RailMap && $('map-view')) {
    state.mapCtrl = RailMap.create({
      viewport: $('map-view'),
      tiles: $('map-tiles'),
      overlay: $('map-overlay'),
      status: $('map-status'),
      zoomIn: $('map-zoom-in'),
      zoomOut: $('map-zoom-out'),
      fitBtn: $('map-fit'),
      /* Offline page: never touch the network unless the operator asks for it. */
      tilesEnabled: false,
      onSelect: onMapSelect,
    });
  }
  const mapOnline = $('map-online');
  if (mapOnline) {
    mapOnline.checked = false;
    mapOnline.addEventListener('change', (ev) => {
      if (!state.mapCtrl) return;
      state.mapCtrl.setTiles(!!ev.target.checked);
      if (ev.target.checked) note('正在加载在线地图（会向高德请求瓦片）');
    });
  }
  const showRaw = $('show-rawonly');
  if (showRaw) {
    showRaw.checked = state.showRawOnly;
    showRaw.addEventListener('change', (ev) => {
      state.showRawOnly = !!ev.target.checked;
      scheduleTables();
    });
  }
  const showAll = $('show-all');
  if (showAll) {
    showAll.checked = state.showAll;
    showAll.addEventListener('change', (ev) => {
      state.showAll = !!ev.target.checked;
      if (state.detail.open && state.mapCtrl && state.detail.kind === 'lbj') {
        state.mapCtrl.setData(mapTracks(), state.pos);
      }
    });
  }
  if ($('btn-detail-close')) {
    $('btn-detail-close').addEventListener('click', closeDetail);
  }
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && state.detail.open) closeDetail();
  });

  const debugCopyBtn = $('btn-debug-copy');
  if (debugCopyBtn) {
    debugCopyBtn.addEventListener('click', async () => {
      const text = debugLog.dump();
      try {
        await navigator.clipboard.writeText(text);
        note('调试日志已复制');
      } catch (e) {
        note('复制失败，请在日志里手动选择');
      }
    });
  }
  const debugClearBtn = $('btn-debug-clear');
  if (debugClearBtn) {
    debugClearBtn.addEventListener('click', () => {
      debugLog.clear();
      scheduleDebug();
    });
  }

  if (achv) {
    const achvImp = $('achv-import-btn');
    if (achvImp) {
      achvImp.addEventListener('click', () => {
        const f = $('achv-file');
        if (f) f.click();
      });
    }
    const achvFile = $('achv-file');
    if (achvFile) {
      achvFile.addEventListener('change', (ev) => {
        const f = ev.target.files && ev.target.files[0];
        if (!f) return;
        const reader = new FileReader();
        reader.onload = () => { achvImportText(String(reader.result || '')); };
        reader.onerror = () => achvNote('读取文件失败');
        reader.readAsText(f);
        ev.target.value = '';
      });
    }
    const achvExp = $('achv-export-btn');
    if (achvExp) achvExp.addEventListener('click', achvDownload);
    const cardImp = $('cards-import-btn');
    if (cardImp) {
      cardImp.addEventListener('click', () => {
        const f = $('cards-file');
        if (f) f.click();
      });
    }
    const cardFile = $('cards-file');
    if (cardFile) {
      cardFile.addEventListener('change', (ev) => {
        const f = ev.target.files && ev.target.files[0];
        if (!f) return;
        const reader = new FileReader();
        reader.onload = () => {
          const res = cardsImportText(String(reader.result || ''));
          achvNote(res.message);
        };
        reader.onerror = () => achvNote('读取卡片文件失败');
        reader.readAsText(f);
        ev.target.value = '';
      });
    }
    const cardExp = $('cards-export-btn');
    if (cardExp) cardExp.addEventListener('click', cardsDownload);
    const ttBtn = $('achv-load-tt');
    if (ttBtn) ttBtn.addEventListener('click', achvLoadTimetable);
    const search = $('achv-search');
    if (search) {
      search.addEventListener('input', () => {
        achvQuery = search.value;
        renderAchvGrid();
      });
    }
    const statusSel = $('achv-status');
    if (statusSel) {
      statusSel.value = achvStatus;
      statusSel.addEventListener('change', () => {
        achvStatus = statusSel.value || 'all';
        renderAchvGrid();
      });
    }
    const recToggle = $('achv-records-toggle');
    if (recToggle) {
      recToggle.addEventListener('click', () => {
        achvRecordsCollapsed = !achvRecordsCollapsed;
        try { localStorage.setItem(ACHV_REC_KEY, achvRecordsCollapsed ? '1' : '0'); } catch (e) { /* ignore */ }
        applyAchvRecordsCollapsed();
      });
    }
    const detail = $('achv-detail');
    if (detail) {
      detail.addEventListener('click', (ev) => {
        if (ev.target === detail) closeAchvDetail();
      });
    }
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closeAchvDetail();
    });
  }

  updateControls();
  render();

  function tickClock() {
    const el = $('chip-clock');
    if (el) el.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const age = $('chip-age');
    if (age) {
      if (!state.connected) {
        age.textContent = '';
        age.hidden = true;
      } else {
        age.hidden = false;
        if (!state.lastReportMs) {
          age.textContent = '无记录';
        } else {
          const s = Math.max(0, Math.round((Date.now() - state.lastReportMs) / 1000));
          age.textContent = s < 1 ? '刚收到' : s + ' s 前';
        }
      }
    }
  }

  /* Phones suspend BLE while the tab is in the background.  Pause the K-head
   * poll (and stop overlapping writes) while hidden, then re-handshake and
   * resume polling when the page comes back. */
  document.addEventListener('visibilitychange', () => {
    if (!state.connected || !state.link) return;
    const ble = state.link.kind === 'ble';
    if (document.hidden) {
      if (ble) {
        state.pausedHidden = true;
        stopPolling();
      }
      return;
    }
    if (!state.pausedHidden) return;
    state.pausedHidden = false;
    if (ble) {
      identify().then((proto) => {
        if (proto === 'bits' && state.connected) {
          note('蓝牙已恢复，但电台没有应答，可点“重新连接”');
        }
      }).catch(() => {});
    } else {
      startPolling();
    }
  });
  tickClock();
  const clockTimer = setInterval(tickClock, 1000);
  if (clockTimer && clockTimer.unref) clockTimer.unref();

  /* Exposed for the Node UI smoke test and for browser-side debugging. */
  globalThis.RailTncApp = {
    state, onFrame, onVcpMessage, onStockMessage, onReport, poll, startPolling,
    awaitDevInfo, identify, handshake, handshakeStock,
    achv, openAchvTab, renderAchv, loadAchvCatalog, loadAchvRail,
    render, renderTables, scheduleTables, connect, connectBle, disconnect,
    sendCommand, sendBytes, updateControls, drawRssi, setPos, clearPos,
    selectionInside, saveState, writeState, packStore, restoreStore, drawWave,
    openDetail, closeDetail, renderRouteColumn, onMapSelect, mapTracks,
    trainKeyOf, ensureMapData, linkLabel, endSession,
    debugLog, renderDebug, scheduleDebug, tdcsDisplay, lbjTrain, shownSpeed, shownKm,
  };

  /* Radio-settings page transport.  Kept separate from RailTncApp so the page
   * module can use it without knowing the TNC internals. */
  globalThis.RailSettingsHost = {
    state, sendBytes, vcpRequest, beginRadioSession,
    readEepromRange, writeEepromRange,
    readFlashRange, eraseFlashSector, writeFlashRange,
    rebootRadio, stopPolling, startPolling, note,
  };
  if (globalThis.RailRadioSettings) {
    globalThis.RailRadioSettings.init(globalThis.RailSettingsHost);
  }
})();
