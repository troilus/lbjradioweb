'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

/* lbj.js calls RailProtocol.blockedTrain() only for a page that carries a
 * train number; stub it so the store can be tested without protocol.js. */
globalThis.RailProtocol = { blockedTrain: () => false };
globalThis.RailLbjModels = require('./lbj_models.js');
const L = require('./lbj.js');

const FILLER = '----- --- -----';        // 15 cells: BCD filler, no digits
const SHORT = ' 46105' + ' 20' + ' ' + '12345';

/* A 50-cell detail block: prefix "D", model 101 / reg 10101001, no route,
 * lon 114°30.0'E (114.5), lat 30°50.0'N. */
const DETAIL = '44  ' + '10101001' + '00' + '0'.repeat(16) +
  '114300000' + '30500000' + '000';

function page(addr, bcd, func, time) {
  return { addr, func: func == null ? 3 : func, bcd, len: bcd.length,
    time: time == null ? Date.now() : time, rssi: -110 };
}

test('a filler short page has no train number and is raw-only', () => {
  const e = L.parseMsg(page(1234000, FILLER), { sess: '', sessValid: false });
  assert.equal(e.trainKey, '');
  assert.equal(e.trainNo, '--');
  assert.equal(e.speed, '-');
  assert.equal(e.km, '-');
  assert.equal(e.hasShort, true);
  assert.equal(e.rawOnly, true);
});

test('a real short page keeps its train number', () => {
  const e = L.parseMsg(page(1234000, SHORT), { sess: '', sessValid: false });
  assert.equal(e.trainKey, '46105');
  assert.equal(e.trainNo, '46105');
  assert.equal(e.speed, '20');
  assert.equal(e.km, '1234.5');
  assert.equal(e.rawOnly, false);
});

test('a filler page stays raw-only, hidden from the card list', () => {
  const s = new L.LbjStore();
  const ent = s.upsert(page(1234000, FILLER));
  assert.ok(ent);
  assert.equal(ent.rawOnly, true);
  assert.equal(s.entries.length, 1);
  assert.equal(s.raw.length, 1);
});

test('a filler page does not poison the session borrow', () => {
  const s = new L.LbjStore();
  s.upsert(page(1234000, SHORT));
  assert.equal(s.state.sess, SHORT.slice(0, 15));
  s.upsert(page(1234000, FILLER));
  assert.equal(s.state.sess, SHORT.slice(0, 15));
});

test('leading zeroes are trimmed for display, kept in the merge key', () => {
  const e = L.parseMsg(page(1234000, '000846' + '155' + ' ' + '19496'),
    { sess: '', sessValid: false });
  assert.equal(e.trainKey, '000846');
  assert.equal(e.trainNo, '846');
  assert.equal(e.speed, '155');
  assert.equal(e.km, '1949.6');
});

test('detail block decodes prefix, registration and coordinates', () => {
  const e = L.parseMsg(page(1234001, DETAIL), { sess: '', sessValid: false });
  assert.equal(e.hasDetail, true);
  assert.equal(e.hasShort, false);
  assert.equal(e.pref, 'D');
  assert.equal(e.reg, '10101001');
  assert.equal(e.model, 'DF');
  assert.ok(Math.abs(e.lonDeg - 114.5) < 1e-9);
  assert.ok(Math.abs(e.latDeg - (30 + 50 / 60)) < 1e-9);
  assert.equal(e.trainKey, '');
  assert.equal(e.rawOnly, true);
});

test('detail page borrows the session train for display only', () => {
  const s = new L.LbjStore();
  const short = s.upsert(page(1234000, '000846' + '155' + ' ' + '19496', 3, 1000));
  assert.equal(short.displayTrain, '846');
  const detail = s.upsert(page(1234001, DETAIL, 3, 2000));
  /* Same report, 1 s later: folded into the short page's card. */
  assert.equal(detail, short);
  assert.equal(s.entries.length, 1);
  assert.equal(detail.displayTrain, 'D846');
  assert.equal(detail.speed, '155');
  assert.equal(detail.km, '1949.6');
  assert.equal(detail.reg, '10101001');
  assert.equal(detail.model, 'DF');
  assert.equal(detail.hits, 2);
});

test('a detail page merged later never wipes the short half', () => {
  const s = new L.LbjStore();
  const card = s.upsert(page(1234000, '000846' + '155' + ' ' + '19496', 3, 1000));
  /* Same train number, different registration, far apart: the Android
   * entryIndex merges by trainKey (rule 5) but the detail half owns only its
   * own fields. */
  const other = L.parseMsg(page(1234001, DETAIL, 3, 200000),
    { sess: '', sessValid: false });
  assert.equal(other.hasShort, false);
  assert.equal(other.speed, '-');
  const ent = s.upsert(page(1234001, DETAIL, 3, 200000));
  assert.equal(ent, card);
  assert.equal(ent.speed, '155');
  assert.equal(ent.km, '1949.6');
  assert.equal(ent.trainKey, '000846');
  assert.equal(ent.displayTrain, 'D846');
});

const DETAIL2 = '44  ' + '10201002' + '00' + '0'.repeat(16) +
  '114300000' + '30500000' + '000';

test('a stale borrowed detail does not merge into another loco', () => {
  const s = new L.LbjStore();
  s.upsert(page(1234000, '000846' + '155' + ' ' + '19496', 3, 1000));
  s.upsert(page(1234001, DETAIL, 3, 2000));
  assert.equal(s.entries.length, 1);
  assert.equal(s.entries[0].reg, '10101001');
  /* 5 minutes later, a different registration: the borrow is display-only,
   * the registration guard rejects the merge and a new raw-only card is
   * born with the borrowed number shown as D846*. */
  const late = s.upsert(page(1234001, DETAIL2, 3, 2000 + 5 * 60 * 1000));
  assert.equal(s.entries.length, 2);
  assert.equal(late.rawOnly, true);
  assert.equal(late.trainKey, '');
  assert.equal(late.sessTrainKey, '000846');
  assert.equal(late.displayTrain, 'D846*');
  assert.equal(late.shownSpeed, '155');
  assert.equal(late.shownKm, '1949.6');
  assert.equal(late.reg, '10201002');
  assert.equal(s.entries[0].reg, '10101001');
});

test('a detail page with the same registration merges at any time', () => {
  const s = new L.LbjStore();
  s.upsert(page(1234000, '000846' + '155' + ' ' + '19496', 3, 1000));
  s.upsert(page(1234001, DETAIL, 3, 2000));
  const later = s.upsert(page(1234001, DETAIL, 3, 2000 + 60 * 60 * 1000));
  assert.equal(s.entries.length, 1);
  assert.equal(later, s.entries[0]);
});

test('non-report family addresses stay raw-only', () => {
  const s = new L.LbjStore();
  const ent = s.upsert(page(1234005, SHORT));
  assert.ok(ent);
  assert.equal(ent.rawOnly, true);
  assert.equal(ent.trainKey, '');
  assert.equal(ent.displayTrain, '--');
  assert.equal(s.raw.length, 1);
});

test('the time broadcast page is skipped', () => {
  const s = new L.LbjStore();
  const ent = s.upsert(page(1234008, SHORT));
  assert.equal(ent, null);
  assert.equal(s.lastVerdict, 'time');
  assert.equal(s.entries.length, 0);
  assert.equal(s.raw.length, 0);
});

test('a short page arriving after a detail-only card pairs with it', () => {
  const s = new L.LbjStore();
  const detail = s.upsert(page(1234001, DETAIL, 3, 1000));
  assert.equal(detail.rawOnly, true);
  const short = s.upsert(page(1234000, '000846' + '155' + ' ' + '19496', 3, 2000));
  assert.equal(short, detail);
  assert.equal(s.entries.length, 1);
  assert.equal(short.displayTrain, 'D846');
  assert.equal(short.rawOnly, false);
});

test('migrate restores trainNumber on old cards saved before 1.0.6', () => {
  const s = new L.LbjStore();
  /* Pre-1.0.6 shape: trainKey/trainNo only, no hasShort/quality/trainNumber. */
  s.entries = [
    { id: 1, time: 1000, trainKey: '758', trainNo: 'V758', det: false,
      merged: false, speed: '153', km: '1945.1', pref: 'V' },
    { id: 2, time: 2000, trainKey: '', trainNo: 'C-----', det: false,
      merged: false, speed: '-', km: '-' },
  ];
  s.migrate();
  assert.equal(s.entries[0].hasShort, true);
  assert.equal(s.entries[0].trainNumber, 758);
  assert.equal(s.entries[0].rawOnly, false);
  assert.equal(s.entries[0].trainNo, 'V758');
  assert.equal(s.entries[1].trainNumber, 0);
  assert.equal(s.entries[1].rawOnly, true);
});

test('migrate repairs cards already migrated by the buggy 1.0.6 build', () => {
  const s = new L.LbjStore();
  /* 1.0.6 ran migrate() and wrote rawOnly:true with trainNumber missing. */
  s.entries = [
    { id: 1, time: 1000, trainKey: '57065', trainNo: '57065', det: false,
      merged: false, hasShort: true, hasDetail: false, quality: 0, rawOnly: true,
      speed: '41', km: '18.1' },
  ];
  s.migrate();
  assert.equal(s.entries[0].trainNumber, 57065);
  assert.equal(s.entries[0].rawOnly, false);
});

test('migrate keeps a letter prefix that only the old trainNo carried', () => {
  const s = new L.LbjStore();
  s.entries = [
    { id: 1, time: 1000, trainKey: '507', trainNo: 'D507', det: false,
      merged: false, hasShort: true, hasDetail: false, quality: 0, rawOnly: true },
  ];
  s.migrate();
  assert.equal(s.entries[0].pref, 'D');
  assert.equal(s.entries[0].trainNo, 'D507');
  assert.equal(s.entries[0].rawOnly, false);
});

test('migrate restores an old merged card whose detail page arrived last', () => {
  const s = new L.LbjStore();
  s.entries = [{
    id: 1, time: 1000, addr: 1234002, func: 3, det: true, merged: false,
    trainKey: '758', trainNo: 'V758', pref: 'V', speed: '154', km: '1945.4',
    model: 'FXD3-J', modelCode: 248, reg: '24800265', route: '成都枢纽',
    lonDeg: 104.2, latDeg: 30.7,
  }];
  s.migrate();
  const e = s.entries[0];
  assert.equal(e.hasShort, true);
  assert.equal(e.hasDetail, true);
  assert.equal(e.trainKey, '758');
  assert.equal(e.trainNumber, 758);
  assert.equal(e.rawOnly, false);
  assert.equal(e.displayTrain, 'V758');
  assert.equal(e.speed, '154');
  assert.equal(e.km, '1945.4');
  assert.equal(e.merged, true);
});

test('migrate restores an old merged card whose short page arrived last', () => {
  const s = new L.LbjStore();
  s.entries = [{
    id: 1, time: 1000, addr: 1234000, func: 3, det: false, merged: false,
    trainKey: '758', trainNo: 'V758', pref: 'V', speed: '154', km: '1945.4',
    model: 'FXD3-J', modelCode: 248, reg: '24800265', route: '成都枢纽',
    lonDeg: 104.2, latDeg: 30.7,
  }];
  s.migrate();
  const e = s.entries[0];
  assert.equal(e.hasShort, true);
  assert.equal(e.hasDetail, true);
  assert.equal(e.rawOnly, false);
  assert.equal(e.displayTrain, 'V758');
  assert.equal(e.merged, true);
});

test('migrate repairs an old merged card already corrupted by 1.0.6', () => {
  const s = new L.LbjStore();
  s.entries = [{
    id: 1, time: 1000, addr: 1234002, func: 3, det: true, merged: false,
    hasShort: false, hasDetail: true, trainKey: '', trainNumber: 0,
    sessTrainKey: '758', sessSpeed: '154', sessKm: '1945.4',
    speed: '-', km: '-', pref: 'V', model: 'FXD3-J', modelCode: 248,
    reg: '24800265', route: '成都枢纽', lonDeg: 104.2, latDeg: 30.7,
    quality: 0, rawOnly: true,
  }];
  s.migrate();
  const e = s.entries[0];
  assert.equal(e.hasShort, true);
  assert.equal(e.hasDetail, true);
  assert.equal(e.trainKey, '758');
  assert.equal(e.trainNumber, 758);
  assert.equal(e.speed, '154');
  assert.equal(e.km, '1945.4');
  assert.equal(e.displayTrain, 'V758');
  assert.equal(e.rawOnly, false);
  assert.equal(e.merged, true);
});

test('a new-format detail-only card keeps the borrowed D846* star', () => {
  const s = new L.LbjStore();
  const detail = L.parseMsg(page(1234001, DETAIL, 3, 1000),
    { sess: '000846' + '155' + ' ' + '19496', sessValid: true });
  s.entries = [Object.assign({}, detail, { id: 1, hits: 1, raw: [detail] })];
  s.migrate();
  const e = s.entries[0];
  assert.equal(e.hasShort, false);
  assert.equal(e.hasDetail, true);
  assert.equal(e.rawOnly, true);
  assert.equal(e.displayTrain, 'D846*');
});

test('live short+detail merges keep the merged page kind (both halves)', () => {
  const s = new L.LbjStore();
  s.upsert(page(1234000, '000846' + '155' + ' ' + '19496', 3, 1000));
  const ent = s.upsert(page(1234001, DETAIL, 3, 1500));
  assert.equal(s.entries.length, 1);
  assert.equal(ent.hasShort, true);
  assert.equal(ent.hasDetail, true);
  assert.equal(ent.merged, true);
  assert.equal(ent.det, true);
  assert.equal(ent.displayTrain, 'D846');

  const s2 = new L.LbjStore();
  s2.upsert(page(1234001, DETAIL, 3, 1000));
  const ent2 = s2.upsert(page(1234000, '000846' + '155' + ' ' + '19496', 3, 1500));
  assert.equal(s2.entries.length, 1);
  assert.equal(ent2.hasShort, true);
  assert.equal(ent2.hasDetail, true);
  assert.equal(ent2.merged, true);
  assert.equal(ent2.det, true);
});

test('prune drops empty old rows but keeps real ones', () => {
  const s = new L.LbjStore();
  s.entries = [
    { id: 1, trainNo: 'C-----', hasShort: true, det: false, speed: '-', km: '-' },
    { id: 2, trainNo: 'C721', hasShort: true, det: false, trainKey: '721',
      speed: '155', km: '1949.6' },
    { id: 3, trainNo: 'C721', hasShort: true, det: true, trainKey: '721',
      speed: '-', km: '-' },
  ];
  s.nextId = 4;
  assert.equal(s.prune(), 1);
  assert.deepEqual(s.entries.map((e) => e.id), [2, 3]);
});

test('old stored detail-only rows move their borrowed number out of trainKey', () => {
  const s = new L.LbjStore();
  s.entries = [
    { id: 1, trainNo: 'D846', det: true, merged: false, trainKey: '000846',
      speed: '155', km: '1949.6', time: 1000 },
    { id: 2, trainNo: 'D846', det: true, merged: false, trainKey: '000846',
      speed: '-', km: '-', time: 2000 },
  ];
  s.nextId = 3;
  s.migrate();
  assert.equal(s.entries[0].trainKey, '');
  assert.equal(s.entries[0].sessTrainKey, '000846');
  assert.equal(s.entries[0].sessSpeed, '155');
});
