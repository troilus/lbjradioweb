'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const L = require('./rail_log.js');

const SHORT = ' 46105' + ' 20' + ' ' + '12345';   // 15 cells: 46105, 20, 1234.5
const DETAIL = '4337' + '00012345' + ' '.repeat(38);  // C7 / 00012345

test('short page prints train, speed and km', () => {
  assert.equal(L.describeLbj(1234000, SHORT), '1234000 15c 46105 20 1234.5');
});

test('detail page prints prefix and registration, never a train number', () => {
  assert.equal(L.describeLbj(1234002, DETAIL), '1234002 50c C7 车号00012345');
});

test('merged page prints both halves', () => {
  const merged = SHORT + DETAIL;
  assert.equal(L.describeLbj(1234000, merged),
    '1234000 65c 46105 20 1234.5 | C7 车号00012345');
});

test('non-report family addresses stay raw', () => {
  assert.equal(L.describeLbj(1234008, SHORT), '1234008 15c');
});

test('empty poll is counted, not printed', () => {
  const log = L.create();
  assert.equal(log.body({ push: false, len: 0, drops: 0, mode: 0, rssi: -100, recs: 0 }), false);
  assert.equal(log.entries().length, 0);
  assert.equal(log.counters.polls, 1);
  assert.equal(log.counters.empty, 1);
  assert.equal(log.counters.bodies, 0);
});

test('poll with records prints one line with the decoded pages', () => {
  const log = L.create();
  log.body({
    push: false, cmd: '0741', len: 22, drops: 0, mode: 0, rssi: -80, recs: 1,
    descs: [L.describeLbj(1234000, SHORT)],
  });
  const rows = log.entries();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tag, 'POLL');
  assert.match(rows[0].text, /0741 len=22 drops=0 mode=0 rssi=-80 recs=1/);
  assert.match(rows[0].text, /1234000 15c 46105 20 1234\.5/);
  assert.equal(log.counters.bodies, 1);
});

test('a body with only drops is still printed', () => {
  const log = L.create();
  assert.equal(log.body({ push: false, drops: 3, recs: 0 }), true);
  assert.equal(log.entries()[0].tag, 'POLL');
  assert.equal(log.counters.drops, 3);
});

test('push and poll are tagged separately', () => {
  const log = L.create();
  log.body({ push: true, recs: 1, descs: [] });
  log.body({ push: false, recs: 1, descs: [] });
  assert.deepEqual(log.entries().map((l) => l.tag), ['PUSH', 'POLL']);
  assert.equal(log.counters.pushes, 1);
  assert.equal(log.counters.polls, 1);
});

test('ingest line quotes the card number', () => {
  const log = L.create();
  log.ingest('短 46105 20km/h 1234.5', '新卡 #3');
  const row = log.entries()[0];
  assert.equal(row.tag, 'ING');
  assert.equal(row.text, '短 46105 20km/h 1234.5 -> 新卡 #3');
  assert.equal(log.counters.records, 1);
});

test('only the first 20 bad frames are printed but all are counted', () => {
  const log = L.create();
  for (let i = 0; i < 30; i++) log.bad('len=999');
  assert.equal(log.counters.bad, 30);
  assert.equal(log.entries().filter((l) => l.tag === 'BAD').length, 20);
});

test('dump carries the summary, address table and lines', () => {
  const log = L.create();
  log.countAddr(1234000);
  log.countAddr(1234000);
  log.ingest('短 46105', '并入 #2');
  const text = log.dump();
  assert.match(text, /收包 0/);
  assert.match(text, /地址统计：1234000×2/);
  assert.match(text, /ING 短 46105 -> 并入 #2/);
});

test('clear resets counters and lines', () => {
  const log = L.create();
  log.body({ push: true, recs: 1, descs: [] });
  log.pollSent();
  log.clear();
  assert.equal(log.entries().length, 0);
  assert.equal(log.counters.pushes, 0);
  assert.equal(log.counters.pollsSent, 0);
});
