'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const K = require('./kiss.js');

test('KISS encode escapes FEND/FESC and round-trips through the parser', () => {
  const data = Uint8Array.from([0x82, 0x84, 0xc0, 0xdb, 0xdc, 0xdd, 0x03, 0xf0, 0x00]);
  const wire = K.encode(data, K.CMD_DATA);
  assert.equal(wire[0], K.FEND);
  assert.equal(wire[1], 0x00);
  assert.equal(wire[wire.length - 1], K.FEND);
  /* Raw FEND/FESC bytes in the payload must be escaped. */
  const inner = Array.from(wire.slice(2, -1));
  assert.ok(inner.includes(K.FESC));
  assert.ok(!inner.includes(K.FEND));
  assert.ok(inner.includes(K.TFEND));
  assert.ok(inner.includes(K.TFESC));

  const parser = new K.KissParser();
  const frames = parser.feed(wire);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].port, 0);
  assert.equal(frames[0].command, K.CMD_DATA);
  assert.deepEqual(Array.from(frames[0].data), Array.from(data));
});

test('KISS parser reassembles frames split across arbitrary chunks and ignores idle FENDs', () => {
  const a = K.encode(Uint8Array.from([1, 2, 3]), K.CMD_DATA);
  const b = K.encode(Uint8Array.from([4, 5, 0xc0, 6]), K.CMD_DATA);
  const stream = Uint8Array.from([0xc0, 0xc0, ...a, ...b, 0xc0]);
  const parser = new K.KissParser();
  const out = [];
  for (let i = 0; i < stream.length; i++) {
    out.push(...parser.feed(stream.slice(i, i + 1)));
  }
  assert.equal(out.length, 2);
  assert.deepEqual(Array.from(out[0].data), [1, 2, 3]);
  assert.deepEqual(Array.from(out[1].data), [4, 5, 0xc0, 6]);
});

test('KISS parser carries the command nibble and port nibble', () => {
  const parser = new K.KissParser();
  const frames = parser.feed(K.encode([30], K.CMD_TXDELAY, 1));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].port, 1);
  assert.equal(frames[0].command, K.CMD_TXDELAY);
  assert.deepEqual(Array.from(frames[0].data), [30]);
});

test('KISS parser discards a frame with an invalid escape and recovers at the next FEND', () => {
  const parser = new K.KissParser();
  const bad = Uint8Array.from([K.FEND, 0x00, 0x82, K.FESC, 0x00, 0x83, K.FEND]);
  const good = K.encode([9, 8], K.CMD_DATA);
  const out = parser.feed(Uint8Array.from([...bad, ...good]));
  assert.equal(out.length, 1);
  assert.deepEqual(Array.from(out[0].data), [9, 8]);
});

test('KISS parser ignores bytes before the first FEND and empty frames', () => {
  const parser = new K.KissParser();
  const stream = Uint8Array.from([0x00, 0x11, 0x22, K.FEND, K.FEND, 0x00, 0x41, K.FEND]);
  const out = parser.feed(stream);
  assert.equal(out.length, 1);
  assert.deepEqual(Array.from(out[0].data), [0x41]);
});
