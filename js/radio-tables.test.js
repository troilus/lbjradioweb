'use strict';

const test = require('node:test');
const assert = require('node:assert');

const T = require('./radio-tables.js');

function table(magic, count = 1) {
  const bytes = new Uint8Array(4096);
  bytes.fill(0xff);
  bytes.set(Buffer.from(magic, 'ascii'), 0);
  bytes[4] = 1;
  const view = new DataView(bytes.buffer);
  view.setUint16(6, count, true);
  view.setUint32(8, 32, true);
  return bytes;
}

function routeImage() {
  const bytes = new Uint8Array(0x27000);
  bytes.fill(0xff);
  const view = new DataView(bytes.buffer);
  bytes.set(Buffer.from('LBJS', 'ascii'), 0);
  bytes[4] = 1;
  view.setUint32(28, 7206, true);
  bytes.set(Buffer.from('LBJR', 'ascii'), 0x3000);
  bytes[0x3004] = 1;
  view.setUint16(0x3000 + 8, 14189, true);
  view.setUint32(0x3000 + 24, 136682, true);
  bytes.set(Buffer.from('LBJA', 'ascii'), 0x25000);
  bytes[0x25004] = 1;
  bytes[0x25005] = 10;
  view.setUint16(0x25000 + 8, 3931, true);
  view.setUint32(0x25000 + 12, 32, true);
  view.setUint32(0x25000 + 16, 6133, true);
  return bytes;
}

test('K1/K5 V3 tables keep 0x162000 / 0x163000', () => {
  assert.equal(T.TABLES[0].base, 0x162000);
  assert.equal(T.TABLES[1].base, 0x163000);
  assert.equal(T.normalizeTable(table('LBJT')).table, T.TABLES[0]);
  assert.equal(T.normalizeTable(table('LBJM')).table, T.TABLES[1]);
});

test('K10 RailRadio tables target 0x1B0000 / 0x1B1000 with the same format', () => {
  assert.equal(T.K10_TABLES[0].base, 0x1B0000);
  assert.equal(T.K10_TABLES[1].base, 0x1B1000);
  assert.equal(T.K10_TABLES.length, 2);
  const train = T.normalizeTable(table('LBJT'), T.K10_TABLES);
  const model = T.normalizeTable(table('LBJM'), T.K10_TABLES);
  assert.equal(train.table, T.K10_TABLES[0]);
  assert.equal(model.table, T.K10_TABLES[1]);
  assert.equal(train.count, 1);
  assert.equal(model.total, 32);
});

test('K1/K5 V3 route table is split over 0x013000, 0x1DE000 and 0x016000', () => {
  const route = T.TABLES.find(t => t.key === 'railRoutes');
  assert.ok(route);
  assert.equal(route.segments[0].base, 0x013000);
  assert.equal(route.segments[0].size, 0x3000);
  assert.equal(route.segments[1].base, 0x1DE000);
  assert.equal(route.segments[1].size, 0x22000);
  assert.equal(route.segments[2].base, 0x016000);
  assert.equal(route.segments[2].size, 0x2000);
  assert.equal(route.segments[2].magic, 'LBJA');
  const parsed = T.normalizeTable(routeImage());
  assert.equal(parsed.table, route);
  assert.equal(parsed.count, 14189);
  assert.equal(parsed.total, 7206 + 136682 + 6133);
});

test('route table rejects bad segment headers and sizes', () => {
  const badMagic = routeImage();
  badMagic.set(Buffer.from('XXXX', 'ascii'), 0x3000);
  assert.throws(() => T.normalizeTable(badMagic), e => e.code === 'TABLE_MAGIC');

  const badVersion = routeImage();
  badVersion[0x3004] = 2;
  assert.throws(() => T.normalizeTable(badVersion), e => e.code === 'TABLE_VERSION');

  const badLength = routeImage();
  new DataView(badLength.buffer).setUint32(0x3000 + 24, 0x22001, true);
  assert.throws(() => T.normalizeTable(badLength), e => e.code === 'TABLE_LENGTH');

  const badSize = routeImage().subarray(0, 0x26000);
  assert.throws(() => T.normalizeTable(badSize), e => e.code === 'TABLE_SIZE');
});
