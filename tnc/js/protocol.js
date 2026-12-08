/* RAIL TNC wire protocol.
 *
 * The radio (App/apps/railtnc) is a continuous soft-bit pipe: it appends every
 * bit its three slicers decide to a block and writes a block every ~107 ms.
 * It never hunts sync, frames or decodes - the page does all of that, so a
 * page boundary never depends on a signal-strength guess.  Version 3 carries
 * two bits per bit - the hard decision and one "marginal" flag - so the page
 * can run the soft BCH the resident runs (and more).
 *
 *   0  'R'                     13..16 t_ms (uint32 LE, block start)
 *   1  'T'                     17..19 reserved (0)
 *   2  version (3)             20..   payload, per slicer:
 *   3  flags: b0 type (0=bits)         ceil(nbits[i]*2/8) bytes, 2 bits per
 *             b1 mode (0=LBJ 1=TDCS)    bit, MSB first (bit << 1 | marginal)
 *             b2 gap (bits lost)        then crc16 LE over header+payload
 *             b3 host present
 *   4  drops (uint8)
 *   5  rssi (int8)
 *   6  seq (uint8)
 *   7  nbits[0] (uint16 LE)
 *   9  nbits[1]
 *  11  nbits[2]
 *
 * `gap` says the stream is not continuous across this block (mode change, host
 * reconnect, a write that timed out): the framers are reset, exactly as the
 * firmware resets a receiver that lost sync.  nbits are not equal - the three
 * DPLLs slip a bit against each other and none may be padded.
 *
 * Version 2 (a burst per block, start/cont/end flags) and version 1 (one bit
 * per bit, 16-byte header) are still parsed so an older app keeps working.
 */
(function (global) {
  'use strict';

  const MAGIC0 = 0x52;   /* 'R' */
  const MAGIC1 = 0x54;   /* 'T' */
  const HEADER = 20;
  const HEADER_V1 = 16;
  const MAX_PAYLOAD = 3 * 341;

  function crc16(bytes, start, end) {
    let c = 0xFFFF;
    for (let i = start; i < end; i++) {
      c ^= bytes[i] << 8;
      for (let b = 0; b < 8; b++)
        c = (c & 0x8000) ? (((c << 1) ^ 0x1021) & 0xFFFF) : ((c << 1) & 0xFFFF);
    }
    return c;
  }

  /* 32-bit popcount, shared by the LBJ and TDCS decoders. */
  function pc32(x) {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    x = (x + (x >>> 4)) & 0x0F0F0F0F;
    return ((x * 0x01010101) >>> 24) & 0xFF;
  }

  function unpackBits(bytes, off, count) {
    const out = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const byte = bytes[off + (i >> 3)];
      out[i] = (byte >> (7 - (i & 7))) & 1;
    }
    return out;
  }

  /* Two bits per bit: bit << 1 | marginal. */
  function unpackSoft(bytes, off, count) {
    const bits = new Uint8Array(count);
    const conf = new Uint8Array(count);
    for (let i = 0; i < count; i++) {
      const b = i * 2;
      const v = (bytes[off + (b >> 3)] >> (6 - (b & 7))) & 3;
      bits[i] = (v >> 1) & 1;
      conf[i] = v & 1;
    }
    return { bits, conf };
  }

  function blockedTrain(n) {
    n = Number(n) || 0;
    return (n >= 90001 && n <= 91998) || (n >= 93001 && n <= 94998);
  }

  /* Concatenate the per-block bit history that covers [t0, t1] into one window
   * per slicer.  Used for the raw page's waveform; the window is padded a few
   * blocks on each side so a page's sync is inside it. */
  function waveWindow(hist, t0, t1) {
    if (!hist || !hist.length) return null;
    const from = (t0 || 0) - 300;
    const to = (t1 || 0) + 100;
    const sel = hist.filter((b) => b.tMs >= from && b.tMs <= to);
    if (!sel.length) return null;
    let len = sel.reduce((n, b) => n + b.bits[0].length, 0);
    /* Bound one window to 2.5 s (the start, i.e. the sync, is what matters):
     * 200 entries x 3 slicers must stay small in memory. */
    const cap = 3000;
    if (len > cap) len = cap;
    const bits = [new Uint8Array(len), new Uint8Array(len), new Uint8Array(len)];
    let k = 0;
    for (const b of sel) {
      const n = Math.min(b.bits[0].length, len - k);
      if (n <= 0) break;
      for (let s = 0; s < 3; s++) bits[s].set(b.bits[s].subarray(0, n), k);
      k += n;
    }
    return { t0: sel[0].tMs, len, bits };
  }

  function findPocsagSync(bits) {
    let sr = 0;
    for (let i = 0; i < bits.length; i++) {
      sr = ((sr << 1) | (bits[i] & 1)) >>> 0;
      if (i >= 31) {
        const e = pc32((sr ^ 0x7CD215D8) >>> 0);
        if (e <= 2 || e >= 30) return i - 31;
      }
    }
    return null;
  }

  /* Bits <-> hex for the localStorage copy of a waveform (4 bits per char). */
  function bitsToHex(bits) {
    let out = '';
    for (let i = 0; i < bits.length; i += 4) {
      let v = 0;
      for (let k = 0; k < 4; k++) v = (v << 1) | (bits[i + k] ? 1 : 0);
      out += '0123456789abcdef'[v];
    }
    return out;
  }

  function hexToBits(hex, len) {
    const bits = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      const v = parseInt(hex[i >> 2] || '0', 16);
      bits[i] = (v >> (3 - (i & 3))) & 1;
    }
    return bits;
  }

  class Parser {
    constructor(onFrame) {
      this.buf = new Uint8Array(0);
      this.onFrame = onFrame;
      this.dropped = 0;
    }

    push(chunk) {
      if (!chunk || !chunk.length) return;
      const merged = new Uint8Array(this.buf.length + chunk.length);
      merged.set(this.buf, 0);
      merged.set(chunk, this.buf.length);
      this.buf = merged;
      this.parse();
    }

    parse() {
      while (this.buf.length >= 4) {
        let start = -1;
        for (let i = 0; i + 1 < this.buf.length; i++) {
          if (this.buf[i] === MAGIC0 && this.buf[i + 1] === MAGIC1) {
            start = i;
            break;
          }
        }
        if (start < 0) {
          const keep = this.buf[this.buf.length - 1] === MAGIC0 ? 1 : 0;
          this.buf = this.buf.slice(this.buf.length - keep);
          return;
        }
        if (start > 0) {
          this.dropped += start;
          this.buf = this.buf.slice(start);
        }
        if (this.buf.length < 4) return;

        const ver = this.buf[2];
        const hdr = (ver === 1) ? HEADER_V1 : HEADER;
        if (this.buf.length < hdr + 2) return;

        const nbits = (ver === 1)
          ? [this.buf[7], this.buf[8], this.buf[9]]
          : [this.buf[7] | (this.buf[8] << 8),
             this.buf[9] | (this.buf[10] << 8),
             this.buf[11] | (this.buf[12] << 8)];
        let payload = 0;
        for (const n of nbits)
          payload += (ver === 1) ? ((n + 7) >> 3) : ((n + 3) >> 2);
        if (payload > MAX_PAYLOAD) {
          this._dropOne();
          continue;
        }
        const total = hdr + payload + 2;
        if (this.buf.length < total) return;

        const want = crc16(this.buf, 0, hdr + payload);
        const got = this.buf[hdr + payload] |
                    (this.buf[hdr + payload + 1] << 8);
        if (want !== got) {
          this._dropOne();
          continue;
        }

        const flags = this.buf[3];
        const v3 = ver >= 3;
        const frame = {
          version: ver,
          type: flags & 1,
          mode: (flags >> 1) & 1,
          /* v3: b2 gap, b3 host.  v2: b2 start, b3 cont, b4 host,
           * b5 overflow, b6 end.  The page only needs "reset the framers"
           * and "the host is there", so both map onto gap/host. */
          gap: v3 ? !!(flags & 4) : false,
          start: v3 ? false : !!(flags & 4),
          cont: v3 ? false : !!(flags & 8),
          host: v3 ? !!(flags & 8) : !!(flags & 16),
          ovf: v3 ? false : !!(flags & 32),
          end: v3 ? false : !!(flags & 64),
          drops: this.buf[4],
          rssi: (this.buf[5] << 24) >> 24,
          seq: this.buf[6],
          nbits,
          tMs: (ver === 1)
            ? ((this.buf[10] | (this.buf[11] << 8) |
                (this.buf[12] << 16) | (this.buf[13] << 24)) >>> 0)
            : ((this.buf[13] | (this.buf[14] << 8) |
                (this.buf[15] << 16) | (this.buf[16] << 24)) >>> 0),
          bits: [],
          soft: [],
          raw: this.buf.slice(0, total),
        };
        let off = hdr;
        for (const n of nbits) {
          if (ver === 1) {
            frame.bits.push(unpackBits(this.buf, off, n));
            frame.soft.push(null);
            off += (n + 7) >> 3;
          } else {
            const u = unpackSoft(this.buf, off, n);
            frame.bits.push(u.bits);
            frame.soft.push(u.conf);
            off += (n + 3) >> 2;
          }
        }
        this.buf = this.buf.slice(total);
        try {
          this.onFrame(frame);
        } catch (e) {
          if (global.console) global.console.error(e);
        }
      }
    }

    _dropOne() {
      this.dropped++;
      this.buf = this.buf.slice(1);
    }
  }

  const api = { MAGIC0, MAGIC1, HEADER, crc16, pc32, unpackBits, unpackSoft,
                blockedTrain, waveWindow, findPocsagSync, bitsToHex, hexToBits,
                Parser };
  global.RailProtocol = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
