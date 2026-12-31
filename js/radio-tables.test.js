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
  view.setUint32(28, 7278, true);
  bytes.set(Buffer.from('LBJR', 'ascii'), 0x2000);
  bytes[0x2004] = 1;
  view.setUint16(0x2000 + 8, 14673, true);
  view.setUint16(0x2000 + 10, 14456, true);
  view.setUint32(0x2000 + 24, 139251, true);
  view.setUint32(0x2000 + 28, 20270105, true);
  bytes.set(Buffer.from('LBJA', 'ascii'), 0x24000);
  bytes[0x24004] = 1;
  bytes[0x24005] = 10;
  view.setUint16(0x24000 + 8, 4010, true);
  view.setUint32(0x24000 + 12, 32, true);
  view.setUint32(0x24000 + 16, 7256, true);
  bytes.set(Buffer.from('LBJX', 'ascii'), 0x26000);
  bytes[0x26004] = 1;
  view.setUint16(0x26000 + 8, 217, true);
  view.setUint16(0x26000 + 12, 77, true);
  view.setUint32(0x26000 + 16, 2121, true);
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

test('K1/K5 V3 route table is split over 0x013000, 0x1DE000, 0x016000 and 0x015000', () => {
  const route = T.TABLES.find(t => t.key === 'railRoutes');
  assert.ok(route);
  assert.equal(route.segments[0].base, 0x013000);
  assert.equal(route.segments[0].size, 0x2000);
  assert.equal(route.segments[1].base, 0x1DE000);
  assert.equal(route.segments[1].size, 0x22000);
  assert.equal(route.segments[2].base, 0x016000);
  assert.equal(route.segments[2].size, 0x2000);
  assert.equal(route.segments[2].magic, 'LBJA');
  assert.equal(route.segments[3].base, 0x015000);
  assert.equal(route.segments[3].size, 0x1000);
  assert.equal(route.segments[3].magic, 'LBJX');
  const parsed = T.normalizeTable(routeImage());
  assert.equal(parsed.table, route);
  assert.equal(parsed.count, 14673);
  assert.equal(parsed.total, 7278 + 139251 + 7256 + 2121);
  assert.equal(parsed.dataVersion, '20270105');
});

test('route table rejects bad segment headers and sizes', () => {
  const badMagic = routeImage();
  badMagic.set(Buffer.from('XXXX', 'ascii'), 0x2000);
  assert.throws(() => T.normalizeTable(badMagic), e => e.code === 'TABLE_MAGIC');

  const badVersion = routeImage();
  badVersion[0x2004] = 2;
  assert.throws(() => T.normalizeTable(badVersion), e => e.code === 'TABLE_VERSION');

  const badLength = routeImage();
  new DataView(badLength.buffer).setUint32(0x2000 + 24, 0x22001, true);
  assert.throws(() => T.normalizeTable(badLength), e => e.code === 'TABLE_LENGTH');

  const badSize = routeImage().subarray(0, 0x26000);
  assert.throws(() => T.normalizeTable(badSize), e => e.code === 'TABLE_SIZE');
});

function allocImage() {
  const bytes = new Uint8Array(0x14000);
  bytes.fill(0xff);
  const view = new DataView(bytes.buffer);
  bytes.set(Buffer.from('LBJL', 'ascii'), 0);
  bytes[4] = 1;
  bytes[5] = 60;
  view.setUint16(8, 27395, true);
  view.setUint16(10, 899, true);
  view.setUint32(12, 32, true);
  view.setUint32(16, 74312, true);
  view.setUint32(20, 74312, true);
  view.setUint32(24, 74344, true);
  view.setUint32(28, 20261231, true);
  return bytes;
}

test('K1 locomotive allocation table is at 0x164000', () => {
  const alloc = T.TABLES.find(t => t.key === 'locoAlloc');
  assert.ok(alloc);
  assert.equal(alloc.segments[0].base, 0x164000);
  assert.equal(alloc.segments[0].size, 0x14000);
  assert.equal(alloc.segments[0].magic, 'LBJL');
  const parsed = T.normalizeTable(allocImage());
  assert.equal(parsed.table, alloc);
  assert.equal(parsed.count, 27395);
  assert.equal(parsed.total, 74344);
  assert.equal(parsed.dataVersion, '20261231');
});
