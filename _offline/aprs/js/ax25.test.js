'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const A = require('./ax25.js');

function addr(call, last) {
  const [name, ssid] = call.split('-');
  const out = [];
  for (let i = 0; i < 6; i++) out.push((i < name.length ? name.charCodeAt(i) : 0x20) << 1);
  out.push(0x60 | ((parseInt(ssid || '0', 10) & 0x0f) << 1) | (last ? 1 : 0));
  return out;
}

test('AX.25 encode matches the upstream kiss_host.py frame bytes', () => {
  const expected = Uint8Array.from([
    ...addr('APDR16', false),
    ...addr('N0CALL-9', false),
    ...addr('WIDE1-1', true),
    0x03, 0xf0,
    ...Array.from(Buffer.from('>UV-K1 KISS TNC test', 'ascii')),
  ]);
  const frame = A.encode({
    from: 'N0CALL-9', to: 'APDR16', path: ['WIDE1-1'],
    info: '>UV-K1 KISS TNC test',
  });
  assert.deepEqual(Array.from(frame), Array.from(expected));
});

test('AX.25 decode extracts from/to/path/control/pid/info and round-trips', () => {
  const frame = A.encode({
    from: 'F4WAT-7', to: 'APRS', path: ['WIDE1-1', 'WIDE2-1'],
    info: '=4807.04N/01131.00E>UV-K1 KISSTNCBLE',
  });
  const ax = A.decode(frame);
  assert.equal(A.formatCall(ax.from), 'F4WAT-7');
  assert.equal(A.formatCall(ax.to), 'APRS');
  assert.deepEqual(ax.path.map(A.formatCall), ['WIDE1-1', 'WIDE2-1']);
  assert.equal(ax.control, 0x03);
  assert.equal(ax.pid, 0xf0);
  assert.equal(ax.info, '=4807.04N/01131.00E>UV-K1 KISSTNCBLE');
  assert.equal(ax.infoBytes.length, ax.info.length);
});

test('AX.25 addresses: no SSID, SSID 15, repeated digipeater H bit', () => {
  assert.equal(A.formatCall(A.parseAddress('N0CALL')), 'N0CALL');
  assert.equal(A.formatCall(A.parseAddress('n0call-15')), 'N0CALL-15');
  const bytes = A.encodeAddress({ call: 'WIDE2', ssid: 2, repeated: true }, true);
  assert.equal(bytes[6] & 0x80, 0x80);
  assert.equal(bytes[6] & 1, 1);
  const ax = A.decode(A.encode({
    from: 'N0CALL', to: 'APRS',
    path: [{ call: 'WIDE1', ssid: 1, repeated: true }], info: '>x',
  }));
  assert.equal(ax.path[0].repeated, true);
  assert.equal(A.formatCall(ax.path[0]), 'WIDE1-1');
});

test('AX.25 rejects bad callsigns, SSIDs and truncated frames', () => {
  assert.throws(() => A.parseAddress('TOOLONG1'), /Invalid callsign/);
  assert.throws(() => A.parseAddress('N0CALL-16'), /Invalid SSID/);
  assert.throws(() => A.parseAddress('N0CALL-X'), /Invalid callsign/);
  assert.throws(() => A.encode({ from: '', to: 'APRS', info: 'x' }), /from and to/);
  assert.throws(() => A.decode(Uint8Array.from([0, 0, 0])), /Invalid AX.25/);
  const oneAddr = Uint8Array.from([...addr('APRS', true), 0x03, 0xf0]);
  assert.throws(() => A.decode(oneAddr), /Invalid AX.25/);
});

test('AX.25 path may be a comma separated string', () => {
  const f1 = A.encode({ from: 'N0CALL', to: 'APRS', path: 'WIDE1-1,WIDE2-2', info: '>a' });
  const f2 = A.encode({ from: 'N0CALL', to: 'APRS', path: ['WIDE1-1', 'WIDE2-2'], info: '>a' });
  assert.deepEqual(Array.from(f1), Array.from(f2));
});
