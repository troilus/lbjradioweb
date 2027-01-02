/* Radio flash log readers for the TNC page.
 *
 * The two log zones are read over 0x0738 and parsed here without touching the
 * radio: LBJ at 0x018000 (512 x 32 B) and TNC at 0x01C000 (256 x 64 B).
 * Mirrors the record layout of App/app/lbj_log.c and App/app/tnc_log.c; the
 * TNC records keep their raw 45-byte frame so RailTdcs.parse() can decode it.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.RailRadioLog = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const COMMIT = 0xA5;
  const EMPTY = 0xFF;
  const LBJ_BASE = 0x018000;
  const LBJ_SIZE = 0x4000;
  const LBJ_REC = 32;
  const TNC_BASE = 0x01C000;
  const TNC_SIZE = 0x4000;
  const TNC_REC = 64;
  const TNC_FRAME = 45;

  const F_SPD = 0x02;
  const F_KM = 0x04;
  const F_MDL = 0x08;
  const F_LOC = 0x10;
  const F_RT = 0x20;
  const F_RT_PACKED = 0x80;
  const SPD_NONE = 0xFFFF;
  const KM_NONE = 0xFFFFFF;
  const MDL_NONE = 0xFFFF;
  const DIR_DN = 1;
  const DIR_UP = 2;
  const TIME_WALL = 0x10000;
  const RT_NONE = 0xFFF;
  const RT_ASCII = 0xF00;
  const WALL_NONE = 0xFFFFFFFF;
  const WALL_HM = 0x80000000;

  function crc8(bytes) {
    let crc = 0x5A;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i] & 0xFF;
      for (let bit = 0; bit < 8; bit++) {
        crc = (crc & 0x80) ? ((crc << 1) ^ 0x31) & 0xFF : (crc << 1) & 0xFF;
      }
    }
    return crc;
  }

  function bcdDigits(bytes, count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const n = (i % 2 === 0) ? (bytes[i >> 1] >> 4) : (bytes[i >> 1] & 0x0F);
      out.push(n === 0x0F ? null : n);
    }
    return out;
  }

  function asciiField(bytes) {
    let text = '';
    for (let i = 0; i < bytes.length; i++) {
      const c = bytes[i];
      if (c === 0 || c === EMPTY) continue;
      text += c < 0x80 ? String.fromCharCode(c) : '\uFFFD';
    }
    return text;
  }

  function gb2312Char(hi, lo) {
    try {
      return new TextDecoder('gb2312').decode(new Uint8Array([hi, lo]));
    } catch (e) {
      return '?';
    }
  }

  function routeField(rec, flags) {
    if (!(flags & F_RT)) return '';
    if (!(flags & F_RT_PACKED)) return asciiField(rec.subarray(17, 21));
    const b = [rec[17], rec[18], rec[19], rec[20], rec[28], rec[29]];
    let out = '';
    for (let i = 0; i < 4; i++) {
      let code = 0;
      for (let k = 0; k < 12; k++) {
        const bit = 12 * i + k;
        if (b[bit >> 3] & (1 << (bit & 7))) code |= 1 << k;
      }
      if (code === RT_NONE) continue;
      if (code >= RT_ASCII && code < RT_ASCII + 0x60)
        out += String.fromCharCode(code - RT_ASCII + 0x20);
      else if (code < 3755)
        out += gb2312Char(0xB0 + Math.floor(code / 94), 0xA1 + (code % 94));
    }
    return out;
  }

  /* Local wall-clock minutes since 2024-01-01 -> ms. The local base keeps the
   * printed HH:MM identical to the radio's wall clock in any timezone. */
  const LOCAL_WALL_BASE = new Date(2024, 0, 1, 0, 0, 0, 0).getTime();

  function wallMs(minutes) {
    return LOCAL_WALL_BASE + minutes * 60000;
  }

  function lbjWallMs(timer) {
    if (timer >= TIME_WALL && timer < 0x3F0000) return wallMs(timer - TIME_WALL);
    return 0;
  }

  function parseLbjLog(image) {
    if (!image) throw new Error('LBJ log image is empty');
    if (image.length !== LBJ_SIZE)
      throw new Error('LBJ log image size ' + image.length + ' (expected ' + LBJ_SIZE + ')');
    const rows = [];
    let badCrc = 0;
    let unwritten = 0;
    for (let off = 0; off < LBJ_SIZE; off += LBJ_REC) {
      const rec = image.subarray(off, off + LBJ_REC);
      if (rec[31] !== COMMIT) { unwritten++; continue; }
      if (rec[30] !== crc8(rec.subarray(0, 30))) { badCrc++; continue; }
      const view = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
      const flags = rec[0];
      const pref = asciiField(rec.subarray(1, 3));
      const digits = bcdDigits(rec.subarray(3, 6), 6)
        .filter((d) => d !== null).join('');
      const loco = bcdDigits(rec.subarray(13, 17), 8)
        .filter((d) => d !== null).join('');
      const spd = view.getUint16(6, true);
      const km = rec[8] | (rec[9] << 8) | (rec[10] << 16);
      const mdl = view.getUint16(11, true);
      const dirByte = rec[23];
      const dr = dirByte & 0x03;
      const timer = ((dirByte >> 2) << 16) | view.getUint16(26, true);
      rows.push({
        seq: view.getUint16(24, true),
        wallMs: lbjWallMs(timer),
        uptime: timer < TIME_WALL ? timer : 0,
        pref,
        digits,
        train: (digits || pref) ? pref + digits : '',
        direction: dr === DIR_DN ? 'DN' : dr === DIR_UP ? 'UP' : '',
        speed: (!(flags & F_SPD) || spd === SPD_NONE) ? '' : spd,
        km: (!(flags & F_KM) || km === KM_NONE) ? '' : (km / 10).toFixed(1),
        modelCode: (!(flags & F_MDL) || mdl === MDL_NONE) ? null : mdl,
        loco: (flags & F_LOC) ? loco : '',
        route: (flags & F_RT) ? routeField(rec, flags) : '',
      });
    }
    rows.sort((a, b) => a.seq - b.seq);
    return { rows, badCrc, unwritten };
  }

  function tncWallMs(wall) {
    if (wall === WALL_NONE) return 0;
    if (wall & WALL_HM) {
      const md = wall & 0xFFFF;
      return md < 1440 ? wallMs(md) : 0;
    }
    return (wall >= TIME_WALL && wall < 0x3F0000)
      ? wallMs(wall - TIME_WALL) : 0;
  }

  function parseTncLog(image) {
    if (!image) throw new Error('TNC log image is empty');
    if (image.length !== TNC_SIZE)
      throw new Error('TNC log image size ' + image.length + ' (expected ' + TNC_SIZE + ')');
    const rows = [];
    let badCrc = 0;
    let unwritten = 0;
    for (let off = 0; off < TNC_SIZE; off += TNC_REC) {
      const rec = image.subarray(off, off + TNC_REC);
      if (rec[63] !== COMMIT) { unwritten++; continue; }
      if (rec[62] !== crc8(rec.subarray(0, 62))) { badCrc++; continue; }
      const view = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
      const wall = view.getUint32(4, true);
      rows.push({
        seq: view.getUint16(0, true),
        uptime: view.getUint16(2, true),
        wallMs: tncWallMs(wall),
        rssi: view.getInt16(53, true),
        frame: rec.slice(8, 8 + TNC_FRAME),
      });
    }
    rows.sort((a, b) => a.seq - b.seq);
    return { rows, badCrc, unwritten };
  }

  return {
    LBJ_BASE, LBJ_SIZE, TNC_BASE, TNC_SIZE,
    parseLbjLog, parseTncLog,
  };
});
