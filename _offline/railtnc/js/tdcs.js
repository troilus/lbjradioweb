/* TDCS (TB/T 3325-2013 A-class) framer and field parser.
 *
 * A direct port of App/apps/tdcsrx/tdcs_dec.c and the resident
 * App/app/tdcs_dual.c: 31/32-bit sync (normal and inverted), 26-bit
 * BCH(26,16) codewords, the 45-byte A-class frame, CRC-16 and the 18 fields.
 * The page runs one framer per slicer; the first CRC-good frame wins and the
 * duplicates from the other slicers are folded into the same entry.
 */
(function (global) {
  'use strict';

  const TDCS_SYNC = 0x0DD4259F;
  const TDCS_SYNC31_INV = 0x722BDA60;
  const TDCS_SYNC32_INV = 0xF22BDA60;
  const TDCS_BCH_GEN = 0x05B9;
  const FRAME_BYTES = 45;
  const CW_BITS = 26;
  const CW_COUNT = 23;
  const FRAME_PAD = 46;

  const pc32 = (global.RailProtocol && global.RailProtocol.pc32) ||
    function (x) {
      x = x - ((x >>> 1) & 0x55555555);
      x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
      x = (x + (x >>> 4)) & 0x0F0F0F0F;
      return ((x * 0x01010101) >>> 24) & 0xFF;
    };
  const waveWindow = (global.RailProtocol && global.RailProtocol.waveWindow) ||
    function () { return null; };

  function bchSyn(cw) {
    let r = cw & 0x3FFFFFF;
    for (let i = 25; i >= 10; i--) {
      if ((r >>> i) & 1) r ^= TDCS_BCH_GEN << (i - 10);
    }
    return r & 0x3FF;
  }

  const SYN1 = new Uint16Array(CW_BITS);
  for (let p = 0; p < CW_BITS; p++) SYN1[p] = bchSyn(1 << p);

  function bchDecode(cw) {
    const s = bchSyn(cw);
    if (!s) return { data: (cw >>> 10) & 0xFFFF, err: 0 };
    for (let p = 0; p < CW_BITS; p++) {
      if (SYN1[p] !== s) continue;
      return { data: ((cw ^ (1 << p)) >>> 10) & 0xFFFF, err: 1 };
    }
    for (let p = 0; p < CW_BITS; p++) {
      for (let q = p + 1; q < CW_BITS; q++) {
        if ((SYN1[p] ^ SYN1[q]) !== s) continue;
        return { data: ((cw ^ (1 << p) ^ (1 << q)) >>> 10) & 0xFFFF, err: 1 };
      }
    }
    return { data: (cw >>> 10) & 0xFFFF, err: 2 };
  }

  /* Same erasure retry as the LBJ decoder: flip each marginal bit and let the
   * hard decoder try again.  The resident TDCS decoder is hard-only, so this
   * is where the page can beat it on a weak frame. */
  function bchDecodeSoft(cw, conf) {
    const r = bchDecode(cw);
    if (r.err < 2 || !conf) return r;
    let tries = 0;
    for (let i = 0; i < CW_BITS && tries < 8; i++) {
      if (conf[i]) continue;
      tries++;
      const r2 = bchDecode((cw ^ (1 << i)) >>> 0);
      if (r2.err < 2) return { data: r2.data, err: 1 };
    }
    return r;
  }

  function crc16(f, n) {
    let crc = 0;
    for (let i = 0; i < n; i++) {
      crc ^= f[i] << 8;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x8000)
          ? (((crc << 1) ^ 0x1021) & 0xFFFF)
          : ((crc << 1) & 0xFFFF);
      }
    }
    return crc;
  }

  const SIG = ['始发车', '编组站', '出站', '进站', '通过', '预告', '容许'];
  const CREW = ['本务 货', '本务 客', '补机 货', '补机 客'];

  function sigName(v) { return (v < 7) ? SIG[v] : '未知'; }
  function sigTypeName(v) { return (v >= 2 && v < 7) ? SIG[v] : '未知'; }
  function crewName(v) { return CREW[v & 3]; }

  function parse(f) {
    if (!f || f.length < FRAME_BYTES) return null;
    if (f[0] !== 0x0C || f[1] !== 43 || f[10] !== 32) return null;
    const test = (f[7] === 0xFF && f[8] === 0xFF && f[9] === 0xFF);
    if (!test && (f[7] !== 0x1F || f[8] !== 0x8C || f[9] !== 0x30)) return null;
    if ((f[1] + 2) !== (f[10] + 13)) return null;
    const rx = (f[43] << 8) | f[44];
    if (crc16(f, FRAME_BYTES - 2) !== rx) return null;

    const p = 11;
    const m = {};
    m.sig = f[p] & 0x0F;
    m.sigType = f[p + 1] & 0x07;
    m.crew = f[p + 2] & 0x03;
    m.cls = [f[p + 3], f[p + 4], f[p + 5], f[p + 6]];
    m.trainNo = f[p + 7] | (f[p + 8] << 8) | (f[p + 9] << 16);
    m.locoType = f[p + 10];
    m.locoExt = f[p + 11];
    m.locoNo = f[p + 12] | (f[p + 13] << 8);
    m.kmValid = !(f[p + 14] === 0xFF && f[p + 15] === 0xFF &&
                  f[p + 16] === 0xFF);
    m.kmNeg = !!(f[p + 16] & 0x80);
    m.kmInc = !!(f[p + 16] & 0x40);
    m.kmAbs = f[p + 14] | (f[p + 15] << 8) | ((f[p + 16] & 0x3F) << 16);
    m.speed = (f[p + 17] | (f[p + 18] << 8) | (f[p + 19] << 16)) & 0x3FF;
    m.weight = f[p + 20] | (f[p + 21] << 8);
    m.length10 = f[p + 22] | (f[p + 23] << 8);
    m.cars = f[p + 24];
    m.station = f[p + 25];
    m.stationExt = f[p + 26];
    m.section = f[p + 27];
    m.route = f[p + 28];
    m.driver = f[p + 29] | (f[p + 30] << 8);
    m.driverExt = f[p + 31];
    m.test = test;
    m.crcOk = true;
    m.raw = Array.from(f.slice(0, FRAME_BYTES));
    return m;
  }

  class TdcsFramer {
    constructor(onMsg) {
      this.onMsg = onMsg;
      this.frame = new Uint8Array(FRAME_PAD);
      this.cb = new Uint8Array(CW_BITS);
      this.reset();
    }

    reset() {
      this.sr = 0;
      this.state = 0;
      this.inv = 0;
      this.bits = 0;
      this.cw = 0;
      this.cwBits = 0;
      this.cwIndex = 0;
      this.totalCw = 0;
      this.nbytes = 0;
      this.words = 0;
      this.fixed = 0;
      this.nowMs = 0;
      this.syncMs = 0;
    }

    bit(b, conf) {
      this.sr = ((this.sr << 1) | (b & 1)) >>> 0;
      this.bits++;

      if (this.state === 0) {
        const w31 = this.sr & 0x7FFFFFFF;
        const e31n = pc32((w31 ^ TDCS_SYNC) >>> 0);
        const e31i = pc32((w31 ^ TDCS_SYNC31_INV) >>> 0);
        const e32n = pc32((this.sr ^ TDCS_SYNC) >>> 0);
        const e32i = pc32((this.sr ^ TDCS_SYNC32_INV) >>> 0);

        let best = e31n;
        let inv = 0;
        if (e31i < best) { best = e31i; inv = 1; }
        if (e32n < best) { best = e32n; inv = 0; }
        if (e32i < best) { best = e32i; inv = 1; }

        if (best <= 2) {
          this.inv = inv;
          this.state = 1;
          this.bits = 0;
          this.syncMs = this.nowMs;
          this.cw = 0;
          this.cwBits = 0;
          this.cwIndex = 0;
          this.totalCw = 0;
          this.nbytes = 0;
        }
        return;
      }

      this.cb[this.cwBits] = (conf === undefined) ? 1 : (conf & 1);
      const bit = this.inv ? (b ^ 1) : b;
      this.cw = ((this.cw << 1) | bit) >>> 0;
      if (++this.cwBits < CW_BITS) return;
      this.cwBits = 0;

      const dec = bchDecodeSoft(this.cw, this.cb);
      this.cw = 0;
      this.words++;
      if (dec.err) this.fixed++;

      if (this.nbytes + 2 <= FRAME_PAD) {
        this.frame[this.nbytes++] = (dec.data >>> 8) & 0xFF;
        this.frame[this.nbytes++] = dec.data & 0xFF;
      }
      this.cwIndex++;

      if (this.cwIndex === 1) {
        if (this.frame[0] !== 0x0C || this.frame[1] !== 43) {
          this.state = 0;
          return;
        }
        this.totalCw = ((this.frame[1] + 3) / 2) | 0;
        if (this.totalCw < 2 || this.totalCw > CW_COUNT) {
          this.state = 0;
          return;
        }
      }

      if (this.cwIndex >= this.totalCw) {
        this.state = 0;
        const m = parse(this.frame.subarray(0, this.nbytes));
        if (m) {
          m.t0 = this.syncMs;
          if (this.onMsg) this.onMsg(m);
        }
      }
    }

    /* The last BCH codeword can be one bit short when the carrier drops; the
     * resident tdcs_flush() feeds two zero bits to complete it. */
    flush() {
      if (this.state) {
        this.bit(0);
        this.bit(0);
      }
    }
  }

  /* Four class letters from the frame.  A weak frame can leave fewer than two
   * printable characters; merging must not blank out the good ones the card
   * already has (the app keeps its old train class the same way). */
  function clsOk(cls) {
    if (!Array.isArray(cls)) return false;
    let n = 0;
    for (const c of cls) if (c >= 0x20 && c < 0x7F) n++;
    return n >= 2;
  }

  function sameRaw(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  class TdcsStore {
    constructor() {
      this.entries = [];
      this.raw = [];
      this.nextId = 1;
      this.version = 0;
    }

    clear() {
      this.entries.length = 0;
      this.raw.length = 0;
      this.nextId = 1;
      this.version = (this.version || 0) + 1;
    }

    /* One card per train number, like the Android app: the radio repeats the
     * same frame every time the train reports, and the old 500 ms window made
     * each report start a new row (and only refreshed time/RSSI, leaving the
     * speed and km post of the first frame on screen).  The newest frame now
     * overwrites the card; a number that failed to decode (0) still gets its
     * own row. */
    upsert(m) {
      const now = m.time;
      this.lastPageAdded = true;
      if (m.trainNo > 0) {
        const last = this.entries.find((x) => x.trainNo === m.trainNo);
        if (last) {
          const cls = clsOk(m.cls) ? m.cls : last.cls;
          Object.assign(last, m, {
            cls, id: last.id, time: now, hits: (last.hits || 1) + 1,
            firstTime: last.firstTime || last.time || now,
          });
          this.version = (this.version || 0) + 1;
          this.pushRaw(m, last);
          return last;
        }
      }
      const e = Object.assign({}, m);
      e.id = this.nextId++;
      e.time = now;
      e.firstTime = now;
      e.hits = 1;
      this.entries.unshift(e);
      this.pushRaw(m, e);
      if (this.entries.length > 500) this.entries.length = 500;
      this.version = (this.version || 0) + 1;
      return e;
    }

    /* Raw tab: every *distinct* frame, even when it merged into an existing
     * card.  Identical repeats are skipped (the Android card de-duplicates its
     * raw pages the same way); a snapshot, not the entry itself, because the
     * entry keeps being overwritten by newer frames. */
    pushRaw(m, ent) {
      const snap = Object.assign({}, m);
      snap.id = ent.id;
      snap.time = ent.time;
      snap.hits = ent.hits;
      const prev = this.raw[0];
      if (prev && prev.trainNo === snap.trainNo && sameRaw(prev.raw, snap.raw)) {
        return;
      }
      this.raw.unshift(snap);
      if (this.raw.length > 200) this.raw.length = 200;
    }

    /* Older page loads (and the 500 ms rule) left several rows for one train
     * in localStorage.  Fold them into the newest row on load, keeping its id
     * so the "new card" flash stays off for restored data. */
    coalesce() {
      if (!this.entries.length) return 0;
      const keep = [];
      const seen = new Map();
      const sorted = this.entries.slice()
        .sort((a, b) => (b.time || 0) - (a.time || 0));
      for (const e of sorted) {
        /* Radio-log imports are snapshots, not live reports: never fold them
         * into a live card or into another imported record. */
        if (e.imported) { keep.push(e); continue; }
        const key = e.trainNo > 0 ? 'n' + e.trainNo : 'i' + e.id;
        const first = seen.get(key);
        if (!first) {
          seen.set(key, e);
          keep.push(e);
          continue;
        }
        first.hits = (first.hits || 1) + (e.hits || 1);
        const ft = e.firstTime || e.time || 0;
        if (ft > 0 && (!(first.firstTime > 0) || ft < first.firstTime)) first.firstTime = ft;
        if (!clsOk(first.cls) && clsOk(e.cls)) first.cls = e.cls;
      }
      const removed = this.entries.length - keep.length;
      this.entries = keep;
      if (removed) this.version = (this.version || 0) + 1;
      return removed;
    }
  }

  class TdcsDecoder {
    constructor(store) {
      this.store = store;
      this.frame = null;
      this.counters = { frames: 0, words: 0, fixed: 0 };
      this.hist = [];
      this.framers = [];
      for (let i = 0; i < 3; i++) {
        this.framers.push(new TdcsFramer((m) => this.onMsg(m)));
      }
    }

    push(bits, soft, frame) {
      this.frame = frame;
      if (frame && frame.tMs) {
        const block = { tMs: frame.tMs, bits: [] };
        for (let i = 0; i < 3; i++)
          block.bits.push(new Uint8Array(bits[i] || []));
        this.hist.push(block);
        if (this.hist.length > 60) this.hist.shift();   /* ~6 s */
      }
      for (let i = 0; i < bits.length && i < 3; i++) {
        const arr = bits[i];
        const cf = soft && soft[i] ? soft[i] : null;
        const fr = this.framers[i];
        fr.nowMs = frame ? frame.tMs : 0;
        for (let k = 0; k < arr.length; k++)
          fr.bit(arr[k], cf ? cf[k] : 1);
      }
    }

    end() {
      for (const fr of this.framers) fr.flush();
    }

    /* A framer that synced on noise (or lost its carrier mid-frame) stays in
     * state until totalCw codewords arrive; the block stream never stops, so
     * it can sit there for a long time.  Flush it and drop it. */
    stall() {
      for (const fr of this.framers) {
        if (!fr.state) continue;
        fr.flush();
        if (fr.state) fr.reset();
      }
    }

    reset() {
      for (const fr of this.framers) fr.reset();
      this.hist.length = 0;
    }

    onMsg(m) {
      if (global.RailProtocol.blockedTrain(m.trainNo)) return;
      m.time = Date.now();
      m.rssi = this.frame ? this.frame.rssi : 0;
      m.tMs = this.frame ? this.frame.tMs : 0;
      m.wave = waveWindow(this.hist, m.t0, m.tMs);
      if (m.wave) m.wave.sync = 0;
      this.counters.frames++;
      this.store.upsert(m);
    }
  }

  const api = {
    TdcsFramer, TdcsDecoder, TdcsStore, parse, crc16, bchSyn, bchDecode,
    bchDecodeSoft, SIG, CREW, sigName, sigTypeName, crewName, FRAME_BYTES,
  };
  global.RailTdcs = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
