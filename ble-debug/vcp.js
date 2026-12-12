/* K1 / K5 V3 VCP framing for the BLE debug page.
 *
 * Same dialect as the Android app's UvVcpProtocol.kt and the firmware's
 * App/app/uart.c:
 *
 *   AB CD | size u16 LE | XOR(cmd u16 | bodyLen u16 | body | crc16) | DC BA
 *
 * CRC is CRC-16/0x1021 (init 0) over the 4+body block.  `size` is padded to
 * an even length.  Replies use 0xFFFF in the CRC slot, so the footer is what
 * validates them; this parser never trusts the reply CRC.
 *
 * The K10's BLE path is a different, plain dialect (CRC-16/0x8408, no XOR,
 * service 0xFF12).  Do not feed K10 BLE frames to this module.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.RailVcpDebug = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const OBF = new Uint8Array([
    0x16, 0x6c, 0x14, 0xe6, 0x2e, 0x91, 0x0d, 0x40,
    0x21, 0x35, 0xd5, 0x40, 0x13, 0x03, 0xe9, 0x80
  ]);

  const CMD_DEV_INFO = 0x0514;
  const REP_DEV_INFO = 0x0515;
  const CMD_MONITOR = 0x0740;
  const REP_MONITOR = 0x0741;

  function crc16(bytes, offset, size) {
    const off = offset || 0;
    const len = size === undefined ? bytes.length - off : size;
    let crc = 0;
    for (let i = off; i < off + len; i++) {
      crc ^= (bytes[i] & 0xff) << 8;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff
                             : (crc << 1) & 0xffff;
      }
    }
    return crc & 0xffff;
  }

  function putU16(out, off, value) {
    out[off] = value & 0xff;
    out[off + 1] = (value >>> 8) & 0xff;
  }

  function putU32(out, off, value) {
    const v = value >>> 0;
    out[off] = v & 0xff;
    out[off + 1] = (v >>> 8) & 0xff;
    out[off + 2] = (v >>> 16) & 0xff;
    out[off + 3] = (v >>> 24) & 0xff;
  }

  function readU16(bytes, off) {
    return (bytes[off] & 0xff) | ((bytes[off + 1] & 0xff) << 8);
  }

  function pack(cmd, body) {
    const data = body || new Uint8Array(0);
    const payloadLen = 4 + data.length;
    const msgLen = payloadLen + (payloadLen & 1);
    const out = new Uint8Array(8 + msgLen);
    out[0] = 0xab;
    out[1] = 0xcd;
    putU16(out, 2, msgLen);
    putU16(out, 4, cmd);
    putU16(out, 6, data.length);
    out.set(data, 8);
    putU16(out, 4 + msgLen, crc16(out, 4, msgLen));
    out[6 + msgLen] = 0xdc;
    out[7 + msgLen] = 0xba;
    for (let i = 0; i < msgLen + 2; i++) {
      out[4 + i] ^= OBF[i % 16];
    }
    return out;
  }

  function makeMonitorPoll() {
    return pack(CMD_MONITOR, new Uint8Array(0));
  }

  function makeDevInfo(nowSec) {
    const sec = nowSec === undefined ? Math.floor(Date.now() / 1000) : nowSec;
    const body = new Uint8Array(4);
    putU32(body, 0, sec);
    return pack(CMD_DEV_INFO, body);
  }

  function versionOf(body) {
    let text = '';
    const n = Math.min(16, body.length);
    for (let i = 0; i < n; i++) {
      const c = body[i] & 0xff;
      if (c === 0) break;
      if (c >= 0x20 && c <= 0x7e) text += String.fromCharCode(c);
    }
    return text.trim();
  }

  function recordCount(body) {
    if (body.length < 4) return 0;
    const len = body[0] & 0xff;
    let i = 4;
    const end = Math.min(body.length, 4 + len);
    let n = 0;
    while (i + 2 <= end) {
      const plen = body[i + 1] & 0xff;
      if (i + 2 + plen > end) break;
      n++;
      i += 2 + plen;
    }
    return n;
  }

  /** Decode one complete reply payload (without footer). */
  function decodeFrame(raw, msgLen) {
    const payload = raw.slice(4, 4 + msgLen);
    for (let i = 0; i < payload.length; i++) {
      payload[i] ^= OBF[i % 16];
    }
    const cmd = readU16(payload, 0);
    const bodyLen = readU16(payload, 2);
    const available = Math.max(0, payload.length - 4);
    const body = payload.slice(4, 4 + Math.min(bodyLen, available));
    return { cmd: cmd, body: body, raw: raw, msgLen: msgLen };
  }

  /** Decode a stream.  Returns { frames, rest } where rest is incomplete data. */
  function parseFrames(bytes) {
    const frames = [];
    let pos = 0;
    while (pos + 4 <= bytes.length) {
      let start = -1;
      for (let i = pos; i + 1 < bytes.length; i++) {
        if (bytes[i] === 0xab && bytes[i + 1] === 0xcd) {
          start = i;
          break;
        }
      }
      if (start < 0) { pos = bytes.length; break; }
      pos = start;
      if (pos + 4 > bytes.length) break;
      const msgLen = readU16(bytes, pos + 2);
      if (msgLen < 4 || msgLen > 512) { pos += 2; continue; }
      const total = 8 + msgLen;
      if (pos + total > bytes.length) break;
      if (bytes[pos + total - 2] !== 0xdc || bytes[pos + total - 1] !== 0xba) {
        pos += 2;
        continue;
      }
      frames.push(decodeFrame(bytes.slice(pos, pos + total), msgLen));
      pos += total;
    }
    return { frames: frames, rest: bytes.slice(pos) };
  }

  function describe(frame) {
    if (frame.cmd === REP_DEV_INFO) {
      const version = versionOf(frame.body);
      return '0x0515 设备信息' + (version ? ' · 版本 ' + version : '');
    }
    if (frame.cmd === REP_MONITOR) {
      const b = frame.body;
      if (b.length < 4) return '0x0741 RAIL（body 太短）';
      const len = b[0] & 0xff;
      const drops = b[1] & 0xff;
      const mode = b[2] & 0xff;
      const rssiRaw = b[3] & 0xff;
      const rssi = rssiRaw >= 128 ? rssiRaw - 256 : rssiRaw;
      return '0x0741 RAIL · rssi ' + rssi + ' dBm · mode ' + mode +
        ' · drops ' + drops + ' · len ' + len + ' · 记录 ' + recordCount(b);
    }
    return '0x' + frame.cmd.toString(16).padStart(4, '0').toUpperCase();
  }

  return {
    OBF: OBF,
    CMD_DEV_INFO: CMD_DEV_INFO,
    REP_DEV_INFO: REP_DEV_INFO,
    CMD_MONITOR: CMD_MONITOR,
    REP_MONITOR: REP_MONITOR,
    crc16: crc16,
    pack: pack,
    makeMonitorPoll: makeMonitorPoll,
    makeDevInfo: makeDevInfo,
    versionOf: versionOf,
    recordCount: recordCount,
    parseFrames: parseFrames,
    describe: describe
  };
});
