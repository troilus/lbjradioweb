'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const R = require('./radio-settings.js');
const T = R.__test;

function k1Mem() {
  const mem = new T.Mem();
  const s = mem.add(0xA000, new Uint8Array(0x170).fill(0xFF));
  const c = mem.add(0xB140, new Uint8Array(0x10).fill(0xFF));
  const v = mem.add(0xB188, new Uint8Array(0x08).fill(0xFF));
  /* Actual values read from the connected K1 Fusion BD8CKF v5.6.20. */
  s.bytes[0x001] = 1;          // SQL
  s.bytes[0x002] = 11;         // TxTOut -> 01m:00s
  s.bytes[0x004] = 0;          // SetNav LEFT/RIGHT (UV-K1)
  s.bytes[0x007] = 4;          // Mic -> +16.0dB
  s.bytes[0x008] = 0x0A;       // BLMax 10, BLMin 0
  s.bytes[0x009] = 3;          // ChDisp NAME+FREQ
  s.bytes[0x00A] = 1;          // CROSS_BAND
  s.bytes[0x00B] = 5;          // BatSav -> 1:5
  s.bytes[0x00C] = 1;          // DUAL_WATCH -> MAIN TX DUAL RX
  s.bytes[0x00D] = 2;          // BLTime -> 00m:10s
  s.bytes[0x00E] = 0;          // STE
  s.bytes[0x0AE] = 0;          // KeyLck OFF
  s.bytes[0x0AF] = 3;          // POnMsg VOLTAGE
  s.bytes[0x0C2] = 0;          // RP STE OFF
  s.bytes[0x0C3] = 0;          // TX_VFO 0
  s.bytes[0x0F0] = 0xFF;       // MON3 unset
  s.bytes[0x0F1] = 0xFF;
  s.bytes[0x0F6] = 0xFF;       // MON4 unset
  s.bytes[0x0F7] = 0xFF;
  s.bytes[0x135] = 0;          // 1 Call -> M1
  s.bytes[0x136] = 0;
  s.bytes[0x157] = 0xFD;       // BatTxt BOTH, BLTxRx TX/RX
  s.bytes[0x158] = 33;         // DEDGAN -> -40.5
  s.bytes[0x15D] = 0xEA;       // SetLck KEYS+PTT, SetCtr 10
  s.bytes[0x15E] = 0x00;       // SetTOT/SetEOT OFF
  s.bytes[0x15F] = 0x00;       // SetPwr LOW 1 / <20mW
  c.bytes[0x06] = 0xBC;        // BatCal 2236
  c.bytes[0x07] = 0x08;
  v.bytes[0x06] = 38;          // SetVol 38
  return mem;
}

function byId(items, id) {
  const item = items.find((x) => x.id === id);
  assert.ok(item, 'missing item ' + id);
  return item;
}

function labelOf(item, value) {
  const o = item.options.find((x) => x.value === value);
  assert.ok(o, 'missing option ' + value + ' in ' + item.id);
  return o.en && o.en !== o.cn ? o.cn + ' / ' + o.en : o.cn;
}

test('K1 formatted settings show the same text as the radio menu', () => {
  T.selectEdition('fusion');
  const mem = k1Mem();
  const items = T.k1Items();
  const val = (id) => byId(items, id).get(mem);

  assert.equal(labelOf(byId(items, 'tot'), val('tot')), '01m:00s');
  assert.equal(labelOf(byId(items, 'mic'), val('mic')), '+16.0dB');
  assert.equal(labelOf(byId(items, 'bltime'), val('bltime')), '00m:10s');
  assert.equal(labelOf(byId(items, 'keylock'), val('keylock')), 'OFF');
  assert.equal(labelOf(byId(items, 'batsav'), val('batsav')), '1:5');
  assert.equal(labelOf(byId(items, 'rpste'), val('rpste')), 'OFF');
  assert.equal(labelOf(byId(items, 'dedgan'), val('dedgan')), '-40.5');
  assert.equal(labelOf(byId(items, 'setvol'), val('setvol')), '38');
  assert.equal(labelOf(byId(items, 'setnav'), val('setnav')),
    '左右（UV-K1） / LEFT RIGHT UV-K1');
  assert.equal(labelOf(byId(items, 'setpwr'), val('setpwr')),
    'LOW 1 / <20mW');
  assert.equal(labelOf(byId(items, 'onecall'), val('onecall')), 'M1');
});

test('K1 RX Mode and MON3/MON4 use firmware encoding and sentinel rules', () => {
  T.selectEdition('fusion');
  const mem = k1Mem();
  const items = T.k1Items();
  const rx = byId(items, 'rxmode');
  const mon3 = byId(items, 'mon3');
  const mon4 = byId(items, 'mon4');

  assert.equal(rx.kind, 'enum');
  assert.equal(labelOf(rx, rx.get(mem)), '双守 / MAIN TX DUAL RX');
  assert.equal(mon3.kind, 'enum');
  assert.equal(mon3.get(mem), 0);
  assert.equal(labelOf(mon3, 0), '--');
  assert.equal(mon4.get(mem), 0);

  mon3.set(mem, 5);
  assert.equal(mem.u16(0xA0F0), 0x8004);
  assert.equal(mon3.get(mem), 5);
  assert.equal(labelOf(mon3, 5), 'M5');

  rx.set(mem, 2);
  assert.equal(mem.u8(0xA00C), 3);
  assert.equal(mem.u8(0xA00A), 1);
  assert.equal(rx.get(mem), 2);

  mon3.set(mem, 0);
  assert.equal(mem.u16(0xA0F0), 0xFFFF);
  assert.equal(rx.get(mem), 1);

  rx.set(mem, 0);
  assert.equal(mem.u8(0xA00C), 0);
  assert.equal(mem.u8(0xA00A), 0);
});

test('K1 side-key actions match the build menu', () => {
  T.selectEdition('fusion');
  const fusion = T.k1Actions().map((o) => o.value);
  assert.ok(!fusion.includes(18), 'BACKLIGHT is not in the radio menu');
  assert.ok(fusion.includes(8));
  assert.ok(fusion.includes(21) && fusion.includes(24));

  T.selectEdition('lbj');
  const lbj = T.k1Actions().map((o) => o.value);
  assert.ok(!lbj.includes(18));
  assert.ok(!lbj.includes(8), 'LBJRadio has ENABLE_TX1750=false');
  assert.ok(lbj.includes(25));
});

test('K5 settings fix SetPwr, BatTxt, RX Mode and mark hidden items', () => {
  T.selectEdition('lbj');
  const mem = new T.Mem();
  const s = mem.add(0x0E70, new Uint8Array(0xD8).fill(0xFF));
  mem.add(0x1F40, new Uint8Array(0x10).fill(0xFF));
  mem.add(0x1FF0, new Uint8Array(0x08).fill(0xFF));
  s.bytes[0x07] = 4;       // Mic index 4 -> +15.1dB
  s.bytes[0x08] = 0x00;    // CROSS_BAND off
  s.bytes[0x0A] = 0x00;
  s.bytes[0x0B] = 5;       // BatSav -> 1:5
  s.bytes[0x0C] = 0;       // DUAL_WATCH off
  s.bytes[0x0D] = 2;       // BLTime -> 00m:10s
  s.bytes[0x3B] = 1;       // TX_VFO
  s.bytes[0x00] = 0xFF;    // 1 Call out of range -> M1
  s.bytes[0xD7] = 0x0C;    // BatTxt mask 0x0C -> index 3
  const items = T.k5Items();
  const ids = items.map((x) => x.id);
  assert.ok(!ids.includes('setpwr'), 'K5 SetPwr is forced by firmware');
  const battxt = byId(items, 'battxt');
  assert.equal(battxt.options.length, 3);

  const mic = byId(items, 'mic');
  assert.equal(labelOf(mic, mic.get(mem)), '+15.1dB');
  assert.equal(labelOf(byId(items, 'batsav'), 5), '1:5');
  assert.equal(labelOf(byId(items, 'bltime'), 2), '00m:10s');
  assert.equal(labelOf(byId(items, 'onecall'), byId(items, 'onecall').get(mem)), 'M1');

  const rx = byId(items, 'rxmode');
  rx.set(mem, 1);
  assert.equal(mem.u8(0x0E7C), 2);
  assert.equal(mem.u8(0x0E7A), 2);
  assert.equal(rx.get(mem), 1);
  mem.setU8(0x0E7C, 0);
  assert.equal(rx.get(mem), 1, 'CROSS_BAND alone still means dual');

  const hidden = new Set(['tot', 'totalt', 'eotalt', 'keylock', 'setptt',
    'onecall', 'bltxrx', 'blmin', 'blmax', 'beep', 'setctr']);
  for (const id of hidden) assert.equal(byId(items, id).hidden, true, id);
  assert.ok(!byId(items, 'sql').hidden);
});

test('model and edition detection', () => {
  assert.equal(T.detectModel('BD8CKF v5.6.20'), 'k1');
  assert.equal(T.detectEdition('BD8CKF v5.6.20'), 'fusion');
  assert.equal(T.detectModel('LBJRADIO v5.6.20'), 'k1');
  assert.equal(T.detectEdition('LBJRADIO v5.6.20'), 'lbj');
  assert.equal(T.detectModel('K5LBJ v1.1.3'), 'k5');
  assert.equal(T.detectModel('F4HWN v1.0'), 'k10');
});
