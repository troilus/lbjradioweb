'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const A = require('./aprs.js');

test('APRS uncompressed position, status, message and unknown types', () => {
  const pos = A.decodeInfo('=4807.04N/01131.00E>UV-K1 KISSTNCBLE');
  assert.equal(pos.type, 'position');
  assert.ok(Math.abs(pos.lat - (48 + 7.04 / 60)) < 1e-6);
  assert.ok(Math.abs(pos.lon - (11 + 31.00 / 60)) < 1e-6);
  assert.equal(pos.symbolTable, '/');
  assert.equal(pos.symbol, '>');
  assert.equal(pos.comment, 'UV-K1 KISSTNCBLE');
  assert.equal(pos.compressed, false);

  const south = A.decodeInfo('!3352.30S/15112.55E>');
  assert.ok(south.lat < 0 && south.lon > 0);

  const status = A.decodeInfo('>Monitoring 144.800');
  assert.equal(status.type, 'status');
  assert.equal(status.status, 'Monitoring 144.800');

  const msg = A.decodeInfo(':N0CALL-9 :Hello APRS{12');
  assert.equal(msg.type, 'message');
  assert.equal(msg.to, 'N0CALL-9');
  assert.equal(msg.text, 'Hello APRS');
  assert.equal(msg.messageId, '12');

  const unknown = A.decodeInfo('!not a position');
  assert.equal(unknown.type, 'position');
  assert.match(unknown.summary, /unparsed/);
});

test('APRS timestamped position (with and without messaging)', () => {
  const p1 = A.decodeInfo('/092345z4903.50N/07201.75W>Test');
  assert.equal(p1.type, 'position');
  assert.equal(p1.timestamp, '092345z');
  assert.equal(p1.messaging, false);
  assert.ok(Math.abs(p1.lat - (49 + 3.50 / 60)) < 1e-6);
  assert.ok(Math.abs(p1.lon - -(72 + 1.75 / 60)) < 1e-6);
  assert.equal(p1.comment, 'Test');

  const p2 = A.decodeInfo('@092345z4903.50N/07201.75W=');
  assert.equal(p2.messaging, true);
});

test('APRS compressed position decodes base-91 lat/lon', () => {
  /* table '/', lat 48.0 -> "66!!", lon 11.0 -> "Q:!!", symbol '>' */
  const d = A.decodeInfo('!/66!!Q:!!>  hi');
  assert.equal(d.type, 'position');
  assert.equal(d.compressed, true);
  assert.ok(Math.abs(d.lat - 48.0) < 0.001, 'lat ' + d.lat);
  assert.ok(Math.abs(d.lon - 11.0) < 0.001, 'lon ' + d.lon);
  assert.equal(d.comment.trim(), 'hi');
});

test('APRS object, weather and telemetry', () => {
  const obj = A.decodeInfo(';OBJECT   *092345z4903.50N/07201.75W>object comment');
  assert.equal(obj.type, 'object');
  assert.equal(obj.name, 'OBJECT');
  assert.equal(obj.live, true);
  assert.ok(Math.abs(obj.lat - (49 + 3.50 / 60)) < 1e-6);
  assert.equal(obj.comment, 'object comment');

  const wx = A.decodeInfo('_10090556c220s004g005t077');
  assert.equal(wx.type, 'weather');
  assert.equal(wx.text, '10090556c220s004g005t077');

  const tel = A.decodeInfo('T#005,199,000,255,073,123,01101001');
  assert.equal(tel.type, 'telemetry');
  assert.match(tel.text, /^005,199/);
});

test('APRS encodePosition round-trips through decodeInfo', () => {
  const info = A.encodePosition({ lat: 48.1234, lon: 11.5678, comment: 'test' });
  assert.match(info, /^=4807\.40N\/01134\.07E>test$/);
  const d = A.decodeInfo(info);
  assert.equal(d.type, 'position');
  assert.ok(Math.abs(d.lat - 48.1234) < 0.0002);
  assert.ok(Math.abs(d.lon - 11.5678) < 0.0002);
  assert.equal(d.comment, 'test');

  const neg = A.decodeInfo(A.encodePosition({ lat: -33.8688, lon: -151.2093, messaging: false }));
  assert.ok(neg.lat < 0 && neg.lon < 0);
  assert.equal(neg.messaging, false);
});

test('APRS encodePosition carries 59.999 minutes into the degree and validates input', () => {
  assert.equal(A.encodeLat(48 + 59.999 / 60), '4900.00N');
  assert.equal(A.encodeLon(-(11 + 59.999 / 60)), '01200.00W');
  assert.throws(() => A.encodePosition({ lat: 91, lon: 0 }), /Invalid coordinates/);
  assert.throws(() => A.encodePosition({ lat: 0, lon: 181 }), /Invalid coordinates/);
  assert.throws(() => A.encodePosition({ lat: NaN, lon: 0 }), /Invalid coordinates/);
});

test('APRS encodeStatus and encodeMessage', () => {
  assert.equal(A.encodeStatus('hello'), '>hello');
  assert.equal(A.encodeMessage({ to: 'n0call-9', text: 'hi' }), ':N0CALL-9 :hi');
  assert.equal(A.encodeMessage({ to: 'APRS', text: 'hi', id: '7' }), ':APRS     :hi{7');
  assert.throws(() => A.encodeMessage({ to: 'TOOLONG123', text: 'x' }), /Invalid message/);
  assert.throws(() => A.encodeMessage({ to: 'APRS', text: '' }), /empty/);
});
