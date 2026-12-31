'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./tnc-log.js');

function crc16(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++)
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
  }
  return crc;
}

function buildFrame(overrides = {}) {
  const f = new Uint8Array(45);
  f[0] = 0x0C; f[1] = 43; f[3] = 0x3F; f[4] = 0x1F;
  f[7] = 0x1F; f[8] = 0x8C; f[9] = 0x30; f[10] = 32;
  const p = 11;
  f[p] = 0x04;             // signal 4 (通过)
  f[p + 1] = 0x04;         // signal type 4
  f[p + 2] = 0x03;         // crew
  f.set(Buffer.from('K123', 'ascii'), p + 3);
  const train = overrides.train ?? 1234;
  f[p + 7] = train & 0xFF; f[p + 8] = (train >> 8) & 0xFF; f[p + 9] = (train >> 16) & 0xFF;
  f[p + 10] = 240;         // HXD1D
  f[p + 12] = 0x86; f[p + 13] = 0x01; // 390
  const km = 123456;
  f[p + 14] = km & 0xFF; f[p + 15] = (km >> 8) & 0xFF; f[p + 16] = (km >> 16) & 0xFF;
  f[p + 17] = 120 & 0xFF; f[p + 18] = 0; f[p + 19] = 0;
  f[p + 20] = 0x10; f[p + 21] = 0x0E; // weight
  f[p + 22] = 0x64; f[p + 23] = 0;    // length10
  f[p + 24] = 18; f[p + 25] = 1; f[p + 26] = 2; f[p + 27] = 3; f[p + 28] = 4;
  f[p + 29] = 0x34; f[p + 30] = 0x12; f[p + 31] = 7;
  const crc = crc16(f.subarray(0, 43));
  f[43] = (crc >> 8) & 0xFF; f[44] = crc & 0xFF;
  return f;
}

function buildRecord({ seq = 1, sec = 100, wall = T.WALL_NONE, rssi = -80, frame = buildFrame() } = {}) {
  const rec = new Uint8Array(64).fill(0xFF);
  const view = new DataView(rec.buffer);
  view.setUint16(0, seq, true);
  view.setUint16(2, sec, true);
  view.setUint32(4, wall >>> 0, true);
  rec.set(frame, 8);
  view.setInt16(53, rssi, true);
  rec[62] = T.crc8(rec.subarray(0, 62));
  rec[63] = T.COMMIT;
  return rec;
}

test('geometry matches the firmware TNC log zone', () => {
  assert.equal(T.LOG_BASE, 0x01C000);
  assert.equal(T.LOG_SIZE, 0x4000);
  assert.equal(T.REC_SIZE, 64);
  assert.equal(T.REC_COUNT, 256);
});

test('parses a TNC frame and record', () => {
  const row = T.parseRecord(buildRecord({ seq: 7, rssi: -75 }));
  assert.ok(row);
  assert.equal(row.seq, 7);
  assert.equal(row.train, 'K1231234');
  assert.equal(row.speed_kmh, 120);
  assert.equal(row.km_post, 'K123+456v');
  assert.equal(row.model, 'HXD1D');
  assert.equal(row.loco_number, 390);
  assert.equal(row.cars, 18);
  assert.equal(row.signal, '通过');
  assert.equal(row.signal_type, '通过');
  assert.equal(row.rssi_dbm, -75);
});

test('scans the whole zone, skips blank/corrupt slots and sorts by sequence', () => {
  const image = new Uint8Array(T.LOG_SIZE).fill(0xFF);
  image.set(buildRecord({ seq: 30, frame: buildFrame({ train: 300 }) }), 5 * T.REC_SIZE);
  const corrupt = buildRecord({ seq: 20 });
  corrupt[10] ^= 0x01;
  image.set(corrupt, 2 * T.REC_SIZE);
  image.set(buildRecord({ seq: 10, frame: buildFrame({ train: 100 }) }), 200 * T.REC_SIZE);
  const log = T.parseLog(image);
  assert.equal(log.slots, 256);
  assert.equal(log.valid, 2);
  assert.equal(log.badCrc, 1);
  assert.equal(log.unwritten, 253);
  assert.deepEqual(log.rows.map(r => r.seq), [10, 30]);
  assert.deepEqual(log.rows.map(r => r.train), ['K123100', 'K123300']);
});

test('exports CSV with BOM and Chinese headers', () => {
  const csv = T.rowsToCsv([T.parseRecord(buildRecord())], { chinese: true });
  assert.ok(csv.startsWith('\uFEFF序号,时间'));
  assert.ok(csv.includes('K1231234'));
});
