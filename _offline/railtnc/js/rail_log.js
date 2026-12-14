/* Receive log for the TNC page — the same shape as the Android app's
 * RailDebug panel.
 *
 * The page used to show five summary lines and nothing else: "the phone saw
 * the page and merged it wrongly" and "the page never arrived" looked the
 * same, and a 0x0740 reply the radio dropped could not be told apart from a
 * frame the wire corrupted.  This keeps a 400-line ring of
 * `HH:mm:ss.SSS TAG text` entries plus the counters, and formats a page the
 * way the operator reads it on the radio's own screen.
 *
 * Pure module (no DOM) so it can be tested with node:test and so the Node UI
 * smoke test can build the same lines.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.RailLog = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const MAX_LINES = 400;
  const BAD_SHOWN = 20;
  const DET_MIN = 15;
  const DET_MERGED = 65;
  const DET_NIB = 50;

  /* Same nibble table as lbj.js: the detail block is packed BCD text, not
   * ASCII, so the prefix and registration have to be decoded, not sliced. */
  const NIB = {
    '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7,
    '8': 8, '9': 9, '*': 10, 'U': 11, ' ': 12, '-': 13, ')': 14, '(': 15,
  };
  function nib(c) { return NIB[c] !== undefined ? NIB[c] : 0; }

  function decodePref(d) {
    let p = '';
    for (let i = 0; i < 2; i++) {
      const v = (nib(d[i * 2]) << 4) | nib(d[i * 2 + 1]);
      p += (v > 0x20 && v < 0x7F) ? String.fromCharCode(v) : '';
    }
    return p;
  }

  /* 8 BCD cells: digits with spaces for the unused cells.  A noise tail never
   * looks like this, so it cannot invent a registration. */
  function regText(d) {
    if (!d || d.length < 12) return '';
    let digits = 0;
    let out = '';
    for (let i = 4; i < 12; i++) {
      const c = d[i];
      if (c >= '0' && c <= '9') { digits++; out += c; }
      else if (c !== ' ') return '';
    }
    return digits >= 6 ? out : '';
  }

  function kmText(s) {
    if (!s || s.length < 5) return '';
    let digits = 0;
    for (let i = 0; i < 5; i++) if (s[i] >= '0' && s[i] <= '9') digits++;
    if (digits < 4) return '';
    return s.slice(0, 4) + '.' + s[4];
  }

  function detailText(d) {
    const pref = decodePref(d);
    const reg = regText(d);
    return [pref, reg ? '车号' + reg : ''].filter(Boolean).join(' ');
  }

  /* One raw page as the operator reads it:
   *   1234000 15c 46105 120 1234.5
   *   1234002 50c C781 车号00012345
   *   1234000 65c 46105 120 1234.5 | C781 车号00012345
   * Addresses outside 1233999..1234002 are forwarded by the radio too (time
   * broadcast etc.); they are not reports, so only the address and length are
   * shown, never a guessed train. */
  function describeLbj(addr, bcd) {
    const s = String(bcd == null ? '' : bcd);
    const n = s.length;
    const inReport = ((addr - 1233999) >>> 0) <= 3;
    if (!inReport) return addr + ' ' + n + 'c';
    /* Same classification as page_has_short()/page_has_detail(): 1233999 and
     * 1234000 carry the short block from 15 characters, 1234001/1234002 the
     * detail block, and a 65-character page carries both halves. */
    const merged = n >= DET_MERGED;
    const hasDetail = merged || (addr >= 1234001 && n >= DET_MIN);
    const hasShort = merged || (addr <= 1234000 && n >= DET_MIN);
    let out = addr + ' ' + n + 'c';
    if (hasShort) {
      const short = s.slice(0, 15);
      const t = short.slice(0, 6).replace(/ /g, '');
      const sp = short.slice(6, 9).replace(/ /g, '');
      const km = kmText(short.slice(10, 15));
      out += ' ' + [t, sp, km].filter(Boolean).join(' ');
    }
    if (hasDetail) {
      const d = merged ? s.slice(n - DET_NIB) : s;
      const extra = detailText(d);
      if (extra) out += (merged ? ' | ' : ' ') + extra;
    }
    return out.replace(/\s+/g, ' ').trim();
  }

  function pad(n, w) { return String(n).padStart(w, '0'); }

  function clock(ms) {
    const d = new Date(ms == null ? Date.now() : ms);
    return pad(d.getHours(), 2) + ':' + pad(d.getMinutes(), 2) + ':' +
      pad(d.getSeconds(), 2) + '.' + pad(d.getMilliseconds(), 3);
  }

  function create() {
    const lines = [];
    const addrs = new Map();
    const counters = {
      bodies: 0,        // bodies that carried at least one record
      records: 0,       // records handed to the store
      pushes: 0,
      polls: 0,
      empty: 0,         // empty poll replies (counted, never printed)
      drops: 0,         // records the radio's ring had to drop
      pollsSent: 0,     // 0x0740 frames written
      bad: 0,           // frames the VCP parser had to throw away
    };
    let lastBodyMs = 0;

    function add(tag, text) {
      const line = { tag, text, t: Date.now() };
      lines.push(line);
      if (lines.length > MAX_LINES) lines.shift();
      return line;
    }

    /* One 0x0741/0x0744 body.  Empty poll replies are counted but not printed:
     * at 5 Hz they would flush the 400-line ring in 80 s and hide the pages
     * the operator is looking for.  A body that carries only `drops` is worth
     * one line, because it means the radio itself lost something. */
    function body(m) {
      if (m.push) counters.pushes++; else counters.polls++;
      counters.drops += m.drops || 0;
      if (!m.recs) {
        counters.empty++;
        if (!m.drops) return false;
      }
      counters.bodies++;
      lastBodyMs = Date.now();
      let text = (m.cmd || '0741') +
        ' len=' + (m.len == null ? '?' : m.len) +
        ' drops=' + (m.drops || 0) +
        ' mode=' + (m.mode == null ? '?' : m.mode) +
        ' rssi=' + (m.rssi == null ? '?' : m.rssi) +
        ' recs=' + (m.recs || 0);
      if (m.descs && m.descs.length) text += ' | ' + m.descs.join(' | ');
      add(m.push ? 'PUSH' : 'POLL', text);
      return true;
    }

    /** What one page became: `短 46105 120km/h 1234.5 -> 新卡 #3`. */
    function ingest(text, verdict) {
      counters.records++;
      add('ING', text + ' -> ' + verdict);
    }

    function note(text) { add('SYS', text); }

    function pollSent() { counters.pollsSent++; }

    /** A frame the stream parser discarded: byte loss on the wire, not a page
     *  the radio never sent.  Only the first few are printed. */
    function bad(text) {
      counters.bad++;
      if (counters.bad <= BAD_SHOWN) add('BAD', '坏帧 #' + counters.bad + '：' + text);
    }

    function countAddr(addr) {
      addrs.set(addr, (addrs.get(addr) || 0) + 1);
    }

    function clear() {
      lines.length = 0;
      addrs.clear();
      counters.bodies = 0;
      counters.records = 0;
      counters.pushes = 0;
      counters.polls = 0;
      counters.empty = 0;
      counters.drops = 0;
      counters.pollsSent = 0;
      counters.bad = 0;
      lastBodyMs = 0;
    }

    function entries() { return lines.slice(); }

    function summary() {
      return '收包 ' + counters.bodies +
        ' · 记录 ' + counters.records +
        ' · 推送 ' + counters.pushes +
        ' · 轮询 ' + counters.polls +
        ' · 空轮询 ' + counters.empty +
        ' · 电台丢弃 ' + counters.drops +
        ' · 已发轮询 ' + counters.pollsSent +
        ' · 坏帧 ' + counters.bad;
    }

    function addrText() {
      return Array.from(addrs.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => k + '×' + v)
        .join('  ');
    }

    function dump() {
      const out = ['LBJ 调试日志 ' + clock(), summary()];
      const a = addrText();
      if (a) out.push('地址统计：' + a);
      for (const l of lines) out.push(clock(l.t) + ' ' + l.tag + ' ' + l.text);
      return out.join('\n');
    }

    return {
      body, ingest, note, pollSent, bad, countAddr, clear,
      entries, summary, addrText, dump,
      counters, lastBody: () => lastBodyMs,
    };
  }

  return { create, describeLbj, clock, MAX_LINES };
});
