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

  function parseMsg(m, state) {
    const a = m.addr;
    const len = m.bcd.length;
    const b = m.bcd;
    /* Classification is by address, exactly like the resident's
     * page_has_detail(): 1234001/1234002 carry the detail block as soon as
     * they hold 15 characters, and a page that lost its tail is a truncated
     * detail, never a short block.  regOk only gates the model/registration
     * display; it must not reclassify the page. */
    const det = hasdet(a, len);
    const merged = det && len >= DET_MERGED;
    const start = merged ? len - DET_NIB : 0;
    const d = b.slice(start);
    const okReg = det && regOk(d.slice(4, 12));
    const sb = merged ? b : (det ? state.sess : b);
    const have = merged || (det ? state.sessValid : len >= 15);

    const e = {
      addr: a,
      func: m.func,
      err: m.err,
      cor: m.cor,
      bcd: b,
      det,
      merged,
      have,
      time: m.time || Date.now(),
      rssi: m.rssi || 0,
      tMs: m.tMs || 0,
      wave: m.wave || null,
    };

    if (det) {
      const pref = decodePref(d);
      if (pref) {
        state.pref = pref;
        e.pref = pref;
      }
      e.route = decodeRoute(d);
      e.lon = putdms(d.slice(30), 3, 'E');
      e.lat = putdms(d.slice(39), 2, 'N');
      e.lonDeg = dmsToDeg(d.slice(30), 3, 'E');
      e.latDeg = dmsToDeg(d.slice(39), 2, 'N');
      if (okReg) {
        e.modelCode = digv(d.slice(4), 3);
        e.model = modelName(e.modelCode);
        e.reg = d.slice(4, 12);
      }
    }

    if (have) {
      const digits = digitsOf(sb.slice(0, 6));
      e.trainKey = digits;
      e.trainNo = digits ? (state.pref || '') + digits : '--';
      e.speed = putspd(sb.slice(6, 9));
      e.km = bcdpad(sb.slice(10, 15), 5) ? putkm(sb.slice(10, 15)) : '-';
      e.dir = m.func === 1 ? '下行' : m.func === 3 ? '上行' : '--';
      e.train = e.trainNo + ' ' + e.dir;
    } else {
      e.trainNo = '--';
      e.train = '--';
      e.trainKey = '';
      e.dir = m.func === 1 ? '下行' : m.func === 3 ? '上行' : '--';
      e.speed = '-';
      e.km = '-';
    }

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

  class LbjStore {
    constructor() {
      this.entries = [];
      this.raw = [];
      this.state = { sess: '', sessValid: false, pref: '' };
      this.nextId = 1;
      this.version = 0;
      this.lastVerdict = '';
    }

    clear() {
      this.entries.length = 0;
      this.raw.length = 0;
      this.nextId = 1;
      this.version = (this.version || 0) + 1;
    }

    /* Older page loads created table rows for filler short pages ("C-----"):
     * a page with no train digits, no registration and no speed/km has nothing
     * to show.  Drop those rows on load; the raw list keeps the pages. */
    prune() {
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => {
        if (e.det) return true;
        if (/\d/.test(String(e.trainNo || ''))) return true;
        if (e.reg) return true;
        if (e.speed && e.speed !== '-') return true;
        if (e.km && e.km !== '-') return true;
        return false;
      });
      if (before !== this.entries.length) {
        this.version = (this.version || 0) + 1;
      }
      return before - this.entries.length;
    }

    upsert(m) {
      this.lastVerdict = '';
      if (!inLbj(m.addr)) {
        this.lastVerdict = 'addr';
        return null;
      }
      const e = parseMsg(m, this.state);
      if (e.trainKey &&
          global.RailProtocol.blockedTrain(parseInt(e.trainKey, 10))) {
        this.lastVerdict = 'blocked';
        const ent = this.entries.find((x) => !x.trainKey &&
                                          Math.abs(e.time - x.time) < 2000);
        if (ent) {
          this.entries = this.entries.filter((x) => x !== ent);
          this.raw = this.raw.filter((x) => ent.raw.indexOf(x) < 0);
        }
        return null;
      }
      /* Every page reaches the raw list, whatever its verdict: the resident's
       * page_commit() calls raw_push() before the more-than-half-lost gate,
       * and the raw page exists to show the bad pages too. */
      this.raw.unshift(e);
      if (this.raw.length > 200) this.raw.length = 200;
      this.version = (this.version || 0) + 1;

      /* More than half the characters lost is a slicer that slipped a bit,
       * not a report (the resident's page_commit() drops it the same way).  A
       * short block whose train and speed survived is kept: a lost km post
       * must not hide the two rows the operator reads. */
      let lost = 0;
      for (let i = 0; i < m.bcd.length; i++) if (m.bcd[i] === '?') lost++;
      if (2 * lost > m.bcd.length) {
        const ownShort = (m.bcd.length >= 65) ||
          (!hasdet(m.addr, m.bcd.length) && m.bcd.length >= 15);
        let keep = false;
        if (ownShort) {
          let bad = 0;
          for (let i = 0; i < 9; i++) if (m.bcd[i] === '?') bad++;
          keep = bad <= 2;
        }
        if (!keep) {
          this.lastVerdict = 'low';
          return null;
        }
      }
      /* A short page whose payload is only filler ("----- --- -----") carries
       * no train, speed or km post: BCH is fine, but there is nothing to show
       * and nothing to merge.  Keep it in the raw list, not in the table (the
       * table row used to appear as "C-----" with the prefix borrowed from an
       * older detail page). */
      if (!e.det && !e.trainKey && e.speed === '-' && e.km === '-') {
        this.lastVerdict = 'empty';
        return null;
      }
      /* The short half is remembered only after the gate, as in the resident:
       * a page that lost more than half its characters must not become the
       * next detail's train/speed/km.  A filler page must not poison the
       * session either. */
      if ((m.addr === 1233999 || m.addr === 1234000) && m.bcd.length >= 15 &&
          digitsOf(m.bcd.slice(0, 6))) {
        this.state.sess = m.bcd.slice(0, 15);
        this.state.sessValid = true;
      }
      let ent = null;

      if (e.reg) {
        ent = this.entries.find((x) => x.reg === e.reg);
        if (!ent && e.trainKey) {
          ent = this.entries.find((x) => x.trainKey === e.trainKey);
        }
        if (!ent) {
          ent = this.entries.find((x) => !x.reg &&
                                  Math.abs(e.time - x.time) < 2000);
        }
      } else if (e.trainKey) {
        ent = this.entries.find((x) => x.trainKey === e.trainKey);
        if (!ent) {
          ent = this.entries.find((x) => !x.trainKey &&
                                  Math.abs(e.time - x.time) < 2000);
        }
      } else {
        ent = this.entries.find((x) => Math.abs(e.time - x.time) < 2000);
      }

      if (!ent) {
        ent = { id: this.nextId++, time: e.time, raw: [] };
        this.entries.push(ent);
        this.lastVerdict = 'new';
      } else {
        this.lastVerdict = 'merge';
      }

      const keys = ['train', 'trainNo', 'trainKey', 'dir', 'speed', 'km', 'model',
                    'modelCode', 'reg', 'route', 'lon', 'lat', 'lonDeg',
                    'latDeg', 'pref', 'det', 'merged', 'bcd', 'addr', 'func',
                    'rssi', 'tMs', 'wave'];
      for (const k of keys) {
        if (e[k] !== undefined && e[k] !== null) ent[k] = e[k];
      }
      ent.time = e.time;
      ent.err = e.err;
      ent.cor = e.cor;
      ent.raw.unshift(e);
      if (ent.raw.length > 20) ent.raw.length = 20;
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
    modelName,
  };
  global.RailLbj = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
