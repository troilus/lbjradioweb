'use strict';
const test = require('node:test');
const assert = require('node:assert');
const Log = require('./radio-log.js');

function crc8(bytes) {
  let crc = 0x5A;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] & 0xFF;
    for (let bit = 0; bit < 8; bit++)
      crc = (crc & 0x80) ? ((crc << 1) ^ 0x31) & 0xFF : (crc << 1) & 0xFF;
  }
  return crc;
}

test('parses a committed LBJ log record and skips blank slots', () => {
  const img = new Uint8Array(Log.LBJ_SIZE).fill(0xFF);
  const r = img.subarray(0, 32);
  r[0] = 0x3E;                 // SPD | KM | MDL | LOC | RT (ASCII)
  r[1] = 0x4B; r[2] = 0x20;    // "K "
  r[3] = 0x12; r[4] = 0x34; r[5] = 0x56;
  const dv = new DataView(r.buffer, r.byteOffset, r.byteLength);
  dv.setUint16(6, 120, true);
  r[8] = 0xD2; r[9] = 0x04; r[10] = 0; // 1234 = 123.4 km
  dv.setUint16(11, 101, true);
  r[13] = 0; r[14] = 0; r[15] = 0x12; r[16] = 0x34;
  r[17] = 0x4A; r[18] = 0x47; r[19] = 0x58; r[20] = 0x4C; // JGXL
  const timer = 0x10000 + 60;
  r[23] = ((timer >> 16) << 2) | 2; // UP
  dv.setUint16(24, 7, true);
  dv.setUint16(26, timer & 0xFFFF, true);
  r[30] = crc8(r.subarray(0, 30));
  r[31] = 0xA5;
  const res = Log.parseLbjLog(img);
  assert.equal(res.rows.length, 1);
  const row = res.rows[0];
  assert.equal(row.seq, 7);
  assert.equal(row.train, 'K 123456');
  assert.equal(row.direction, 'UP');
  assert.equal(row.speed, 120);
  assert.equal(row.km, '123.4');
  assert.equal(row.modelCode, 101);
  assert.equal(row.loco, '00001234');
  assert.equal(row.route, 'JGXL');
  const d = new Date(row.wallMs);
  assert.equal(d.getHours(), 1);
  assert.equal(d.getMinutes(), 0);
});

test('parses a committed TNC log record and keeps the raw 45-byte frame', () => {
  const img = new Uint8Array(Log.TNC_SIZE).fill(0xFF);
  const r = img.subarray(0, 64);
  const dv = new DataView(r.buffer, r.byteOffset, r.byteLength);
  dv.setUint16(0, 9, true);
  dv.setUint16(2, 55, true);
  dv.setUint32(4, 0x10000 + 90, true);
  for (let i = 0; i < 45; i++) r[8 + i] = i;
  dv.setInt16(53, -80, true);
  r[62] = crc8(r.subarray(0, 62));
  r[63] = 0xA5;
  const res = Log.parseTncLog(img);
  assert.equal(res.rows.length, 1);
  const row = res.rows[0];
  assert.equal(row.seq, 9);
  assert.equal(row.uptime, 55);
  assert.equal(row.rssi, -80);
  assert.equal(row.frame.length, 45);
  assert.equal(row.frame[0], 0);
  assert.equal(row.frame[44], 44);
  const d = new Date(row.wallMs);
  assert.equal(d.getHours(), 1);
  assert.equal(d.getMinutes(), 30);
});
