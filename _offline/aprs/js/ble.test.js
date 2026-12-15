'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const B = require('./ble.js');

const FULL = (short) => '0000' + short + '-0000-1000-8000-00805f9b34fb';

function makeChar(short, props, onWrite) {
  const listeners = [];
  const char = {
    uuid: FULL(short),
    properties: props || {},
    addEventListener(type, fn) {
      if (type === 'characteristicvaluechanged') listeners.push(fn);
    },
    removeEventListener(type, fn) {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    startNotifications: async () => { char.started = true; },
    stopNotifications: async () => { char.stopCount = (char.stopCount || 0) + 1; },
    notify(bytes) {
      const value = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      for (const fn of listeners) fn({ target: { value } });
    },
  };
  if (props && props.write) {
    char.writeValue = async (v) => {
      char.writeCount = (char.writeCount || 0) + 1;
      if (onWrite) onWrite(Uint8Array.from(v));
    };
  }
  if (props && props.writeWithoutResponse) {
    char.writeValueWithoutResponse = async (v) => {
      char.writeCount = (char.writeCount || 0) + 1;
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
    name: name || 'BF_Writer_CD22 ',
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

function makeAdapter() {
  const radio = { writes: [], loopbackWrites: 0, baudWrites: [] };
  const loopWrite = makeChar('ae01', { writeWithoutResponse: true },
    () => { radio.loopbackWrites++; });
  const loopNotify = makeChar('ae02', { notify: true });
  let baudRegister = new Uint8Array(4);
  const config = makeChar('ae10', { read: true, write: true }, (v) => {
    radio.baudWrites.push(v);
    if (v.length === 4) baudRegister = v;
  });
  config.readValue = async () => new DataView(baudRegister.slice().buffer);
  const writeChar = makeChar('ff02', { writeWithoutResponse: true }, (v) => {
    radio.writes.push(v);
  });
  const notifyChar = makeChar('ff01', { indicate: true });
  radio.config = config;
  radio.writeChar = writeChar;
  radio.notifyChar = notifyChar;
  radio.notify = (bytes) => notifyChar.notify(bytes);
  radio.device = makeDevice([
    makeService('ff00', [loopWrite, loopNotify, config, writeChar, notifyChar]),
  ]);
  return radio;
}

test('pickChannels finds service FF00 and FF02/FF01/AE10, never the AE01 loopback', async () => {
  const radio = makeAdapter();
  const server = await radio.device.gatt.connect();
  const ch = await B.pickChannels(server);
  assert.equal(ch.write, radio.writeChar);
  assert.equal(ch.notify, radio.notifyChar);
  assert.equal(ch.config, radio.config);
  assert.equal(B.shortUuid(FULL('ff02')), 0xff02);
});

test('connect writes AE10 = 38400 (00 96 00 00) and skips an already matching value', async () => {
  const radio = makeAdapter();
  const link = await B.connect({ device: radio.device, onData: () => {} });
  assert.equal(radio.baudWrites.length, 1);
  assert.deepEqual(Array.from(radio.baudWrites[0]), [0x00, 0x96, 0x00, 0x00]);
  assert.equal(link.baud, 38400);
  assert.equal(link.writeUuid, FULL('ff02'));
  assert.equal(link.notifyUuid, FULL('ff01'));
  await link.close();
  assert.equal(radio.notifyChar.stopCount, 1);
  assert.equal(radio.device.disconnected, true);

  const again = makeAdapter();
  await again.config.writeValue(Uint8Array.from([0x00, 0x96, 0x00, 0x00]));
  again.baudWrites.length = 0;
  const link2 = await B.connect({ device: again.device, onData: () => {} });
  assert.equal(again.baudWrites.length, 0);
  assert.equal(link2.baud, 38400);
  await link2.close();
});

test('write splits frames into <=20-byte chunks and never touches AE01/AE10', async () => {
  const radio = makeAdapter();
  const link = await B.connect({ device: radio.device, onData: () => {} });
  const payload = Uint8Array.from(Array.from({ length: 55 }, (_, i) => i + 1));
  await link.write(payload);
  assert.equal(radio.loopbackWrites, 0);
  assert.equal(radio.baudWrites.length, 1);
  assert.deepEqual(radio.writes.map((w) => w.length), [20, 20, 15]);
  const joined = new Uint8Array(55);
  let off = 0;
  for (const w of radio.writes) { joined.set(w, off); off += w.length; }
  assert.deepEqual(Array.from(joined), Array.from(payload));
  assert.equal(radio.writeChar.writeCount, 3);
  await link.close();
});

test('notifications reach onData and disconnect calls onClose once', async () => {
  const radio = makeAdapter();
  const got = [];
  let closed = 0;
  const link = await B.connect({
    device: radio.device,
    onData: (bytes) => got.push(Array.from(bytes)),
    onClose: () => { closed++; },
  });
  assert.equal(radio.notifyChar.started, true);
  radio.notify(Uint8Array.from([0xc0, 0x00, 0x41, 0xc0]));
  assert.deepEqual(got, [[0xc0, 0x00, 0x41, 0xc0]]);
  radio.device.gatt.disconnect();
  assert.equal(closed, 1);
  await link.close();
});

test('connect rejects a device without service FF00 or the FF02/FF01 pair and disconnects', async () => {
  const empty = makeDevice([makeService('fff0', [])]);
  await assert.rejects(B.connect({ device: empty }), /Service 0xFF00 not found/);
  assert.equal(empty.disconnected, true);

  const partial = makeDevice([makeService('ff00', [makeChar('ae10', { read: true, write: true })])]);
  await assert.rejects(B.connect({ device: partial }), /FF02.*FF01 not found/);
  assert.equal(partial.disconnected, true);
});

test('AE10 write failure disconnects and reports an error', async () => {
  const radio = makeAdapter();
  radio.config.writeValue = async () => { throw new Error('GATT write failed'); };
  await assert.rejects(B.connect({ device: radio.device }), /GATT write failed/);
  assert.equal(radio.device.disconnected, true);
});

test('unsupported or empty bluetooth reports a readable error', async () => {
  assert.equal(B.supported({ bluetooth: {} }), true);
  assert.equal(B.supported({ bluetooth: null }), false);
  await assert.rejects(B.connect({ bluetooth: {} }), /Web Bluetooth/);
});
