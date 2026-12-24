'use strict';

/* K10 stock (vendor) framing over BLE: the same AB CD envelope as the K5 VCP
 * but plain, with CRC-16/0x8408 over the payload.  These tests pin the frame
 * layout against what App/driver/k10_ble.c frame_now() writes and
 * Ble_ReadCommand() accepts, and the body layout against the phone app's
 * parseRailBody(). */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const K = require('./stock.js');
const V = require('./vcp.js');

/* The device's frame_now(): AB CD, n u16, payload, crc u16 LE, DC BA. */
function stockFrame(cmd, body) {
  return K.makePacket(cmd, body);
}

function k10Reply(cmd, body) {
  return stockFrame(cmd, body || new Uint8Array(0));
}

/* K5 reply as SendReply_VCP() writes it: fixed tail where the stock CRC sits. */
function k5Reply(msgType, payload) {
  const size = 4 + payload.length;
  const buf = new Uint8Array(4 + size + 4);
  buf[0] = 0xAB; buf[1] = 0xCD;
  buf[2] = size & 0xFF; buf[3] = (size >> 8) & 0xFF;
  const inner = new Uint8Array(size);
  inner[0] = msgType & 0xFF; inner[1] = (msgType >> 8) & 0xFF;
  inner[2] = size & 0xFF; inner[3] = (size >> 8) & 0xFF;
  inner.set(payload, 4);
  for (let i = 0; i < size; i++) buf[4 + i] = inner[i] ^ V.OBFUS[i % 16];
  buf[4 + size] = V.OBFUS[size % 16];
  buf[5 + size] = V.OBFUS[(size + 1) % 16];
  buf[6 + size] = 0xDC;
  buf[7 + size] = 0xBA;
  return buf;
}

test('原厂帧：0x02BC 正好 20 字节，CRC 落在 DC BA 之前', () => {
  const pkt = K.handshakePacket(0x4B313050, 0x12345678);
  assert.equal(pkt.length, 20);
  assert.deepEqual(Array.from(pkt.slice(0, 4)), [0xAB, 0xCD, 12, 0]);
  assert.deepEqual(Array.from(pkt.slice(4, 8)), [0xBC, 0x02, 8, 0]);
  /* body: session then UTC, little endian */
  assert.deepEqual(Array.from(pkt.slice(8, 16)),
    [0x50, 0x30, 0x31, 0x4B, 0x78, 0x56, 0x34, 0x12]);
  const crc = pkt[16] | (pkt[17] << 8);
  assert.equal(K.crc8408(pkt, 4, 12), crc);
  assert.deepEqual(Array.from(pkt.slice(18, 20)), [0xDC, 0xBA]);
});

test('原厂帧：0x0740 轮询是空 body 的 12 字节帧', () => {
  const pkt = K.monitorPacket();
  assert.equal(pkt.length, 12);
  assert.deepEqual(Array.from(pkt.slice(4, 8)), [0x40, 0x07, 0, 0]);
  assert.equal(K.crc8408(pkt, 4, 4), pkt[8] | (pkt[9] << 8));
});

test('原厂解析：分片到达也能解出一帧，0x02BD 版本串在前面', () => {
  const ver = new Uint8Array(24);
  const text = 'BD8CKF v0.0.3';
  for (let i = 0; i < text.length; i++) ver[i] = text.charCodeAt(i);
  ver[18] = 2;                       /* HardwareModel = UV-K10 Pro */
  ver[19] = 2;                       /* CalibrationFormat = K10 RFPARA */
  const raw = k10Reply(K.MSG_HANDSHAKE_RESP, ver);
  assert.equal(raw.length, 36);

  const seen = [];
  const p = new K.Parser((cmd, data) => seen.push({ cmd, data }));
  for (let i = 0; i < raw.length; i += 20) p.push(raw.slice(i, i + 20));

  assert.equal(seen.length, 1);
  assert.equal(seen[0].cmd, K.MSG_HANDSHAKE_RESP);
  assert.equal(seen[0].data.length, 24);
  let s = '';
  for (let i = 0; i < 16 && seen[0].data[i]; i++) s += String.fromCharCode(seen[0].data[i]);
  assert.equal(s, text);
  assert.equal(seen[0].data[18], 2);
  assert.equal(seen[0].data[19], 2);
});

test('原厂解析：0x0744 推送的 body 和 0x0741 完全一样', () => {
  const rec = [V.REC_LBJ, 5 + 15,
    0x00, 0x40, 0x34, 0x12, 3];
  for (const ch of '  503  41   181') rec.push(ch.charCodeAt(0));
  const tdcs = [V.REC_TDCS, 45];
  for (let i = 0; i < 45; i++) tdcs.push(i & 0xFF);
  const body = [rec.length + tdcs.length, 2, 1, -80 & 0xFF].concat(rec, tdcs);

  let got = null;
  const p = new K.Parser((cmd, data) => { got = { cmd, data }; });
  p.push(k10Reply(K.MSG_PUSH, body));

  assert.equal(got.cmd, K.MSG_PUSH);
  /* RailVcp.status/records read this body, so the page shares one parser. */
  const st = V.status(got.data);
  assert.equal(st.len, rec.length + tdcs.length);
  assert.equal(st.drops, 2);
  assert.equal(st.mode, 1);
  assert.equal(st.rssi, -80);
  const recs = V.records(got.data, st.len);
  assert.equal(recs.length, 2);
  assert.equal(recs[0].type, 'lbj');
  assert.equal(recs[0].addr, 0x12344000 >>> 0);
  assert.equal(recs[0].func, 3);
  assert.equal(recs[0].bcd, '  503  41   181');
  assert.equal(recs[1].type, 'tdcs');
  assert.equal(recs[1].frame.length, 45);
  assert.equal(recs[1].frame[44], 44);
});

test('原厂解析：CRC 不对就丢弃，报一次坏帧，不吐出半页', () => {
  const bad = [];
  let msgs = 0;
  const p = new K.Parser(() => { msgs++; }, { onBad: (i) => bad.push(i) });
  const frame = k10Reply(K.MSG_MONITOR_RESP, [4, 0, 0, 0xC0, 1, 5, 0, 0, 0, 0, 3, 65]);
  frame[10] ^= 0xFF;                 /* corrupt the body */
  p.push(frame);
  assert.equal(msgs, 0);
  assert.equal(bad.length, 1);
  assert.ok(p.dropped >= 1);
});

test('原厂解析：K5 回复不会被当成原厂帧（尾字节不是 CRC）', () => {
  let msgs = 0;
  const p = new K.Parser(() => { msgs++; });
  const ver = new Uint8Array(24);
  for (let i = 0; i < 24; i++) ver[i] = i;
  p.push(k5Reply(V.MSG_DEV_INFO_RESP, ver));
  assert.equal(msgs, 0);
});

test('原厂帧不会被 K5 解析器当成 0x0515', () => {
  let msgs = 0;
  const p = new V.Parser(() => { msgs++; });
  const ver = new Uint8Array(24);
  ver[18] = 2; ver[19] = 2;
  p.push(k10Reply(K.MSG_HANDSHAKE_RESP, ver));
  /* The K5 parser validates by footer only, so it may well consume it - but it
   * must not report a handshake the radio never sent. */
  if (msgs) {
    /* If it emits anything, it is not the handshake id. */
    const ids = [];
    const q = new V.Parser((t) => ids.push(t));
    q.push(k10Reply(K.MSG_HANDSHAKE_RESP, ver));
    assert.equal(ids.includes(V.MSG_DEV_INFO_RESP), false);
  }
});
