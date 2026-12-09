/* Web Bluetooth transport for the RAIL TNC page.
 *
 * The radio side is a transparent byte pipe: bytes the host writes appear on
 * the firmware's BLE UART, and whatever the firmware answers comes back as
 * GATT notifications.  Nothing here knows the 0x07xx protocol - the same
 * RailVcp parser that runs over Web Serial is fed by onData(), so the tables,
 * the detail panel and the map are shared by both links.
 *
 * The K10's PHY6235 module is expected to expose one of the vendor APK's
 * service/characteristic pairs (FFF1 + FFF2/FFF3, FFE1..FFE3, FF12).  Web
 * Bluetooth can only look at services named in optionalServices, so the list
 * below is a superset and the usable pair is picked by its properties rather
 * than by a hard-coded UUID.
 */
(function (global) {
  'use strict';

  /* 16-bit UUIDs, as numbers: Web Bluetooth expands 0000xxxx-0000-1000-8000-00805f9b34fb. */
  const SERVICES = [
    0xff12, 0xfff1, 0xfff0, 0xfff2, 0xfff3,
    0xffe0, 0xffe1, 0xffe5, 0xff00, 0xffe2, 0xffe3,
  ];

  function bluetoothOf(options) {
    if (options && 'bluetooth' in options) return options.bluetooth || null;
    if (typeof navigator !== 'undefined' && navigator.bluetooth) {
      return navigator.bluetooth;
    }
    return null;
  }

  function supported(options) {
    return !!bluetoothOf(options);
  }

  /* Pick a writable characteristic and a notifying one.  A pair in the same
   * service wins; otherwise the first of each kind across services is used. */
  async function pickChannels(server) {
    const services = await server.getPrimaryServices();
    let anyWrite = null;
    let anyNotify = null;
    let anyService = null;

    for (const service of services) {
      let chars;
      try {
        chars = await service.getCharacteristics();
      } catch (e) {
        continue;                       /* blocked or empty service */
      }
      let write = null;
      let notify = null;
      for (const c of chars) {
        const p = c.properties || {};
        if (!notify && (p.notify || p.indicate)) notify = c;
        if (!write && (p.write || p.writeWithoutResponse)) write = c;
      }
      if (write && notify) return { service, write, notify };
      if (!anyWrite && write) { anyWrite = write; anyService = service; }
      if (!anyNotify && notify) anyNotify = notify;
    }

    if (anyWrite && anyNotify) {
      return { service: anyService, write: anyWrite, notify: anyNotify };
    }
    throw new Error('没有找到可写 + 可通知的透传特征');
  }

  /* options: { bluetooth?, device?, onData(bytes), onClose() }
   * Resolves to a link: { kind, name, service, write(bytes), close() }. */
  async function connect(options) {
    const o = options || {};
    let device = o.device;
    if (!device) {
      const bt = bluetoothOf(o);
      if (!bt || typeof bt.requestDevice !== 'function') {
        throw new Error('这个浏览器不支持 Web Bluetooth');
      }
      device = await bt.requestDevice({
        acceptAllDevices: true,
        optionalServices: SERVICES,
      });
    }
    if (!device || !device.gatt) throw new Error('没有选择蓝牙设备');

    const server = await device.gatt.connect();
    let channels;
    try {
      channels = await pickChannels(server);
    } catch (e) {
      /* A wrong device must not stay connected: the radio allows one host. */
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
    if (typeof device.addEventListener === 'function') {
      device.addEventListener('gattserverdisconnected', () => {
        if (o.onClose) o.onClose();
      });
    }

    const noResponse = !!(writeChar.properties &&
      writeChar.properties.writeWithoutResponse);

    async function write(bytes) {
      const value = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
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
      service: channels.service ? channels.service.uuid : '',
      write,
      close,
    };
  }

  const api = { SERVICES, supported, pickChannels, connect };
  global.RailBle = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
