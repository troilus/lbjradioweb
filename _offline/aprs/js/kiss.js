/* KISS TNC framing (TNC-2 KISS, the subset the radio's KISSTNCBLE app uses).
 *
 * Frame: FEND, command byte (port << 4 | command), escaped data, FEND.
 * FEND in data -> FESC TFEND; FESC -> FESC TFESC.
 * The radio's KISS TNC strips the AX.25 FCS on RX and adds it on TX, so KISS
 * data frames here are the AX.25 frame without its 2-byte FCS.
 */
(function (global) {
  'use strict';

  const FEND = 0xc0;
  const FESC = 0xdb;
  const TFEND = 0xdc;
  const TFESC = 0xdd;

  const CMD_DATA = 0;
  const CMD_TXDELAY = 1;
  const CMD_P = 2;
  const CMD_SLOTTIME = 3;
  const CMD_TXTAIL = 4;
  const CMD_FULLDUPLEX = 5;

  class KissParser {
    constructor() {
      this.reset();
    }

    reset() {
      this.inFrame = false;
      this.esc = false;
      this.bad = false;
      this.buf = [];
    }

    /* Feed a Uint8Array (or array of bytes); returns complete frames as
     * [{ port, command, data: Uint8Array }]. A frame is emitted only when
     * its closing FEND arrives; a bad escape discards the rest of that frame. */
    feed(bytes) {
      const out = [];
      if (!bytes) return out;
      for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i] & 0xff;
        if (b === FEND) {
          if (this.inFrame && !this.bad && this.buf.length > 0) {
            const cmd = this.buf[0];
            out.push({
              port: (cmd >> 4) & 0x0f,
              command: cmd & 0x0f,
              data: Uint8Array.from(this.buf.slice(1)),
            });
          }
          this.inFrame = true;
          this.esc = false;
          this.bad = false;
          this.buf = [];
          continue;
        }
        if (!this.inFrame) continue;
        if (this.esc) {
          this.esc = false;
          if (b === TFEND) this.buf.push(FEND);
          else if (b === TFESC) this.buf.push(FESC);
          else { this.bad = true; this.buf = []; }
          continue;
        }
        if (b === FESC) {
          this.esc = true;
          continue;
        }
        this.buf.push(b);
      }
      return out;
    }
  }

  /* Encode one KISS frame. data may be a Uint8Array or array of bytes. */
  function encode(data, command, port) {
    const cmd = command === undefined ? CMD_DATA : (command & 0x0f);
    const prt = port === undefined ? 0 : (port & 0x0f);
    const src = data instanceof Uint8Array ? data : Uint8Array.from(data || []);
    const out = [FEND, (prt << 4) | cmd];
    for (let i = 0; i < src.length; i++) {
      const b = src[i] & 0xff;
      if (b === FEND) out.push(FESC, TFEND);
      else if (b === FESC) out.push(FESC, TFESC);
      else out.push(b);
    }
    out.push(FEND);
    return Uint8Array.from(out);
  }

  const api = {
    FEND, FESC, TFEND, TFESC,
    CMD_DATA, CMD_TXDELAY, CMD_P, CMD_SLOTTIME, CMD_TXTAIL, CMD_FULLDUPLEX,
    KissParser, encode,
  };
  global.AprsKiss = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
