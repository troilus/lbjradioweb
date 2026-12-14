'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

/* lbj.js calls RailProtocol.blockedTrain() only for a page that carries a
 * train number; stub it so the store can be tested without protocol.js. */
globalThis.RailProtocol = { blockedTrain: () => false };
const L = require('./lbj.js');

const FILLER = '----- --- -----';        // 15 cells: BCD filler, no digits
const SHORT = ' 46105' + ' 20' + ' ' + '12345';

function page(addr, bcd, func) {
  return { addr, func: func == null ? 3 : func, bcd, len: bcd.length,
    time: Date.now(), rssi: -110 };
}

test('a filler short page has no train number', () => {
  const e = L.parseMsg(page(1234000, FILLER), { sess: '', sessValid: false, pref: 'C' });
  assert.equal(e.trainKey, '');
  assert.equal(e.trainNo, '--');
  assert.equal(e.speed, '-');
  assert.equal(e.km, '-');
});

test('a real short page keeps its train number', () => {
  const e = L.parseMsg(page(1234000, SHORT), { sess: '', sessValid: false, pref: '' });
  assert.equal(e.trainKey, '46105');
  assert.equal(e.trainNo, '46105');
  assert.equal(e.speed, '20');
  assert.equal(e.km, '1234.5');
});

test('a filler page stays raw-only, not a card', () => {
  const s = new L.LbjStore();
  const ent = s.upsert(page(1234000, FILLER));
  assert.equal(ent, null);
  assert.equal(s.lastVerdict, 'empty');
  assert.equal(s.entries.length, 0);
  assert.equal(s.raw.length, 1);
});

test('a filler page does not poison the session borrow', () => {
  const s = new L.LbjStore();
  s.upsert(page(1234000, SHORT));
  assert.equal(s.state.sess, SHORT.slice(0, 15));
  s.upsert(page(1234000, FILLER));
  assert.equal(s.state.sess, SHORT.slice(0, 15));
});

test('prune drops old filler rows but keeps real ones', () => {
  const s = new L.LbjStore();
  s.entries = [
    { id: 1, trainNo: 'C-----', det: false, speed: '-', km: '-' },
    { id: 2, trainNo: 'C721', det: false, speed: '155', km: '1949.6' },
    { id: 3, trainNo: 'C721', det: true, speed: '-', km: '-' },
  ];
  s.nextId = 4;
  assert.equal(s.prune(), 1);
  assert.deepEqual(s.entries.map((e) => e.id), [2, 3]);
});
