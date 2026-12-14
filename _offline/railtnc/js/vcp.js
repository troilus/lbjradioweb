/* VCP framing for the resident firmware's monitor command (0x0740).
 *
 * The radio speaks the UV Studio command/reply protocol over the same CDC
 * port: [AB CD][size][XOR-obfuscated body][2 footer bytes][DC BA].  Replies
 * carry no CRC (the two bytes before DC BA are a fixed obfuscated tail), so a
 * reply is validated by its footer and the body's inner ID/size only.
 *
 * 0x0740 is a poll.  The reply body is:
 *   [0] Len    record bytes that follow (0 = nothing new)
 *   [1] Drops  records the radio's ring had to drop since the last poll
 *   [2] Mode   0 = LBJ channel, 1 = TDCS channel, 2 = something else
 *   [3] Rssi   int8, dBm of the channel being received
 *   [4..]      records, each [type][payload len][payload]
 *                type 1 LBJ : addr(4 LE) func(1) BCD ASCII chars
 *                type 2 TDCS: the raw 45-byte A-class frame
 *
 * The host parses every field itself; the radio only hands over what its own
 * decoder produced.
 */
(function (global) {
  'use strict';

  const OBFUS = new Uint8Array([
    0x16, 0x6C, 0x14, 0xE6, 0x2E, 0x91, 0x0D, 0x40,
    0x21, 0x35, 0xD5, 0x40, 0x13, 0x03, 0xE9, 0x80,
  ]);

  const MSG_DEV_INFO = 0x0514;
  const MSG_DEV_INFO_RESP = 0x0515;
  const MSG_MONITOR = 0x0740;
  const MSG_MONITOR_RESP = 0x0741;

  const REC_LBJ = 1;
  const REC_TDCS = 2;

  function crc16(buf, off, size) {
    let crc = 0;
    for (let i = 0; i < size; i++) {
      crc ^= (buf[off + i] & 0xFF) << 8;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x8000) ? (((crc << 1) ^ 0x1021) & 0xFFFF)
                             : ((crc << 1) & 0xFFFF);
      }
    }
    return crc;
  }

  /* The resident firmware obfuscates every frame with a fixed XOR key
   * (`bIsEncrypted` is a compile-time true), but the vendor firmware's BLE
   * channel is plain.  `encrypted === false` builds/decodes the same framing
   * without the XOR, so a Bluetooth link can probe both without a firmware
   * change. */
  function makePacket(msgType, data, encrypted) {
    const enc = encrypted !== false;
    const d = data || new Uint8Array(0);
    let msgLen = 4 + d.length;
    if (msgLen % 2) msgLen++;
    const buf = new Uint8Array(8 + msgLen);

    buf[0] = 0xAB;
    buf[1] = 0xCD;
    buf[2] = msgLen & 0xFF;
    buf[3] = (msgLen >> 8) & 0xFF;
    buf[4] = msgType & 0xFF;
    buf[5] = (msgType >> 8) & 0xFF;
    buf[6] = d.length & 0xFF;
    buf[7] = (d.length >> 8) & 0xFF;
    buf.set(d, 8);

    const crc = crc16(buf, 4, msgLen);
    buf[4 + msgLen] = crc & 0xFF;
    buf[5 + msgLen] = (crc >> 8) & 0xFF;

    for (let i = 0; i < msgLen + 2; i++) {
      if (enc) buf[4 + i] ^= OBFUS[i % 16];
    }

    buf[6 + msgLen] = 0xDC;
    buf[7 + msgLen] = 0xBA;
    return buf;
  }

  function devInfoPacket(encrypted) {
    const ts = Date.now() >>> 0;
    return makePacket(MSG_DEV_INFO, new Uint8Array([
      ts & 0xFF, (ts >> 8) & 0xFF, (ts >> 16) & 0xFF, (ts >> 24) & 0xFF,
    ]), encrypted);
  }

  function monitorPacket(encrypted) {
    return makePacket(MSG_MONITOR, null, encrypted);
  }

  class Parser {
    constructor(onMessage, options) {
      this.onMessage = onMessage;
      this.encrypted = !options || options.encrypted !== false;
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
        /* A length field outside the protocol range means the AB CD sync was
         * found inside a corrupted payload: waiting for that many bytes would
         * stall the parser until the buffer grew to it. */
        if (len < 4 || len > 512) {
          if (!this.badRun) {
            this.badRun = true;
            this.bad++;
            if (this.onBad) this.onBad({ len, head: b.slice(0, 16) });
          }
          b.splice(0, 1);
          continue;
        }
        if (b.length < end + 2) return;

        if (b[end] !== 0xDC || b[end + 1] !== 0xBA) {
          this.dropped++;
          /* Byte loss on the wire (a busy-wait UART that skips a byte on TXE
           * timeout): the length is still the radio's, the footer has shifted.
           * Count it and show the head so the operator can tell this from a
           * page the radio never sent.  The byte-by-byte rescan below can find
           * several false AB CD syncs inside the same damage, so the counter
           * only moves once until a good frame is parsed. */
          if (!this.badRun) {
            this.badRun = true;
            this.bad++;
            if (this.onBad) this.onBad({ len, head: b.slice(0, 16) });
          }
          b.splice(0, 1);
          continue;
        }
        this.badRun = false;

        const body = new Uint8Array(len);
        for (let i = 0; i < len; i++) {
          body[i] = b[4 + i] ^ (this.encrypted ? OBFUS[i % 16] : 0);
        }
        const msgType = body[0] | (body[1] << 8);
        const data = body.slice(4);
        b.splice(0, end + 2);
        if (this.onMessage) this.onMessage(msgType, data);
      }
    }
  }

  function status(data) {
    return {
      len: data[0] | 0,
      drops: data[1] | 0,
      mode: data[2] | 0,
      rssi: (data[3] << 24) >> 24,
    };
  }

  /* Walk the record block.  A record that would run past `len` (a truncated
   * reply) stops the walk instead of producing half a page. */
  function records(data, len) {
    const out = [];
    let i = 4;
    const end = Math.min(data.length, 4 + (len | 0));
    while (i + 2 <= end) {
      const type = data[i];
      const plen = data[i + 1];
      if (i + 2 + plen > end) break;

      if (type === REC_LBJ && plen >= 5) {
        const addr = (data[i + 2] | (data[i + 3] << 8) |
                      (data[i + 4] << 16) | (data[i + 5] << 24)) >>> 0;
        let bcd = '';
        for (let k = 0; k < plen - 5; k++) {
          bcd += String.fromCharCode(data[i + 7 + k]);
        }
        out.push({ type: 'lbj', addr, func: data[i + 6], bcd, len: bcd.length });
      } else if (type === REC_TDCS && plen >= 45) {
        out.push({ type: 'tdcs', frame: data.slice(i + 2, i + 2 + 45) });
      }
      i += 2 + plen;
    }
    return out;
  }

  const api = {
    OBFUS, MSG_DEV_INFO, MSG_DEV_INFO_RESP, MSG_MONITOR, MSG_MONITOR_RESP,
    REC_LBJ, REC_TDCS, crc16, makePacket, devInfoPacket, monitorPacket,
    Parser, status, records,
  };
  global.RailVcp = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
