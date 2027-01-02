/* LBJ / POCSAG 1200-baud decoder and LBJ field parser.
 *
 * A direct port of App/apps/lbj/lbj_dec.c (BCH 31,21 with 1- and 2-bit
 * correction, parity check, sync/idle/batch state machine) plus the LBJ
 * short/detail/merged field layout from App/apps/lbj/lbj_app.c and the
 * resident history merge.  The page has no 4 KiB limit, so it keeps the full
 * 2-bit BCH the overlay app could not.
 */
(function (global) {
  'use strict';

  const POC_SYNC = 0x7CD215D8;
  const POC_IDLE = 2055848343;
  const SYNC_ERR = 2;
  const CWMAX = 14;
  const ALPHABET = '0123456789*U -)(';

  const DET_NIB = 50;
  const DET_MERGED = 65;
  const DET_MIN = 15;

  const pc32 = (global.RailProtocol && global.RailProtocol.pc32) ||
    function (x) {
      x = x - ((x >>> 1) & 0x55555555);
      x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
      x = (x + (x >>> 4)) & 0x0F0F0F0F;
      return ((x * 0x01010101) >>> 24) & 0xFF;
    };
  const waveWindow = (global.RailProtocol && global.RailProtocol.waveWindow) ||
    function () { return null; };
  const findPocsagSync = (global.RailProtocol && global.RailProtocol.findPocsagSync) ||
    function () { return null; };

  function bchSyn(d31) {
    let r = 0;
    for (let i = 31; i-- > 0;) {
      const fb = (r >>> 9) & 1;
      r = ((r << 1) | ((d31 >>> i) & 1)) & 0x3FF;
      if (fb) r ^= 873;
    }
    return r;
  }

  const SYN1 = new Uint16Array(31);
  for (let p = 0; p < 31; p++) SYN1[p] = bchSyn(1 << p);

  function bchDec(cw) {
    const d31 = (cw >>> 1) & 0x7FFFFFFF;
    const s = bchSyn(d31);
    if (!s) {
      if (pc32(cw) & 1) return { out: (cw ^ 1) >>> 0, st: 1 };
      return { out: cw >>> 0, st: 0 };
    }
    for (let p = 0; p < 31; p++) {
      if (SYN1[p] !== s) continue;
      const c = ((((d31 ^ (1 << p)) >>> 0) << 1) | (cw & 1)) >>> 0;
      if ((pc32(c) & 1) === 0) return { out: c, st: 1 };
      return { out: (c ^ 1) >>> 0, st: 1 };
    }
    for (let p = 0; p < 31; p++) {
      for (let q = p + 1; q < 31; q++) {
        if ((SYN1[p] ^ SYN1[q]) !== s) continue;
        const c = ((((d31 ^ (1 << p) ^ (1 << q)) >>> 0) << 1) | (cw & 1)) >>> 0;
        if ((pc32(c) & 1) === 0) return { out: c, st: 1 };
      }
    }
    return { out: cw >>> 0, st: 2 };
  }

  /* The resident's bch_dec_soft(): a word the two-bit BCH could not repair is
   * usually a three-error word, and the slicer knows which bits were marginal.
   * Flip each marginal bit and let the hard decoder try again.  With three
   * errors only a real error bit can bring the word within the two-bit
   * correction radius, so this cannot pick a wrong neighbour; without the
   * confidence a blind flip would. */
  function bchDecSoft(cw, conf) {
    const r = bchDec(cw);
    if (r.st < 2 || !conf) return r;
    let tries = 0;
    for (let i = 0; i < 32 && tries < 8; i++) {
      if (conf[i]) continue;
      tries++;
      const r2 = bchDec((cw ^ (1 << (31 - i))) >>> 0);
      if (r2.st < 2) return { out: r2.out, st: 1 };
    }
    return r;
  }

  class LbjRx {
    constructor(onMsg) {
      this.onMsg = onMsg;
      this.cws = new Uint32Array(CWMAX);
      this.cb = new Uint8Array(32);
      this.reset();
    }

    reset() {
      this.sr = 0;
      this.state = 0;
      this.pol = 0;
      this.wc = 0;
      this.fp = 0;
      this.nb = 0;
      this.n = 0;
      this.inmsg = 0;
      this.err = 0;
      this.cor = 0;
      this.addr = 0;
      this.func = 0;
      this.hunt = 0;
      this.nowMs = 0;
      this.addrMs = 0;
      this.syncMs = 0;
    }

    flush() {
      this.inmsg = 0;
      if (!this.n) return;
      let bcd = '';
      for (let i = 0; i < this.n; i++) {
        if (!this.cws[i]) {
          bcd += '?????';
          continue;
        }
        const d20 = (this.cws[i] >>> 11) & 0xFFFFF;
        for (let n = 0; n < 5; n++) {
          const v = (d20 >>> (16 - n * 4)) & 0xF;
          const rev = ((v & 1) << 3) | ((v & 2) << 1) |
                      ((v & 4) >>> 1) | ((v & 8) >>> 3);
          bcd += ALPHABET[rev];
        }
      }
      this.n = 0;
      this.onMsg({
        addr: this.addr,
        func: this.func,
        bcd,
        len: bcd.length,
        err: this.err,
        cor: this.cor,
        t0: this.syncMs || this.addrMs,
      });
    }

    bit(b, conf) {
      this.sr = ((this.sr << 1) | (b & 1)) >>> 0;

      if (this.state === 0) {
        const e = pc32((this.sr ^ POC_SYNC) >>> 0);
        if (e <= SYNC_ERR) {
          this.pol = 1;
          this.state = 1;
          this.wc = this.fp = this.nb = 0;
          this.hunt = 0;
          /* The batch's sync is where the raw page's waveform must start: on
           * a continuous block stream the address word can sit 500 ms later,
           * and the stream is not aligned to the sync any more. */
          this.syncMs = this.nowMs;
        } else if (e >= 32 - SYNC_ERR) {
          this.pol = 0;
          this.state = 1;
          this.wc = this.fp = this.nb = 0;
          this.hunt = 0;
          this.syncMs = this.nowMs;
        } else if (this.inmsg) {
          if (++this.hunt > 64) this.flush();
        }
        return;
      }

      this.cb[this.nb] = (conf === undefined) ? 1 : (conf & 1);
      if (++this.nb < 32) return;
      this.nb = 0;

      const raw = this.pol ? this.sr : (~this.sr >>> 0);
      const dec = bchDecSoft(raw, this.cb);
      const cor = dec.out;
      const st = dec.st;

      this.fp++;
      this.wc++;

      if (pc32((cor ^ POC_SYNC) >>> 0) <= SYNC_ERR) {
        this.wc = this.fp = 0;
      } else if (pc32((cor ^ POC_IDLE) >>> 0) <= SYNC_ERR) {
        if (this.inmsg) this.flush();
      } else if (!(cor >>> 31)) {
        if (this.inmsg) this.flush();
        this.func = (cor >>> 11) & 3;
        this.addr = (((cor >>> 13) & 0x3FFFF) * 8 +
                     ((this.fp - 1) >>> 1)) >>> 0;
        this.addrMs = this.nowMs;
        this.n = 0;
        this.inmsg = 1;
        this.err = (st === 2) ? 1 : 0;
        this.cor = (st === 1) ? 1 : 0;
      } else if (this.inmsg) {
        if (this.n < CWMAX) this.cws[this.n++] = (st === 2) ? 0 : cor;
        if (st === 2) this.err = 1;
        else if (st === 1) this.cor = 1;
      }

      if (this.wc >= 16) this.state = 0;
    }
  }

  function inLbj(a) { return ((a - 1233980) >>> 0) <= 40; }
  function isLbj(a) { return ((a - 1233999) >>> 0) <= 3; }
  function hasdet(a, len) {
    if (!isLbj(a)) return false;
    if (a >= 1234001) return len >= DET_MIN;
    return len >= DET_MERGED;
  }

  const NIB = {
    '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
    '8': 8, '9': 9, '*': 10, 'U': 11, ' ': 12, '-': 13, ')': 14, '(': 15,
  };
  function nib(c) { return NIB[c] !== undefined ? NIB[c] : 0; }

  function digv(s, n) {
    let v = 0;
    for (let i = 0; i < n && i < s.length; i++) {
      const c = s[i];
      if (c >= '0' && c <= '9') v = v * 10 + (c.charCodeAt(0) - 48);
    }
    return v;
  }

  function bcdpad(s, n) {
    let any = false;
    for (let i = 0; i < n && i < s.length; i++) {
      const c = s[i];
      if (c === ' ') continue;
      if (c < '0' || c > '9') return false;
      any = true;
    }
    return any;
  }

  function putspd(s) {
    if (!bcdpad(s, 3)) return '-';
    return String(digv(s, 3));
  }

  function putkm(s) {
    let o = '';
    for (let i = 0; i < 4; i++) {
      const c = s[i];
      o += (c >= '0' && c <= '9') ? c : '0';
    }
    o += '.';
    const c = s[4];
    o += (c >= '0' && c <= '9') ? c : '0';
    return o;
  }

  function decodePref(d) {
    let p = '';
    for (let i = 0; i < 2; i++) {
      const v = (nib(d[i * 2]) << 4) | nib(d[i * 2 + 1]);
      p += (v > 0x20 && v < 0x7F) ? String.fromCharCode(v) : '';
    }
    return p;
  }

  /* Only the digit cells of the train field.  A page whose payload is filler
   * ("-----" = BCD nibble 13) must not become a train called "-----": the
   * prefix is borrowed from the last detail page, so the row used to read
   * "C-----" as if a train had been heard. */
  function digitsOf(s) {
    let o = '';
    for (let i = 0; i < s.length; i++) {
      if (s[i] >= '0' && s[i] <= '9') o += s[i];
    }
    return o;
  }

  function puttrain(sb, func, have, pref) {
    let s = pref || '';
    let any = false;
    if (have)
      for (let i = 0; i < 6; i++)
        if (sb[i] >= '0' && sb[i] <= '9') { any = true; break; }
    if (!any) {
      s += '--';
    } else {
      for (let i = 0; i < 6; i++) if (sb[i] !== ' ') s += sb[i];
    }
    s += ' ';
    s += func === 1 ? '下行' : func === 3 ? '上行' : '--';
    return s;
  }

  function putdms(s, dg, hemi) {
    if (!s || s.length < dg + 6) return null;
    for (let i = 0; i < dg + 6; i++) {
      if (s[i] < '0' || s[i] > '9') return null;
    }
    if (s[dg] > '5') return null;
    if (dg === 3 && s[0] > '1') return null;
    return s.slice(0, dg) + '-' + s.slice(dg, dg + 2) + '.' +
           s[dg + 2] + hemi;
  }

  function dmsToDeg(s, dg, hemi) {
    if (!s || s.length < dg + 6) return null;
    for (let i = 0; i < dg + 6; i++) {
      if (s[i] < '0' || s[i] > '9') return null;
    }
    if (s[dg] > '5') return null;
    const deg = parseInt(s.slice(0, dg), 10);
    const min = parseInt(s.slice(dg, dg + 2), 10) +
                parseInt(s[dg + 2], 10) / 10;
    let v = deg + min / 60;
    if (hemi === 'W' || hemi === 'S') v = -v;
    return v;
  }

  function decodeRoute(d) {
    /* Mirror the resident putrt(): the field is 4 GB2312 characters, but the
     * transmitter right-aligns a short name with ASCII spaces ("  渝怀线"),
     * and a noise/zero tail ends it.  Printable ASCII is kept (the old code
     * bailed out on the first 0x20 and reported no route at all). */
    const raw = [];
    for (let m = 0; m < 4; m++) {
      const k = 14 + 4 * m;
      const hi = (nib(d[k]) << 4) | nib(d[k + 1]);
      const lo = (nib(d[k + 2]) << 4) | nib(d[k + 3]);
      if (!hi || !lo) break;                    /* padding after the route */
      raw.push(hi, lo);
    }
    const bytes = [];
    for (let i = 0; i < raw.length;) {
      const hi = raw[i];
      const lo = raw[i + 1] || 0;
      if (hi >= 0xA1 && hi <= 0xF7 && lo >= 0xA1 && lo <= 0xFE) {
        i += 2;
        if (hi === 0xA1 && lo === 0xA1) continue;   /* ideographic space */
        bytes.push(hi, lo);
        continue;
      }
      if (hi >= 0x20 && hi < 0x7F) { bytes.push(hi); i++; continue; }
      bytes.push(0x3F);                         /* lost pair -> '?' */
      i += 2;
    }
    let s = '';
    if (bytes.length) {
      try {
        s = new TextDecoder('gbk').decode(new Uint8Array(bytes));
      } catch (e) {
        s = bytes.map((b) => String.fromCharCode(b)).join('');
      }
    }
    return s.replace(/^[\s?]+|[\s?]+$/g, '');
  }

  function modelName(code) {
    const M = global.RailLbjModels || {};
    return M[code] || '--';
  }

  /* The detail block's registration field is 8 BCD cells: digits, with the
   * unused leading/trailing cells sent as spaces.  A noise tail that padded a
   * short block never looks like this, so it cannot turn 1234000 into a
   * 65-character "merged" page. */
  function regOk(s) {
    if (!s || s.length < 8) return false;
    let digits = 0;
    for (let i = 0; i < 8; i++) {
      const c = s[i];
      if (c >= '0' && c <= '9') digits++;
      else if (c !== ' ') return false;
    }
    return digits >= 6;
  }

  /* "D" + "000846" -> "D846" (leading zeroes dropped), exactly like the
   * Android app's RailTrainType.displayTrain().  A bare number stays bare. */
  function displayTrain(prefix, digits) {
    const p = String(prefix || '').replace(/[^A-Za-z]/g, '');
    let d = String(digits == null ? '' : digits).replace(/[^0-9]/g, '');
    d = d.replace(/^0+/, '');
    if (!d) d = '0';
    return p ? p + d : d;
  }

  function entryTrainNo(e) {
    if (!e) return '--';
    if (e.trainKey) return displayTrain(e.pref, e.trainKey);
    if (e.sessTrainKey) return displayTrain(e.pref, e.sessTrainKey) + '*';
    return '--';
  }

  function entryShownSpeed(e) {
    if (!e) return '-';
    return e.speed && e.speed !== '-' ? e.speed : (e.sessSpeed || '-');
  }

  function entryShownKm(e) {
    if (!e) return '-';
    return e.km && e.km !== '-' ? e.km : (e.sessKm || '-');
  }

  function parseMsg(m, state) {
    const a = m.addr;
    const len = m.bcd.length;
    const b = m.bcd;
    /* Same classification as the Android app's RailRecord.lbj(): only the
     * four report addresses (1233999..1234002) carry short/detail halves;
     * the rest of the LBJ family is kept raw-only and never becomes a train. */
    const report = isLbj(a);
    const merged = report && len >= DET_MERGED;
    const detailPage = report && a >= 1234001 && len >= DET_MIN;
    const shortPage = report && a <= 1234000 && len >= DET_MIN;
    const hasDetail = merged || detailPage;
    const hasShort = merged || shortPage;
    const shortCells = merged ? b.slice(0, 15) : (hasShort ? b : '');
    const detailCells = merged ? b.slice(len - DET_NIB) : (hasDetail ? b : '');
    const d = detailCells;
    const sb = shortCells;

    const now = m.time || Date.now();
    const e = {
      addr: a,
      func: m.func,
      err: m.err,
      cor: m.cor,
      bcd: b,
      len,
      report,
      det: hasDetail,
      merged,
      hasShort,
      hasDetail,
      have: hasShort || hasDetail,
      time: now,
      rssi: m.rssi || 0,
      tMs: m.tMs || 0,
      wave: m.wave || null,
      lastShortTime: hasShort ? now : undefined,
      lastDetailTime: hasDetail ? now : undefined,
      dir: m.func === 1 ? '下行' : m.func === 3 ? '上行' : '--',
    };

    if (hasDetail) {
      const pref = decodePref(d);
      if (pref) e.pref = pref;
      e.route = decodeRoute(d);
      e.lon = putdms(d.slice(30), 3, 'E');
      e.lat = putdms(d.slice(39), 2, 'N');
      e.lonDeg = dmsToDeg(d.slice(30), 3, 'E');
      e.latDeg = dmsToDeg(d.slice(39), 2, 'N');
      if (d.length >= 12 && bcdpad(d.slice(4, 12), 8)) {
        e.modelCode = digv(d.slice(4), 3);
        e.model = modelName(e.modelCode);
        e.reg = d.slice(4, 12);
      }
    }

    if (hasShort) {
      const digits = digitsOf(sb.slice(0, 6));
      e.trainKey = digits;
      e.trainNumber = digits ? parseInt(digits, 10) : 0;
      e.speed = putspd(sb.slice(6, 9));
      e.km = bcdpad(sb.slice(10, 15), 5) ? putkm(sb.slice(10, 15)) : '-';
    } else {
      e.trainKey = '';
      e.trainNumber = 0;
      e.speed = '-';
      e.km = '-';
    }

    /* A detail page has no train number of its own.  Like the Android app,
     * borrow the session's last short block for DISPLAY only (sessTrainKey);
     * it is never the page's merge key. */
    if (hasDetail && !hasShort && state && state.sessValid &&
        state.sess && state.sess.length >= 15) {
      const ss = state.sess;
      const digits = digitsOf(ss.slice(0, 6));
      if (digits) e.sessTrainKey = digits;
      if (bcdpad(ss.slice(6, 9), 3)) e.sessSpeed = String(digv(ss.slice(6, 9), 3));
      if (bcdpad(ss.slice(10, 15), 5)) e.sessKm = putkm(ss.slice(10, 15));
    }

    /* Quality: more than half the cells lost is low quality unless the short
     * block's first 9 cells are mostly intact (Android's RailRecord.lbj). */
    let lost = 0;
    for (let i = 0; i < b.length; i++) if (b[i] === '?') lost++;
    let ownShortOk = false;
    if (b.length >= 15 && hasShort) {
      let bad = 0;
      for (let i = 0; i < 9; i++) if (b[i] === '?') bad++;
      ownShortOk = bad <= 2;
    }
    const low = 2 * lost > b.length && !ownShortOk;
    e.quality = (hasShort || hasDetail) ? (low ? 1 : 0) : 2;
    e.rawOnly = e.quality === 2 || !(e.trainNumber > 0);
    e.trainNo = e.trainKey ? displayTrain(e.pref, e.trainKey) : '--';
    e.displayTrain = entryTrainNo(e);
    e.shownSpeed = entryShownSpeed(e);
    e.shownKm = entryShownKm(e);
    return e;
  }

  function mergeMsg(a, b) {
    const n = Math.max(a.bcd.length, b.bcd.length);
    let s = '';
    for (let i = 0; i < n; i++) {
      const ca = i < a.bcd.length ? a.bcd[i] : '?';
      const cb = i < b.bcd.length ? b.bcd[i] : '?';
      if (ca === '?' && cb !== '?') s += cb;
      else if (cb === '?' && ca !== '?') s += ca;
      else s += ca;
    }
    return {
      addr: a.addr,
      func: a.func,
      bcd: s,
      len: s.length,
      err: a.err & b.err,
      cor: a.cor || b.cor,
      time: Math.max(a.time, b.time),
      rssi: a.rssi,
      tMs: a.tMs,
      t0: Math.min(a.t0 || a.tMs || 0, b.t0 || b.tMs || 0),
      wave: a.wave || b.wave || null,
    };
  }

  const MERGE_TRAIN_MS = 10 * 60 * 1000;

  function inWindow(a, b, ms) {
    return Math.abs((a || 0) - (b || 0)) <= (ms == null ? 2000 : ms);
  }

  function regCompatible(a, b) {
    return !a.reg || !b.reg || a.reg === b.reg;
  }

  /* Fold a newer page into a card, Android RailRecord.merge() rules: short
   * and detail own disjoint fields, so each side only writes what it carries.
   * A detail page without its own short half must never wipe the card's
   * speed/km/train number, and an older page must not overwrite the newest
   * RSSI. */
  function mergeEntry(ent, e) {
    if (e.time >= (ent.time || 0)) {
      ent.time = e.time;
      ent.rssi = e.rssi;
    }
    ent.hits = (ent.hits || 1) + 1;
    ent.quality = Math.max(ent.quality || 0, e.quality || 0);
    if (!ent.sessTrainKey && e.sessTrainKey) {
      ent.sessTrainKey = e.sessTrainKey;
      ent.sessSpeed = e.sessSpeed;
      ent.sessKm = e.sessKm;
    }
    if (e.hasShort) {
      ent.hasShort = true;
      if (!ent.lastShortTime || e.time > ent.lastShortTime) ent.lastShortTime = e.time;
      if (e.trainKey) {
        ent.trainKey = e.trainKey;
        ent.trainNumber = e.trainNumber;
      }
      if (e.dir && e.dir !== '--') ent.dir = e.dir;
      if (e.speed && e.speed !== '-') ent.speed = e.speed;
      if (e.km && e.km !== '-') ent.km = e.km;
      if (e.func != null) ent.func = e.func;
      if (e.addr) ent.addr = e.addr;
    }
    if (e.hasDetail) {
      ent.hasDetail = true;
      if (!ent.lastDetailTime || e.time > ent.lastDetailTime) ent.lastDetailTime = e.time;
      if (e.pref) ent.pref = e.pref;
      if (e.reg) ent.reg = e.reg;
      if (e.model && e.model !== '--') {
        ent.model = e.model;
        ent.modelCode = e.modelCode;
      }
      if (e.route) ent.route = e.route;
      if (e.lon != null) {
        ent.lon = e.lon;
        ent.lonDeg = e.lonDeg;
      }
      if (e.lat != null) {
        ent.lat = e.lat;
        ent.latDeg = e.latDeg;
      }
      if (e.addr) ent.addr = e.addr;
    }
    /* Normalise the card-level page flags from the two halves.  Android's
     * RailRecord has only hasShort/hasDetail; det/merged used to be copied
     * from the last page and made a merged card read as "short" or "detail"
     * after a short page arrived last. */
    ent.det = ent.hasDetail;
    ent.merged = ent.hasShort && ent.hasDetail;
    ent.err = e.err;
    ent.cor = e.cor;
    ent.rawOnly = ent.quality === 2 || !(ent.trainNumber > 0);
    ent.trainNo = ent.trainKey ? displayTrain(ent.pref, ent.trainKey) : '--';
    ent.displayTrain = entryTrainNo(ent);
    ent.shownSpeed = entryShownSpeed(ent);
    ent.shownKm = entryShownKm(ent);
  }

  class LbjStore {
    constructor() {
      this.entries = [];
      this.raw = [];
      this.state = { sess: '', sessValid: false };
      this.nextId = 1;
      this.version = 0;
      this.lastVerdict = '';
    }

    clear() {
      this.entries.length = 0;
      this.raw.length = 0;
      this.state.sess = '';
      this.state.sessValid = false;
      this.nextId = 1;
      this.version = (this.version || 0) + 1;
    }

    /* Older page loads predate the Android-aligned fields.  They stored a
     * merged short+detail card with det=true, merged=false and the short
     * fields on the same entry, so "det && !merged" is NOT a detail-only
     * card when detail fields are present.  Rebuild hasShort/hasDetail from
     * the old fields, repair cards the buggy 1.0.6 migration already turned
     * into borrowed detail-only cards, and keep a real detail-only card
     * (no own train number) as the display-only "D846*" card Android uses. */
    migrate() {
      for (const e of this.entries) {
        const report = e.addr === undefined ? true : isLbj(Number(e.addr) || 0);
        const oldFmt = e.report === undefined && e.len === undefined;
        const detailFields = !!(e.pref || e.reg || e.modelCode != null ||
          (e.model && e.model !== '--') || e.route !== undefined ||
          e.lonDeg != null || e.latDeg != null);
        if (oldFmt) {
          if (e.hasShort === undefined) {
            const wasDet = !!e.det;
            const wasMerged = !!e.merged;
            const hasDetail = report && (wasDet || wasMerged || detailFields);
            const shortFields = !!(e.trainKey ||
              (e.speed && e.speed !== '-') || (e.km && e.km !== '-') ||
              (e.train && /\d/.test(String(e.train))));
            let hasShort = false;
            if (report) {
              if (wasMerged || !hasDetail) hasShort = true;
              else if (wasDet) hasShort = detailFields && shortFields;
              else hasShort = true;          /* short page arrived last */
            }
            e.hasDetail = hasDetail;
            e.hasShort = hasShort;
            e.quality = (hasShort || hasDetail) ? (e.quality || 0) : 2;
            e.hits = e.hits || 1;
          } else {
            /* 1.0.6/1.1.4 already migrated this old card: a merged card
             * was saved with hasShort=false, trainKey="", sessTrainKey set
             * and speed/km moved to sessSpeed/sessKm.  Restore it. */
            if (!e.hasShort && e.hasDetail && e.sessTrainKey && detailFields) {
              e.hasShort = true;
              e.trainKey = e.sessTrainKey;
              if (!e.speed || e.speed === '-') e.speed = e.sessSpeed || '-';
              if (!e.km || e.km === '-') e.km = e.sessKm || '-';
            }
            if (e.hasShort && !e.hasDetail && detailFields) {
              e.hasDetail = true;
            }
          }
          /* A real detail-only old card keeps its borrowed short rows for
           * display only; the old store had them in trainKey/speed/km. */
          if (e.hasDetail && !e.hasShort && e.trainKey) {
            const digits = digitsOf(String(e.trainKey));
            if (digits) e.sessTrainKey = digits;
            if (e.speed && e.speed !== '-') e.sessSpeed = e.speed;
            if (e.km && e.km !== '-') e.sessKm = e.km;
            e.trainKey = '';
            e.trainNumber = 0;
            e.speed = '-';
            e.km = '-';
          }
          if (e.quality === undefined) {
            e.quality = (e.hasShort || e.hasDetail) ? 0 : 2;
          }
          e.hits = e.hits || 1;
          if (e.hasShort && !e.lastShortTime) e.lastShortTime = e.time;
          if (e.hasDetail && !e.lastDetailTime) e.lastDetailTime = e.time;
        }
        /* 1.0.6 stored trainKey but not trainNumber (or left 0 after the bad
         * migration), so every old card was flagged rawOnly and hidden by
         * default.  Fill it from trainKey, and keep a letter prefix that the
         * old trainNo carried (V758). */
        if (e.trainKey && !(e.trainNumber > 0)) {
          const digits = digitsOf(String(e.trainKey));
          e.trainNumber = digits ? (parseInt(digits, 10) || 0) : 0;
        } else if (e.trainNumber === undefined || e.trainNumber === null) {
          e.trainNumber = 0;
        }
        if (!e.pref && e.trainNo) {
          const old = String(e.trainNo).replace(/^[^A-Za-z]+/, '');
          const p = (/^[A-Za-z]+/.exec(old) || [''])[0];
          if (p) e.pref = p.toUpperCase();
        }
        if (e.hasShort && !e.lastShortTime) e.lastShortTime = e.time;
        if (e.hasDetail && !e.lastDetailTime) e.lastDetailTime = e.time;
        e.det = !!e.hasDetail;
        e.merged = !!(e.hasShort && e.hasDetail);
        e.rawOnly = e.quality === 2 || !(e.trainNumber > 0);
        e.trainNo = e.trainKey ? displayTrain(e.pref, e.trainKey) : '--';
        e.displayTrain = entryTrainNo(e);
        e.shownSpeed = entryShownSpeed(e);
        e.shownKm = entryShownKm(e);
      }
    }

    /* Fold old duplicates on load, Android RailRepository.coalesceLoaded():
     * same train within ten minutes and never across disagreeing
     * registrations. */
    coalesce() {
      let removed = 0;
      let i = 0;
      while (i < this.entries.length) {
        const keep = this.entries[i];
        const keptTrain = keep.trainKey || keep.sessTrainKey || '';
        if (!keptTrain) { i++; continue; }
        let j = i + 1;
        while (j < this.entries.length) {
          const other = this.entries[j];
          const otherTrain = other.trainKey || other.sessTrainKey || '';
          /* Imported radio-log cards stay separate from live cards and from
           * other imported records of the same train. */
          if (!!keep.imported !== !!other.imported) { j++; continue; }
          const dup = !keep.imported && otherTrain && otherTrain === keptTrain &&
            inWindow(keep.time, other.time, MERGE_TRAIN_MS) &&
            regCompatible(keep, other);
          if (dup) {
            this.entries.splice(j, 1);
            mergeEntry(keep, other);
            removed++;
          } else {
            j++;
          }
        }
        i++;
      }
      if (removed) this.version = (this.version || 0) + 1;
      return removed;
    }

    /* Drop rows that carry nothing: no train number, no detail, no speed or
     * km post (old filler short pages, raw-only noise). */
    prune() {
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => {
        if (e.hasDetail || e.trainKey || e.reg) return true;
        if (e.sessTrainKey) return true;
        if (e.speed && e.speed !== '-') return true;
        if (e.km && e.km !== '-') return true;
        return false;
      });
      if (before !== this.entries.length) {
        this.version = (this.version || 0) + 1;
      }
      return before - this.entries.length;
    }

    /* Android RailRepository.entryIndex(): the fresh short page that just
     * arrived, then the 8-digit registration, then the borrowed session train
     * (10 min, registrations must agree), then the 6-digit train number, then
     * a short-only page pairing with a detail-only card within 2 s. */
    indexOf(e) {
      const list = this.entries;
      if (e.hasDetail && !e.hasShort) {
        let i = list.findIndex((x) => x.hasShort && !x.hasDetail &&
          inWindow(x.lastShortTime || x.time, e.time));
        if (i >= 0) return i;
        i = list.findIndex((x) => x.hasShort &&
          inWindow(x.lastShortTime || x.time, e.time) && regCompatible(x, e));
        if (i >= 0) return i;
      }
      if (e.reg) {
        const i = list.findIndex((x) => x.reg === e.reg);
        if (i >= 0) return i;
      }
      if (e.hasDetail && !e.hasShort && e.sessTrainKey) {
        const i = list.findIndex((x) => x.trainKey &&
          x.trainKey === e.sessTrainKey &&
          inWindow(x.time, e.time, MERGE_TRAIN_MS) && regCompatible(x, e));
        if (i >= 0) return i;
      }
      if (e.trainKey) {
        const i = list.findIndex((x) => x.trainKey && x.trainKey === e.trainKey);
        if (i >= 0) return i;
      }
      if (e.hasShort && !e.hasDetail) {
        const i = list.findIndex((x) => x.hasDetail && !x.hasShort &&
          inWindow(e.time, x.lastDetailTime || x.time));
        if (i >= 0) return i;
      }
      return -1;
    }

    upsert(m) {
      this.lastVerdict = '';
      if (!inLbj(m.addr)) {
        this.lastVerdict = 'addr';
        return null;
      }
      /* 1234008 is the time broadcast, not a train report (Android skips it
       * before parsing). */
      if (m.addr === 1234008) {
        this.lastVerdict = 'time';
        return null;
      }
      /* Military train numbers are filtered on the raw page before parsing,
       * like Android's isBlockedRaw(). */
      const rawDigits = digitsOf(String(m.bcd || '').slice(0, 6));
      if (rawDigits && global.RailProtocol.blockedTrain(parseInt(rawDigits, 10))) {
        this.lastVerdict = 'blocked';
        return null;
      }
      const e = parseMsg(m, this.state);

      /* Every page reaches the raw list, whatever its verdict: the resident's
       * page_commit() calls raw_push() before the more-than-half-lost gate,
       * and the raw page exists to show the bad pages too. */
      this.raw.unshift(e);
      if (this.raw.length > 200) this.raw.length = 200;
      this.version = (this.version || 0) + 1;

      /* The short half is remembered after the gate, as in the Android app:
       * a filler page must not poison the session either. */
      if ((m.addr === 1233999 || m.addr === 1234000) && m.bcd.length >= 15 &&
          digitsOf(m.bcd.slice(0, 6))) {
        this.state.sess = m.bcd.slice(0, 15);
        this.state.sessValid = true;
      }

      const idx = this.indexOf(e);
      let ent;
      /* lastPage / lastPageAdded: the parsed page and whether its raw page
       * was newly added to the card (re-delivered pages are not counted again
       * by the achievements engine). */
      this.lastPage = e;
      if (idx < 0) {
        ent = Object.assign({}, e, {
          id: this.nextId++, time: e.time, hits: 1, raw: [e],
        });
        this.entries.push(ent);
        this.lastVerdict = 'new';
        this.lastPageAdded = true;
      } else {
        ent = this.entries[idx];
        mergeEntry(ent, e);
        const added = !ent.raw.some((p) => p.bcd === e.bcd);
        if (added) {
          ent.raw.unshift(e);
          if (ent.raw.length > 20) ent.raw.length = 20;
        }
        this.lastPageAdded = added;
        this.lastVerdict = 'merge';
      }

      /* A registration card born from a detail page alone adopts the fresh
       * short-only card from the same report (Android upsert). */
      if (e.hasDetail && e.reg && !ent.hasShort) {
        const sh = this.entries.findIndex((x) => x !== ent && x.hasShort &&
          !x.hasDetail && inWindow(x.lastShortTime || x.time, e.time));
        if (sh >= 0) {
          const shortOnly = this.entries.splice(sh, 1)[0];
          mergeEntry(ent, shortOnly);
          for (const p of shortOnly.raw || []) {
            if (!ent.raw.some((q) => q.bcd === p.bcd)) ent.raw.unshift(p);
          }
          if (ent.raw.length > 20) ent.raw.length = 20;
        }
      }
      return ent;
    }
  }

  class LbjDecoder {
    constructor(store) {
      this.store = store;
      this.frame = null;
      this.pending = new Map();
      this.lastMsgMs = 0;
      this.counters = { messages: 0, pages: 0, fixed: 0, bad: 0 };
      this.hist = [];
      this.rx = [];
      for (let i = 0; i < 3; i++) {
        this.rx.push(new LbjRx((m) => this.onMsg(m)));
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
        const rx = this.rx[i];
        rx.nowMs = frame ? frame.tMs : 0;
        for (let k = 0; k < arr.length; k++)
          rx.bit(arr[k], cf ? cf[k] : 1);
      }
    }

    end() {
      for (const rx of this.rx) rx.flush();
      this.commitPending();
    }

    reset() {
      for (const rx of this.rx) rx.reset();
      this.pending.clear();
      this.hist.length = 0;
    }

    onMsg(m) {
      if (!inLbj(m.addr)) return;
      m.time = Date.now();
      m.rssi = this.frame ? this.frame.rssi : 0;
      m.tMs = this.frame ? this.frame.tMs : 0;
      m.wave = waveWindow(this.hist, m.t0, m.tMs);
      if (m.wave) m.wave.sync = findPocsagSync(m.wave.bits[0]);
      this.lastMsgMs = m.tMs;

      const p = this.pending.get(m.addr);
      if (p && m.time - p.time < 250) {
        p.msg = mergeMsg(p.msg, m);
        p.time = m.time;
        return;
      }
      if (p) this.commit(p.msg);
      this.pending.set(m.addr, { msg: m, time: m.time });
    }

    commitPending() {
      for (const p of this.pending.values()) this.commit(p.msg);
      this.pending.clear();
    }

    commit(m) {
      const e = this.store.upsert(m);
      if (!e) return;
      this.counters.pages++;
      this.counters.messages++;
      if (m.err) this.counters.bad++;
      if (m.cor) this.counters.fixed++;
    }
  }

  const api = {
    LbjRx, LbjDecoder, LbjStore, bchSyn, bchDec, bchDecSoft, pc32,
    inLbj, isLbj, hasdet, parseMsg, mergeMsg, decodeRoute, putdms, dmsToDeg,
    modelName, displayTrain, entryTrainNo, entryShownSpeed, entryShownKm,
    mergeEntry, inWindow, regCompatible,
  };
  global.RailLbj = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
