/* AX.25 UI frame codec (the part APRS uses): addresses, control 0x03,
 * PID 0xF0, info field. No FCS: the radio's KISS TNC strips it on RX and
 * computes it on TX. */
(function (global) {
  'use strict';

  function textToBytes(text) {
    const s = String(text);
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }

  function bytesToText(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 1024) {
      const chunk = bytes.subarray(i, Math.min(i + 1024, bytes.length));
      out += String.fromCharCode.apply(null, Array.from(chunk));
    }
    return out;
  }

  function parseAddress(value) {
    if (value && typeof value === 'object') {
      const call = String(value.call || '').trim().toUpperCase();
      const ssid = value.ssid === undefined ? 0 : Number(value.ssid);
      if (!/^[A-Z0-9]{1,6}$/.test(call)) throw new Error('Invalid callsign: ' + value.call);
      if (!Number.isInteger(ssid) || ssid < 0 || ssid > 15) throw new Error('Invalid SSID: ' + value.ssid);
      return { call, ssid, repeated: !!value.repeated };
    }
    const s = String(value || '').trim().toUpperCase();
    const m = /^([A-Z0-9]{1,6})(?:-(\d{1,2}))?$/.exec(s);
    if (!m) throw new Error('Invalid callsign: ' + value);
    const ssid = m[2] === undefined ? 0 : parseInt(m[2], 10);
    if (ssid > 15) throw new Error('Invalid SSID: ' + value);
    return { call: m[1], ssid, repeated: false };
  }

  function formatCall(addr) {
    const a = parseAddress(addr);
    return a.ssid ? a.call + '-' + a.ssid : a.call;
  }

  function encodeAddress(value, last) {
    const a = parseAddress(value);
    const out = new Uint8Array(7);
    for (let i = 0; i < 6; i++) {
      const c = i < a.call.length ? a.call.charCodeAt(i) : 0x20;
      out[i] = c << 1;
    }
    out[6] = 0x60 | ((a.ssid & 0x0f) << 1) | (a.repeated ? 0x80 : 0) | (last ? 1 : 0);
    return out;
  }

  /* opts: { from, to, path: [calls...], info: string|Uint8Array,
   *         control = 0x03, pid = 0xF0 }
   * The wire order is destination, source, digipeaters (as APRS expects). */
  function encode(opts) {
    const o = opts || {};
    if (!o.from || !o.to) throw new Error('from and to are required');
    const path = Array.isArray(o.path)
      ? o.path
      : (o.path ? String(o.path).split(',').map((s) => s.trim()).filter(Boolean) : []);
    const addrs = [parseAddress(o.to), parseAddress(o.from)].concat(path.map(parseAddress));
    if (addrs.length > 10) throw new Error('Too many AX.25 addresses (max 10)');
    const info = typeof o.info === 'string' ? textToBytes(o.info) : Uint8Array.from(o.info || []);
    const control = o.control === undefined ? 0x03 : (o.control & 0xff);
    const pid = o.pid === undefined ? 0xf0 : (o.pid & 0xff);
    const out = new Uint8Array(addrs.length * 7 + 2 + info.length);
    let off = 0;
    for (let i = 0; i < addrs.length; i++) {
      out.set(encodeAddress(addrs[i], i === addrs.length - 1), off);
      off += 7;
    }
    out[off++] = control;
    out[off++] = pid;
    out.set(info, off);
    return out;
  }

  /* Returns { from, to, path, control, pid, info, infoBytes, raw, addresses }.
   * Throws on a malformed address field or a truncated frame. */
  function decode(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || []);
    const addrs = [];
    let i = 0;
    while (i + 7 <= b.length && addrs.length < 10) {
      let call = '';
      for (let k = 0; k < 6; k++) {
        const c = b[i + k] >> 1;
        if (c !== 0x20) call += String.fromCharCode(c);
      }
      const ssidByte = b[i + 6];
      addrs.push({
        call: call.trim(),
        ssid: (ssidByte >> 1) & 0x0f,
        repeated: !!(ssidByte & 0x80),
        last: !!(ssidByte & 1),
      });
      i += 7;
      if (ssidByte & 1) break;
    }
    if (addrs.length < 2 || !(b[i - 1] & 1)) throw new Error('Invalid AX.25 address field');
    if (i + 2 > b.length) throw new Error('Truncated AX.25 frame');
    const control = b[i++];
    const pid = b[i++];
    const infoBytes = b.slice(i);
    const info = bytesToText(infoBytes);
    const from = addrs[1];
    const to = addrs[0];
    const path = addrs.slice(2);
    return { from, to, path, control, pid, info, infoBytes, raw: b, addresses: addrs };
  }

  const api = {
    textToBytes, bytesToText, parseAddress, formatCall,
    encodeAddress, encode, decode,
  };
  global.AprsAx25 = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
