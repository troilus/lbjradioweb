'use strict';

const test = require('node:test');
const assert = require('node:assert');

const F = require('./font-image.js');

function image(size, fill = 0) {
  const bytes = new Uint8Array(size);
  bytes.fill(fill);
  return bytes;
}

test('both official sizes are accepted', () => {
  const big = F.normalizeFont(image(F.FONT16.size, 0x11));
  assert.equal(big.font.key, 'font16');
  assert.equal(big.bytes.length, 0x3FE40);
  assert.equal(big.stripped, 0);

  const small = F.normalizeFont(image(F.FONT8.size, 0x22));
  assert.equal(small.font.key, 'font8');
  assert.equal(small.bytes.length, 0xFF90);
});

test('the trailing CRLF of the official .fon files is stripped', () => {
  const raw = image(F.FONT16.size, 0x33);
  const withCrlf = new Uint8Array(raw.length + 2);
  withCrlf.set(raw);
  withCrlf[raw.length] = 0x0d;
  withCrlf[raw.length + 1] = 0x0a;

  const loaded = F.normalizeFont(withCrlf);
  assert.equal(loaded.font.key, 'font16');
  assert.equal(loaded.stripped, 2);
  assert.equal(loaded.bytes.length, F.FONT16.size);
  assert.equal(loaded.bytes[0], 0x33);
});

test('a wrong size is rejected instead of guessed', () => {
  assert.throws(() => F.normalizeFont(image(1000)), error => {
    assert.equal(error.code, 'FONT_SIZE');
    assert.equal(error.size, 1000);
    return true;
  });
});

test('write chunks are 128 bytes and even-sized', () => {
  const chunks = F.writeChunks(image(F.FONT8.size));
  assert.equal(chunks.length, Math.ceil(0xFF90 / 128));
  assert.equal(chunks[0].address, 0);
  assert.equal(chunks[0].data.length, 128);
  const last = chunks[chunks.length - 1];
  assert.equal(last.address + last.data.length, F.FONT8.size);
  for (const chunk of chunks) assert.equal(chunk.data.length % 2, 0);
});

test('a CRC sector never exceeds the 4 KiB firmware limit', () => {
  for (const font of F.FONTS) {
    const sectors = F.crcSectors(image(font.size));
    assert.equal(sectors.length, Math.ceil(font.size / 4096));
    for (const sector of sectors) assert.ok(sector.data.length <= 4096);
    const end = sectors[sectors.length - 1];
    assert.equal(end.address + end.data.length, font.size);
  }
});

test('the two font targets do not overlap and stay below the Sonic reserve', () => {
  assert.equal(F.FONT16.base, 0x18E000);
  assert.equal(F.FONT8.base, 0x1CE000);
  assert.ok(F.FONT16.base + F.FONT16.size <= F.FONT8.base);
  assert.ok(F.FONT8.base + F.FONT8.size <= 0x1DE000);
});

test('K10 RailRadio font targets keep the same images at 0x160000 / 0x1A0000', () => {
  assert.equal(F.K10_FONT16.base, 0x160000);
  assert.equal(F.K10_FONT8.base, 0x1A0000);
  assert.equal(F.K10_FONT16.size, F.FONT16.size);
  assert.equal(F.K10_FONT8.size, F.FONT8.size);
  const parsed = F.normalizeFont(image(F.FONT8.size), F.K10_FONTS);
  assert.equal(parsed.font, F.K10_FONT8);
  assert.ok(F.K10_FONT16.base + F.K10_FONT16.size <= F.K10_FONT8.base);
  assert.ok(F.K10_FONT8.base + F.K10_FONT8.size <= 0x160000 + 0x0A0000);
});
