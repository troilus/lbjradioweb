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

test('K1/K5 V3 tables keep 0x162000 / 0x163000', () => {
  assert.equal(T.TABLES[0].base, 0x162000);
  assert.equal(T.TABLES[1].base, 0x163000);
  assert.equal(T.normalizeTable(table('LBJT')).table, T.TABLES[0]);
  assert.equal(T.normalizeTable(table('LBJM')).table, T.TABLES[1]);
});

test('K10 RailRadio tables target 0x1B0000 / 0x1B1000 with the same format', () => {
  assert.equal(T.K10_TABLES[0].base, 0x1B0000);
  assert.equal(T.K10_TABLES[1].base, 0x1B1000);
  const train = T.normalizeTable(table('LBJT'), T.K10_TABLES);
  const model = T.normalizeTable(table('LBJM'), T.K10_TABLES);
  assert.equal(train.table, T.K10_TABLES[0]);
  assert.equal(model.table, T.K10_TABLES[1]);
  assert.equal(train.count, 1);
  assert.equal(model.total, 32);
});
