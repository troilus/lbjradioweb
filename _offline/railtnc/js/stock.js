/* K10 Pro stock (vendor) command framing, for the BLE link only.
 *
 * The K1 has no Bluetooth of its own: a K-head adapter carries the K5 command
 * set (0x0514/0x0740) over obfuscated frames.  The K10 Pro has a built-in
 * module (service 0xFF12) and speaks the vendor protocol instead:
 *
 *   AB CD | n u16 | payload (n) | CRC-16/0x8408 u16 | DC BA
 *   payload = cmd u16 | body len u16 | body
 *
 * i.e. the same envelope without the XOR, with a real CRC over the payload,
 * and no 2-byte padding (the device's frame_now() writes n as-is).  Commands
 * this page uses:
 *
 *   0x02BC -> 0x02BD  handshake, body [session u32][UTC u32]; the reply body is
 *                     Version[16], custom-key/lock flags, HardwareModel,
 *                     CalibrationFormat, Challenge[4] - HardwareModel 2 with
 *                     CalibrationFormat 2 is the UV-K10 Pro.
 *   0x0740 -> 0x0741  decoded-page poll, body [Len][Drops][Mode][Rssi][records]
 *                     (identical to the K5 0x0741 body, so the page reuses
 *                     RailVcp.status/records).
 *   0x0744            the same body, pushed unsolicited after each decoded page
 *                     (the phone app's onRailFrameReceived).
 *
 * Host->radio frames are kept under 20 bytes (0x02BC is exactly 20, 0x0740 is
 * 12) so an MTU-23 writeWithoutResponse fits; a longer command (0x02C3 flash
 * read is 24 B) would have to be chunked by ble.js.
 */
(function (global) {
  'use strict';

  const MSG_HANDSHAKE = 0x02BC;
  const MSG_HANDSHAKE_RESP = 0x02BD;
  const MSG_RSSI = 0x02CF;
  const MSG_RSSI_RESP = 0x02D0;
  const MSG_BATTERY = 0x02D1;
  const MSG_BATTERY_RESP = 0x02D2;
  const MSG_READ_FLASH = 0x02C3;
  const MSG_READ_FLASH_RESP = 0x02C4;
  const MSG_MONITOR = 0x0740;
  const MSG_MONITOR_RESP = 0x0741;
  const MSG_PUSH = 0x0744;
  const MSG_REBOOT = 0x05DD;

  /* CRC-16/X-25 as K10_BLE_Crc8408() computes it: reflected, poly 0x8408,
   * init 0xFFFF, final complement.  Not the K5 0x1021 MSB-first one. */
  function crc8408(buf, off, size) {
    let c = 0xFFFF;
    const start = off || 0;
    for (let i = 0; i < size; i++) {
      c ^= buf[start + i] & 0xFF;
      for (let b = 0; b < 8; b++) {
        c = (c & 1) ? ((c >>> 1) ^ 0x8408) : (c >>> 1);
      }
    }
    return (~c) & 0xFFFF;
  }

  function makePacket(cmd, body) {
    const d = body || new Uint8Array(0);
    const n = 4 + d.length;
    const buf = new Uint8Array(n + 8);
    buf[0] = 0xAB;
    buf[1] = 0xCD;
    buf[2] = n & 0xFF;
    buf[3] = (n >> 8) & 0xFF;
    buf[4] = cmd & 0xFF;
    buf[5] = (cmd >> 8) & 0xFF;
    buf[6] = d.length & 0xFF;
    buf[7] = (d.length >> 8) & 0xFF;
    buf.set(d, 8);
    const crc = crc8408(buf, 4, n);
    buf[4 + n] = crc & 0xFF;
    buf[5 + n] = (crc >> 8) & 0xFF;
    buf[6 + n] = 0xDC;
    buf[7 + n] = 0xBA;
    return buf;
  }

  /* The device stores body[0..4) as VCP_Timestamp; a later 0x02C3 has to send
   * the same value back, so the page keeps the session it chose. */
  function handshakePacket(session, utc) {
    const s = (session === undefined) ? 0 : (session >>> 0);
    const t = (utc === undefined) ? (Math.floor(Date.now() / 1000) >>> 0) : (utc >>> 0);
    const d = new Uint8Array(8);
    const v = new DataView(d.buffer);
    v.setUint32(0, s, true);
    v.setUint32(4, t, true);
    return makePacket(MSG_HANDSHAKE, d);
  }

  function monitorPacket() {
    return makePacket(MSG_MONITOR, null);
  }

  class Parser {
    constructor(onMessage, options) {
      this.onMessage = onMessage;
      this.onBad = options && options.onBad ? options.onBad : null;
      this.buf = [];
      this.dropped = 0;
      this.bad = 0;
      this.badRun = false;          /* one corruption = one counted frame  */
    }

    push(bytes) {
      for (let i = 0; i < bytes.length; i++) this.buf.push(bytes[i]);
      this.drain();
    }

    noteBad(len, b) {
      if (this.badRun) return;
      this.badRun = true;
      this.bad++;
      if (this.onBad) this.onBad({ len, head: b.slice(0, 16) });
    }

    drain() {
      const b = this.buf;
      for (;;) {
        if (b.length < 2) return;

        let p = -1;
        for (let i = 0; i + 1 < b.length; i++) {
          if (b[i] === 0xAB && b[i + 1] === 0xCD) { p = i; break; }
        }
        if (p < 0) {
          const keep = b[b.length - 1] === 0xAB ? 1 : 0;
          this.dropped += b.length - keep;
          b.splice(0, b.length - keep);
          return;
        }
        if (p > 0) {
          this.dropped += p;
          b.splice(0, p);
        }

        if (b.length < 8) return;
        const len = b[2] | (b[3] << 8);
        const end = 6 + len;                 /* DC BA sits at end, end+1 */
        if (len < 4 || len > 512) {
          this.noteBad(len, b);
          b.splice(0, 1);
          continue;
        }
        if (b.length < end + 2) return;

        if (b[end] !== 0xDC || b[end + 1] !== 0xBA) {
          this.dropped++;
          this.noteBad(len, b);
          b.splice(0, 1);
          continue;
        }

        const payload = b.slice(4, 4 + len);
        const want = b[4 + len] | (b[5 + len] << 8);
        if (crc8408(payload, 0, len) !== want) {
          /* A K5 reply only has a fixed two-byte tail where this CRC sits, so
           * it can never reach here; a mismatch is line damage. */
          this.dropped++;
          this.noteBad(len, b);
          b.splice(0, 1);
          continue;
        }

        this.badRun = false;
        const msgType = payload[0] | (payload[1] << 8);
        const data = new Uint8Array(payload.slice(4));
        b.splice(0, end + 2);
        if (this.onMessage) this.onMessage(msgType, data);
      }
    }
  }

  const api = {
    MSG_HANDSHAKE, MSG_HANDSHAKE_RESP, MSG_RSSI, MSG_RSSI_RESP,
    MSG_BATTERY, MSG_BATTERY_RESP, MSG_READ_FLASH, MSG_READ_FLASH_RESP,
    MSG_MONITOR, MSG_MONITOR_RESP, MSG_PUSH, MSG_REBOOT,
    crc8408, makePacket, handshakePacket, monitorPacket, Parser,
  };
  global.RailK10 = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
