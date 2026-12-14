'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const T = require('./tdcs.js');

function msg(trainNo, over) {
  return Object.assign({
    trainNo, cls: [0x44, 0x46, 0x34, 0x20], speed: 120,
    kmValid: true, kmAbs: 123045, kmNeg: false, kmInc: true,
    station: 1, stationExt: 0, section: 2, route: 3,
    weight: 1000, length10: 200, cars: 20, driver: 7, driverExt: 0,
    rssi: -70, time: Date.now(),
  }, over || {});
}

test('the same train merges no matter how far apart the reports are', () => {
  const s = new T.TdcsStore();
  const t0 = 1_700_000_000_000;
  const a = s.upsert(msg(46105, { time: t0, speed: 120 }));
  const b = s.upsert(msg(46105, { time: t0 + 20 * 60 * 1000, speed: 118,
    kmAbs: 124112 }));
  assert.equal(s.entries.length, 1);
  assert.equal(a.id, b.id);
  assert.equal(b.speed, 118);
  assert.equal(b.kmAbs, 124112);
  assert.equal(b.time, t0 + 20 * 60 * 1000);
  assert.equal(b.hits, 2);
});

test('different train numbers stay separate', () => {
  const s = new T.TdcsStore();
  s.upsert(msg(46105));
  s.upsert(msg(46106));
  assert.equal(s.entries.length, 2);
});

test('an undecoded train number (0) gets its own row', () => {
  const s = new T.TdcsStore();
  s.upsert(msg(0));
  s.upsert(msg(0));
  assert.equal(s.entries.length, 2);
});

test('a frame with broken class letters keeps the good ones', () => {
  const s = new T.TdcsStore();
  s.upsert(msg(46105, { cls: [0x44, 0x46, 0x34, 0x20] }));  // DF4
  s.upsert(msg(46105, { cls: [0x00, 0x01, 0x02, 0x03] }));
  assert.equal(String.fromCharCode.apply(null, s.entries[0].cls.slice(0, 3)),
    'DF4');
});

test('every distinct frame reaches the raw list; repeats are skipped', () => {
  const s = new T.TdcsStore();
  s.upsert(msg(46105, { raw: [1, 2, 3], speed: 120 }));
  s.upsert(msg(46105, { raw: [1, 2, 3], speed: 120 }));   // identical repeat
  s.upsert(msg(46105, { raw: [1, 2, 4], speed: 118 }));   // new content
  assert.equal(s.raw.length, 2);
  assert.equal(s.raw[0].trainNo, 46105);
  assert.notEqual(s.raw[0], s.entries[0]);   // snapshot, not the live entry
});

test('coalesce folds the duplicates older page loads left behind', () => {
  const s = new T.TdcsStore();
  const t0 = 1_700_000_000_000;
  s.entries = [
    msg(46105, { id: 9, time: t0 + 5000, hits: 3, speed: 118 }),
    msg(46105, { id: 4, time: t0, hits: 2, speed: 120 }),
    msg(46106, { id: 7, time: t0 + 1000, hits: 1 }),
  ];
  s.nextId = 10;
  const removed = s.coalesce();
  assert.equal(removed, 1);
  assert.equal(s.entries.length, 2);
  const kept = s.entries.find((e) => e.trainNo === 46105);
  assert.equal(kept.id, 9);       // newest row keeps its id (no flash)
  assert.equal(kept.speed, 118);
  assert.equal(kept.hits, 5);
});

test('coalesce is a no-op for a clean store', () => {
  const s = new T.TdcsStore();
  s.upsert(msg(46105));
  s.upsert(msg(46106));
  assert.equal(s.coalesce(), 0);
  assert.equal(s.entries.length, 2);
});
