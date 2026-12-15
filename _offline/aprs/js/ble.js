/* Web Bluetooth transport for the local APRS page.
 *
 * The radio side is a BF_Writer CD22-style K-head BLE bridge (service 0xFF00):
 *   0xFF02 write without response, host -> radio
 *   0xFF01 indicate, radio -> host
 *   0xAE10 module UART baud rate, u32 little-endian Hz (volatile: power-on
 *          00 00 00 00 forwards nothing). The page writes 38400
 *          (00 96 00 00) on every connection; the K1 K-head UART is 38400.
 *   0xAE01/0xAE02 are a BLE-level loopback and are never used.
 * Frames are split into <= 20-byte GATT writes (MTU 23) with a small gap so
 * an Android BLE stack does not drop the tail of a 100+ byte KISS frame.
 */
(function (global) {
  'use strict';

  const SERVICE_UUID = 0xff00;
  const WRITE_UUID = 0xff02;
  const NOTIFY_UUID = 0xff01;
  const CONFIG_UUID = 0xae10;
  const MODULE_BAUD = 38400;
  const CHUNK_SIZE = 20;
  const CHUNK_GAP_MS = 5;

  function bluetoothOf(options) {
    if (options && 'bluetooth' in options) return options.bluetooth || null;
    if (typeof navigator !== 'undefined' && navigator.bluetooth) return navigator.bluetooth;
    return null;
  }

  function supported(options) {
    return !!bluetoothOf(options);
  }

  function shortUuid(uuid) {
    const m = /^0{4}([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(String(uuid || ''));
    return m ? parseInt(m[1], 16) : 0;
  }

  function baudBytes(baud) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, baud, true);
    return b;
  }

  async function readModuleBaud(char) {
    if (!char || typeof char.readValue !== 'function') return null;
    try {
      const v = await char.readValue();
      const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      if (b.length !== 4) return null;
      return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
    } catch (e) {
      return null;
    }
  }

  /* Write 38400 unless the register already holds it. Resolves to the baud
   * now in effect (read-back, or the value written when it cannot be read). */
  async function setModuleBaud(char, baud) {
    if ((await readModuleBaud(char)) === baud) return baud;
    const want = baudBytes(baud);
    if (typeof char.writeValue === 'function') {
      await char.writeValue(want);
    } else if (typeof char.writeValueWithoutResponse === 'function') {
      await char.writeValueWithoutResponse(want);
    } else {
      throw new Error('Adapter baud register 0xAE10 is not writable');
    }
    const after = await readModuleBaud(char);
    return after === null ? baud : after;
  }

  /* Locate service 0xFF00 and its FF02 / FF01 / AE10 characteristics. */
  async function pickChannels(server) {
    const services = await server.getPrimaryServices();
    let service = null;
    for (const s of services) {
      if (shortUuid(s.uuid) === SERVICE_UUID) { service = s; break; }
    }
    if (!service) throw new Error('Service 0xFF00 not found: not a BF_Writer / K-head BLE adapter');
    const chars = await service.getCharacteristics();
    let write = null;
    let notify = null;
    let config = null;
    for (const c of chars) {
      const id = shortUuid(c.uuid);
      if (id === WRITE_UUID) write = c;
      else if (id === NOTIFY_UUID) notify = c;
      else if (id === CONFIG_UUID) config = c;
    }
    if (!write || !notify) throw new Error('Characteristics 0xFF02/0xFF01 not found on the adapter');
    return { service, write, notify, config };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /* options: { bluetooth?, device?, onData(bytes), onClose(), filter }
   * Resolves to { kind, name, baud, write(bytes), close() }. */
  async function connect(options) {
    const o = options || {};
    let device = o.device;
    if (!device) {
      const bt = bluetoothOf(o);
      if (!bt || typeof bt.requestDevice !== 'function') {
        throw new Error('Web Bluetooth is not available in this browser (use Chrome or Edge)');
      }
      const filters = o.showAll
        ? null
        : [{ namePrefix: o.namePrefix || 'BF_Writer' }];
      const request = filters
        ? { filters, optionalServices: [SERVICE_UUID] }
        : { acceptAllDevices: true, optionalServices: [SERVICE_UUID] };
      device = await bt.requestDevice(request);
    }
    if (!device || !device.gatt) throw new Error('No Bluetooth device selected');

    const server = await device.gatt.connect();
    let channels;
    try {
      channels = await pickChannels(server);
    } catch (e) {
      try { device.gatt.disconnect(); } catch (_) { /* already gone */ }
      throw e;
    }
    const writeChar = channels.write;
    const notifyChar = channels.notify;

    function onValue(ev) {
      const v = ev && ev.target ? ev.target.value : null;
      if (!v || !o.onData) return;
      o.onData(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    }

    notifyChar.addEventListener('characteristicvaluechanged', onValue);
    try {
      if (typeof notifyChar.startNotifications === 'function') {
        await notifyChar.startNotifications();
      }
    } catch (e) {
      try {
        notifyChar.removeEventListener('characteristicvaluechanged', onValue);
        device.gatt.disconnect();
      } catch (_) { /* already gone */ }
      throw e;
    }

    let moduleBaud = null;
    if (channels.config) {
      try {
        moduleBaud = await setModuleBaud(channels.config, MODULE_BAUD);
      } catch (e) {
        try {
          notifyChar.removeEventListener('characteristicvaluechanged', onValue);
          device.gatt.disconnect();
        } catch (_) { /* already gone */ }
        throw e;
      }
    }
    if (typeof device.addEventListener === 'function') {
      device.addEventListener('gattserverdisconnected', () => {
        if (o.onClose) o.onClose();
      });
    }

    const noResponse = !!(writeChar.properties && writeChar.properties.writeWithoutResponse);

    async function writeChunk(value) {
      if (noResponse && typeof writeChar.writeValueWithoutResponse === 'function') {
        try {
          await writeChar.writeValueWithoutResponse(value);
          return;
        } catch (e) {
          if (typeof writeChar.writeValue !== 'function') throw e;
        }
      }
      await writeChar.writeValue(value);
    }

    async function write(bytes) {
      const value = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
      for (let off = 0; off < value.length; off += CHUNK_SIZE) {
        const chunk = value.slice(off, off + CHUNK_SIZE);
        let sent = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 3 && !sent; attempt++) {
          try {
            await writeChunk(chunk);
            sent = true;
          } catch (e) {
            lastErr = e;
            await sleep(CHUNK_GAP_MS * 2);
          }
        }
        if (!sent) throw lastErr || new Error('BLE write failed');
        if (off + CHUNK_SIZE < value.length) await sleep(CHUNK_GAP_MS);
      }
    }

    async function close() {
      try {
        notifyChar.removeEventListener('characteristicvaluechanged', onValue);
      } catch (e) { /* already detached */ }
      try {
        if (typeof notifyChar.stopNotifications === 'function') {
          await notifyChar.stopNotifications();
        }
      } catch (e) { /* link already gone */ }
      try {
        if (device.gatt) device.gatt.disconnect();
      } catch (e) { /* already disconnected */ }
    }

    return {
      kind: 'ble',
      name: device.name || 'BLE',
      baud: moduleBaud,
      writeUuid: writeChar.uuid,
      notifyUuid: notifyChar.uuid,
      write,
      close,
    };
  }

  const api = {
    SERVICE_UUID, WRITE_UUID, NOTIFY_UUID, CONFIG_UUID, MODULE_BAUD,
    CHUNK_SIZE, supported, shortUuid, pickChannels, setModuleBaud,
    readModuleBaud, baudBytes, connect,
  };
  global.AprsBle = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
