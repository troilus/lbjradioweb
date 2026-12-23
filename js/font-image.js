// Chinese font images in the radio's external SPI flash.
//
// 16x16 glyphs live at 0x18E000 (261,696 B) and 8x8 at 0x1CE000 (65,424 B),
// the spare area between the overlay-app slots (which end at 0x162000) and the
// Sonic 4K reserve (0x1DE000). Both regions are shared across config banks, so
// writing them never touches channels, settings or calibration.
//
// The official .fon files carry one trailing CRLF that the firmware never
// stores (tools/font_write.py strips it the same way). Everything here is pure
// (no DOM) so it can be unit-tested with `node --test`.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.UVTOOLS_FONT_IMAGE = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SECTOR_SIZE = 0x1000;   // 4 KiB erase sector
  const WRITE_CHUNK = 128;      // PY25Q16_RAW_CHUNK_SIZE / 0x073C payload

  const FONT16 = {
    key: 'font16',
    label: '16\u00d716',
    base: 0x18E000,
    size: 0x3FE40,              // 261,696
    file: '16x16.fon',
    url: 'archive/fonts/16x16.fon'
  };
  const FONT8 = {
    key: 'font8',
    label: '8\u00d78',
    base: 0x1CE000,
    size: 0xFF90,               // 65,424
    file: '8x8.fon',
    url: 'archive/fonts/8x8.fon'
  };
  const FONTS = [FONT16, FONT8];

  // UV-K10 Pro RailRadio keeps its Chinese fonts at 0x160000 / 0x1A0000.
  // The official .fon files and sizes are identical to the K1 targets.
  const K10_FONT16 = Object.assign({}, FONT16, { base: 0x160000 });
  const K10_FONT8 = Object.assign({}, FONT8, { base: 0x1A0000 });
  const K10_FONTS = [K10_FONT16, K10_FONT8];

  function bytesOf(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    throw new TypeError('font data must be a Uint8Array or ArrayBuffer');
  }

  // Strip the trailing CRLF the official .fon files carry, then match by size.
  // Returns { font, bytes, stripped } or throws an Error with code FONT_SIZE.
  function normalizeFont(input, fonts) {
    let bytes = bytesOf(input);
    let stripped = 0;
    const targets = fonts || FONTS;
    const sizes = targets.map(font => font.size);

    if (!sizes.includes(bytes.length)) {
      let end = bytes.length;
      while (end > 0 && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end--;
      if (end !== bytes.length && sizes.includes(end)) {
        stripped = bytes.length - end;
        bytes = bytes.subarray(0, end);
      }
    }

    const font = targets.find(target => target.size === bytes.length) || null;
    if (!font) {
      const error = new Error('unsupported font size');
      error.code = 'FONT_SIZE';
      error.size = bytes.length;
      throw error;
    }
    return { font: font, bytes: bytes, stripped: stripped };
  }

  function sectorCount(size) {
    return Math.ceil(size / SECTOR_SIZE);
  }

  // Split one image into 128-byte 0x073C chunks. The request frame declares
  // 10 + len bytes; an odd len would be zero-padded to an even frame and then
  // fail the firmware's `len == Header.Size - 10` check, so pad odd tails with
  // 0xFF (they land in the unused tail of the image's last sector).
  function writeChunks(bytes) {
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += WRITE_CHUNK) {
      const end = Math.min(offset + WRITE_CHUNK, bytes.length);
      let part = bytes.subarray(offset, end);
      if (part.length % 2 !== 0) {
        const padded = new Uint8Array(part.length + 1);
        padded.set(part);
        padded[part.length] = 0xff;
        part = padded;
      }
      chunks.push({ address: offset, data: part, length: end - offset });
    }
    return chunks;
  }

  // One 0x073E CRC-32 check per 4 KiB sector (the firmware caps len at 4096).
  function crcSectors(bytes) {
    const sectors = [];
    for (let offset = 0; offset < bytes.length; offset += SECTOR_SIZE) {
      const end = Math.min(offset + SECTOR_SIZE, bytes.length);
      sectors.push({ address: offset, data: bytes.subarray(offset, end) });
    }
    return sectors;
  }

  return {
    SECTOR_SIZE,
    WRITE_CHUNK,
    FONT16,
    FONT8,
    FONTS,
    K10_FONT16,
    K10_FONT8,
    K10_FONTS,
    normalizeFont,
    sectorCount,
    writeChunks,
    crcSectors
  };
});
