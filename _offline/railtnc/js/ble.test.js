'use strict';

/* Web Bluetooth transport: the GATT table a BF_Writer K-head bridge presents,
 * and the K10 Pro module's own pair.  There is no radio, so replies are fed
 * straight into the fake notify characteristic - which is also how a real
 * MTU-23 link delivers a 140-byte 0x0741, in 20-byte pieces.
 *
 * The K-head service is deliberately built in an order where the old
 * "first writable + first notifier" picker would have chosen 0xAE01/0xAE02
 * (the module's BLE-level loopback) or 0xAE10 (its configuration register).
 * Those make the link look alive while every frame is lost, so they are the
 * point of the first test. */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const V = require('./vcp.js');
const B = require('./ble.js');

const FULL = (short) => '0000' + short + '-0000-1000-8000-00805f9b34fb';

/* Mirrors SendReply_VCP(): AB CD, size, obfuscated body, tail, DC BA. */
function reply(msgType, payload) {
  const size = 4 + payload.length;
  const buf = new Uint8Array(4 + size + 4);
  buf[0] = 0xAB;
  buf[1] = 0xCD;
  buf[2] = size & 0xFF;
  buf[3] = (size >> 8) & 0xFF;

  const inner = new Uint8Array(size);
  inner[0] = msgType & 0xFF;
  inner[1] = (msgType >> 8) & 0xFF;
  inner[2] = size & 0xFF;
  inner[3] = (size >> 8) & 0xFF;
  inner.set(payload, 4);
  for (let i = 0; i < size; i++) buf[4 + i] = inner[i] ^ V.OBFUS[i % 16];

  buf[4 + size] = V.OBFUS[size % 16];
  buf[5 + size] = V.OBFUS[(size + 1) % 16];
  buf[6 + size] = 0xDC;
  buf[7 + size] = 0xBA;
  return buf;
}

function makeChar(short, properties, onWrite) {
  const listeners = [];
  const char = {
    uuid: FULL(short),
    properties,
    addEventListener(type, fn) {
      if (type === 'characteristicvaluechanged') listeners.push(fn);
    },
    removeEventListener(type, fn) {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    startNotifications: async () => {},
    stopNotifications: async () => { char.stopCount = (char.stopCount || 0) + 1; },
    notify(bytes) {
      const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (const fn of listeners) fn({ target: { value } });
    },
  };
  if (properties.write) {
    char.writeValue = async (v) => { if (onWrite) onWrite(Uint8Array.from(v)); };
  }
  if (properties.writeWithoutResponse) {
    char.writeValueWithoutResponse = async (v) => {
      if (onWrite) onWrite(Uint8Array.from(v));
    };
  }
  return char;
}

function makeService(short, chars) {
  return { uuid: FULL(short), getCharacteristics: async () => chars };
}

function makeDevice(services, name) {
  const handlers = [];
  const device = {
    name: name || 'BF_Writer',
    gatt: {
      connect: async () => ({ getPrimaryServices: async () => services }),
      disconnect() {
        device.disconnected = true;
        for (const fn of handlers) fn();
      },
    },
    addEventListener(type, fn) {
      if (type === 'gattserverdisconnected') handlers.push(fn);
    },
  };
  return device;
}

function lbjRecord(addr, func, bcd) {
  const rec = [V.REC_LBJ, 5 + bcd.length,
               addr & 0xFF, (addr >> 8) & 0xFF, (addr >> 16) & 0xFF,
               (addr >>> 24) & 0xFF, func];
  for (const ch of bcd) rec.push(ch.charCodeAt(0));
  return rec;
}

/* K-head bridge: FF00 holds the real pair, the loopback pair and the module
 * config register, in the order a real GATT table tends to list them. */
function makeKheadRadio() {
  const writes = [];
  const radio = { writes, loopbackWrites: 0, baudWrites: [] };

  const loopWrite = makeChar('ae01', { writeWithoutResponse: true },
    () => { radio.loopbackWrites++; });
  const loopNotify = makeChar('ae02', { notify: true });
  /* 0xAE10 = module UART baud (u32 LE Hz).  Power-on value 00 00 00 00. */
  let baudRegister = new Uint8Array(4);
  const config = makeChar('ae10', { read: true, write: true }, (v) => {
    radio.baudWrites.push(v);
    if (v.length === 4) baudRegister = v;
  });
  config.readValue = async () => new DataView(baudRegister.slice().buffer);
  radio.config = config;

  const writeChar = makeChar('ff02', { writeWithoutResponse: true }, (pkt) => {
    writes.push(pkt);
    const id = (pkt[4] ^ V.OBFUS[0]) | ((pkt[5] ^ V.OBFUS[1]) << 8);
    if (id === V.MSG_DEV_INFO) {
      const ver = new Uint8Array(16);
      const text = 'BD8CKF v5.6.20';
      for (let i = 0; i < text.length && i < 16; i++) ver[i] = text.charCodeAt(i);
      radio.notify(reply(V.MSG_DEV_INFO_RESP, ver));
    } else if (id === V.MSG_MONITOR) {
      const rec = lbjRecord(0x1234000, 3, '  503  41   181');
      const body = [rec.length, 0, 0, -80 & 0xFF].concat(rec);
      radio.notify(reply(V.MSG_MONITOR_RESP, body));
    }
  });
  const notifyChar = makeChar('ff01', { indicate: true });

  radio.notify = (bytes) => notifyChar.notify(bytes);
  radio.device = makeDevice([
    makeService('ff00', [loopWrite, loopNotify, config, writeChar, notifyChar]),
  ], 'BF_Writer CD22');
  radio.writeChar = writeChar;
  radio.notifyChar = notifyChar;
  return radio;
}

test('K 头适配器：选 FF02/FF01，不选 AE01/AE10 回环或配置口', async () => {
  assert.equal(B.shortUuid(FULL('ff02')), 0xff02);
  const radio = makeKheadRadio();
  const server = await radio.device.gatt.connect();
  const channels = await B.pickChannels(server);

  assert.equal(channels.write.uuid, FULL('ff02'));
  assert.equal(channels.notify.uuid, FULL('ff01'));
  assert.equal(channels.dialect, 'khead');
});

test('K 头适配器：连接后先把 AE10 写成 38400（u32 LE），已经是就不重写', async () => {
  const radio = makeKheadRadio();
  const channels = await B.pickChannels(await radio.device.gatt.connect());
  assert.equal(channels.config, radio.config);

  const link = await B.connect({ device: radio.device, onData: () => {} });
  assert.equal(radio.baudWrites.length, 1);
  assert.deepEqual(radio.baudWrites[0], Uint8Array.from([0x00, 0x96, 0x00, 0x00]));
  assert.equal(link.baud, 38400);
  await link.close();

  /* An already matching value is left alone on a reconnect. */
  const again = makeKheadRadio();
  await again.config.writeValue(Uint8Array.from([0x00, 0x96, 0x00, 0x00]));
  again.baudWrites.length = 0;
  const link2 = await B.connect({ device: again.device, onData: () => {} });
  assert.equal(again.baudWrites.length, 0);
  assert.equal(link2.baud, 38400);
  await link2.close();
});

test('K10 模块：FF12 自己的一对仍然优先', async () => {
  const k10Write = makeChar('fff2', { write: true, writeWithoutResponse: true });
  const k10Notify = makeChar('fff3', { notify: true });
  const khead = makeKheadRadio();
  const kheadServer = await khead.device.gatt.connect();
  const kheadServices = await kheadServer.getPrimaryServices();
  const services = [kheadServices[0], makeService('ff12', [k10Write, k10Notify])];
  const channels = await B.pickChannels({
    getPrimaryServices: async () => services,
  });
  assert.equal(channels.write, k10Write);
  assert.equal(channels.notify, k10Notify);
  assert.equal(channels.dialect, 'k10');
});

test('通用透传服务：同服务内按属性配对', async () => {
  const decoy = makeService('aaa0', [makeChar('aaa1', { read: true })]);
  const notifyOnly = makeService('ccc0', [makeChar('ccc1', { notify: true })]);
  const write = makeChar('1234', { writeWithoutResponse: true });
  const notify = makeChar('5678', { notify: true });
  const pair = makeService('bbb0', [write, notify]);

  const channels = await B.pickChannels({
    getPrimaryServices: async () => [decoy, notifyOnly, pair],
  });
  assert.equal(channels.write, write);
  assert.equal(channels.notify, notify);
  assert.equal(channels.service, pair);
  assert.equal(channels.dialect, 'uart');
});

test('只有 AE10 时宁可报错，也不把数据写进模块配置寄存器', async () => {
  const configOnly = makeService('ff00', [makeChar('ae10', { read: true, write: true })]);
  await assert.rejects(
    B.pickChannels({ getPrimaryServices: async () => [configOnly] }),
    /可写/);
});

test('设备没有可配对通道时断开，不把错误设备留在连接上', async () => {
  let disconnected = false;
  const device = {
    name: 'X',
    gatt: {
      connect: async () => ({ getPrimaryServices: async () => [] }),
      disconnect() { disconnected = true; },
    },
    addEventListener() {},
  };
  await assert.rejects(B.connect({ device }), /可写/);
  assert.equal(disconnected, true);
});

test('空蓝牙对象不算支持，连接时报可读错误', async () => {
  assert.equal(B.supported({ bluetooth: {} }), true);
  assert.equal(B.supported({ bluetooth: null }), false);
  await assert.rejects(B.connect({ bluetooth: {} }), /Web Bluetooth/);
});

test('K 头适配器：轮询整包写出，20 B 分片的 0x0741 能解出记录', async () => {
  const radio = makeKheadRadio();
  const chunks = [];
  const parser = new V.Parser(() => {});
  const link = await B.connect({
    device: radio.device,
    onData: (bytes) => { chunks.push(bytes.length); parser.push(bytes); },
  });

  assert.equal(link.kind, 'ble');
  assert.equal(link.dialect, 'khead');
  assert.equal(link.name, 'BF_Writer CD22');
  assert.equal(link.writeUuid, FULL('ff02'));
  assert.equal(link.notifyUuid, FULL('ff01'));

  let msg = null;
  const spy = new V.Parser((t, d) => { msg = { t, d }; });

  /* The poll goes out whole (12 B, under one MTU-23 payload). */
  await link.write(V.monitorPacket());
  assert.equal(radio.writes.length, 1);
  assert.equal(radio.writes[0].length, 12);
  assert.equal(radio.loopbackWrites, 0);

  /* A 100-byte reply arrives as 20-byte notifications, the way a real link
   * delivers it; the VCP parser must see one frame, not five. */
  const rec = lbjRecord(0x1234000, 3, '  503  41   181');
  const tdcs = [V.REC_TDCS, 45];
  for (let i = 0; i < 45; i++) tdcs.push(i);
  const body = [rec.length + tdcs.length, 0, 1, -80 & 0xFF].concat(rec, tdcs);
  const raw = reply(V.MSG_MONITOR_RESP, body);
  assert.ok(raw.length > 40, '一条回复会分成多个通知');
  for (let i = 0; i < raw.length; i += 20) {
    radio.notifyChar.notify(raw.slice(i, i + 20));
    spy.push(raw.slice(i, i + 20));
  }
  assert.ok(chunks.filter((n) => n === 20).length >= 2);

  assert.equal(msg.t, V.MSG_MONITOR_RESP);
  const st = V.status(msg.d);
  assert.equal(st.mode, 1);
  assert.equal(st.rssi, -80);
  const recs = V.records(msg.d, st.len);
  assert.equal(recs.length, 2);
  assert.equal(recs[0].type, 'lbj');
  assert.equal(recs[0].bcd, '  503  41   181');
  assert.equal(recs[1].type, 'tdcs');
  assert.equal(recs[1].frame.length, 45);

  await link.close();
  assert.equal(radio.notifyChar.stopCount, 1);
  assert.equal(radio.device.disconnected, true);
});

/* ------------------------- K10 stock (vendor) ---------------------------- */

const K = require('./stock.js');

/* K10's own module: FF12, FFF2 write + writeWithoutResponse, FFF3 notify.
 * It speaks the vendor protocol only (plain frames, CRC-8408).  The real
 * module drops a Write Request (ack) and only forwards Write Without
 * Response (measured over PC BLE 2026-12-24), so the fake ignores ack
 * writes and records which method the page actually used. */
function makeK10StockRadio() {
  const writes = [];
  const radio = { writes, writeTypes: [] };

  const writeChar = makeChar('fff2', { write: true, writeWithoutResponse: true }, (pkt) => {
    writes.push(pkt);
    /* Chunked writes arrive in pieces; reassemble before dispatching. */
    radio.rx = (radio.rx || new Uint8Array(0));
    const buf = new Uint8Array(radio.rx.length + pkt.length);
    buf.set(radio.rx, 0);
    buf.set(pkt, radio.rx.length);
    radio.rx = buf;
    if (buf.length < 4) return;
    const n = buf[2] | (buf[3] << 8);
    if (buf.length < n + 8) return;
    radio.rx = new Uint8Array(0);
    const cmd = buf[4] | (buf[5] << 8);
    if (cmd === K.MSG_HANDSHAKE) {
      const ver = new Uint8Array(24);
      const text = 'BD8CKF v0.0.3';
      for (let i = 0; i < text.length; i++) ver[i] = text.charCodeAt(i);
      ver[18] = 2;
      ver[19] = 2;
      radio.notify( K.makePacket(K.MSG_HANDSHAKE_RESP, ver));
    } else if (cmd === K.MSG_MONITOR) {
      const rec = lbjRecord(0x1234000, 3, '  503  41   181');
      const body = [rec.length, 0, 0, -80 & 0xFF].concat(rec);
      radio.notify(K.makePacket(K.MSG_MONITOR_RESP, body));
    }
  });
  const notifyChar = makeChar('fff3', { notify: true });

  /* Record which write method the page chose: the module forwards only the
   * no-response one and silently drops the ack write. */
  const nrWrite = writeChar.writeValueWithoutResponse;
  writeChar.writeValue = async () => {
    radio.writeTypes.push('ack');
  };
  writeChar.writeValueWithoutResponse = async (v) => {
    radio.writeTypes.push('nr');
    return nrWrite(v);
  };

  radio.notify = (bytes) => notifyChar.notify(bytes);
  radio.device = makeDevice([
    makeService('ff12', [writeChar, notifyChar]),
  ], 'UV-K10');
  radio.writeChar = writeChar;
  radio.notifyChar = notifyChar;
  return radio;
}

test('K10 原厂：FF12 选 FFF2/FFF3，握手 0x02BC 发出、0x02BD 解出机型', async () => {
  const radio = makeK10StockRadio();
  const link = await B.connect({ device: radio.device, onData: () => {} });

  assert.equal(link.dialect, 'k10');
  assert.equal(link.writeUuid, FULL('fff2'));
  assert.equal(link.notifyUuid, FULL('fff3'));
  assert.equal(link.chunkSize, 20);
  /* The module forwards only Write Without Response; a Write Request (ack)
   * succeeds at GATT but is dropped before reaching the radio. */
  assert.equal(link.writeType, 'nr');

  let msg = null;
  const parser = new K.Parser((cmd, data) => { msg = { cmd, data }; });
  link.notifyChar = radio.notifyChar;
  radio.notifyChar.addEventListener('characteristicvaluechanged', (ev) => {
    const v = ev.target.value;
    parser.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  });
  await radio.notifyChar.startNotifications();

  await link.write(K.handshakePacket(0x4B313050, 0x11223344));
  assert.equal(radio.writes.length, 1);
  assert.equal(radio.writes[0].length, 20);
  assert.deepEqual(radio.writeTypes, ['nr']);

  assert.equal(msg.cmd, K.MSG_HANDSHAKE_RESP);
  assert.equal(msg.data[18], 2);
  assert.equal(msg.data[19], 2);
  await link.close();
});

test('K10 原厂：超过 20 B 的写入按 MTU-23 分片，收端拼回一帧', async () => {
  const radio = makeK10StockRadio();
  const link = await B.connect({ device: radio.device, onData: () => {} });

  /* A 24-byte command (0x02C3 flash read is 24 B) must be split 20 + 4. */
  const frame = new Uint8Array(24);
  frame[0] = 0xAB; frame[1] = 0xCD;
  frame[2] = 16; frame[3] = 0;
  frame[4] = 0xC3; frame[5] = 0x02;
  frame[6] = 12; frame[7] = 0;
  await link.write(frame);
  assert.deepEqual(radio.writes.map((c) => c.length), [20, 4]);
  await link.close();
});

test('K10 原厂：20 B 分片的 0x0744 推送能解出一条 LBJ 页', async () => {
  const radio = makeK10StockRadio();
  const link = await B.connect({ device: radio.device, onData: () => {} });

  const got = [];
  const parser = new K.Parser((cmd, data) => got.push({ cmd, data }));
  radio.notifyChar.addEventListener('characteristicvaluechanged', (ev) => {
    const v = ev.target.value;
    parser.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  });
  await radio.notifyChar.startNotifications();

  await link.write(K.monitorPacket());
  assert.equal(radio.writes[0].length, 12);
  assert.equal(got.length, 1);
  assert.equal(got[0].cmd, K.MSG_MONITOR_RESP);
  const st = V.status(got[0].data);
  const recs = V.records(got[0].data, st.len);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].bcd, '  503  41   181');
  await link.close();
});

/* ------------------------------ DX32 profile ----------------------------- */

/* DX32-PS1AT: FF00 with FF02 write / FF01 notify, no 0xAE10 at all.  The
 * loopback pair is listed first on purpose. */
function makeDx32Radio() {
  const writes = [];
  const radio = { writes, loopbackWrites: 0 };
  const loopWrite = makeChar('ae01', { writeWithoutResponse: true },
    () => { radio.loopbackWrites++; });
  const loopNotify = makeChar('ae02', { notify: true });
  const writeChar = makeChar('ff02', { writeWithoutResponse: true },
    (pkt) => { writes.push(pkt); });
  const notifyChar = makeChar('ff01', { notify: true });
  radio.device = makeDevice([
    makeService('ff00', [loopWrite, loopNotify, writeChar, notifyChar]),
  ], 'DX32-PS1AT');
  radio.writeChar = writeChar;
  radio.notifyChar = notifyChar;
  return radio;
}

test('DX32：只认 FF00 的 FF02/FF01，存在 AE10 也不读不写', async () => {
  const radio = makeKheadRadio();
  const link = await B.connect({ device: radio.device, profile: 'dx32' });

  assert.equal(link.profile, 'dx32');
  assert.equal(link.dialect, 'khead');
  assert.equal(link.writeUuid, FULL('ff02'));
  assert.equal(link.notifyUuid, FULL('ff01'));
  assert.equal(link.baud, 38400);
  assert.equal(link.chunkSize, 20);
  /* 0xAE10 must not be touched: DX32 has no such register. */
  assert.equal(radio.baudWrites.length, 0);
  await link.close();
});

test('DX32：长写按 20 B 分片，片间留间隔', async () => {
  const radio = makeDx32Radio();
  const link = await B.connect({ device: radio.device, profile: 'dx32' });

  const frame = new Uint8Array(50);
  for (let i = 0; i < frame.length; i++) frame[i] = i;
  await link.write(frame);

  assert.deepEqual(radio.writes.map((c) => c.length), [20, 20, 10]);
  assert.deepEqual(Array.from(radio.writes[0]).slice(0, 3), [0, 1, 2]);
  assert.deepEqual(Array.from(radio.writes[2]).slice(0, 3), [40, 41, 42]);
  assert.equal(radio.loopbackWrites, 0);
  await link.close();
});

test('DX32：短写仍是一片，写入串行不重叠', async () => {
  const radio = makeDx32Radio();
  const link = await B.connect({ device: radio.device, profile: 'dx32' });

  await Promise.all([link.write(new Uint8Array(12)), link.write(new Uint8Array(12))]);
  assert.equal(radio.writes.length, 2);
  assert.deepEqual(radio.writes.map((c) => c.length), [12, 12]);
  await link.close();
});

test('DX32：缺 FF02/FF01 直报错，不回落到 AE01/AE02 回环', async () => {
  const loopWrite = makeChar('ae01', { writeWithoutResponse: true }, () => {});
  const loopNotify = makeChar('ae02', { notify: true });
  const device = makeDevice([
    makeService('ff00', [loopWrite, loopNotify]),
  ], 'DX32-PS1AT');

  await assert.rejects(
    B.connect({ device, profile: 'dx32' }),
    /DX32.*0xFF02.*0xFF01.*0xAE01/,
  );
  assert.equal(device.disconnected, true);
});

test('DX32：有 FF02 没有 FF01 时错误里列出已有特征', async () => {
  const writeChar = makeChar('ff02', { writeWithoutResponse: true }, () => {});
  const device = makeDevice([
    makeService('ff00', [writeChar]),
  ], 'DX32-PS1AT');

  await assert.rejects(
    B.connect({ device, profile: 'dx32' }),
    /0xFF01.*0xFF02/,
  );
  assert.equal(device.disconnected, true);
});
