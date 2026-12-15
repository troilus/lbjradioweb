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

  /* The register survives power-off: a second connection leaves it alone. */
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
