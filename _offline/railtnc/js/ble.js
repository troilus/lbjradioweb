/* Web Bluetooth transport for the LBJ固件伴侣 page.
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
 * below is a superset; the known pairs are tried first and anything else is
 * picked by its properties.  K10's FFF2 only forwards Write Without Response
 * (the module silently drops Write Requests) - see writeRaw().
 *
 * A BF_Writer-style K-head bridge (service 0xFF00) is a second dialect: its
 * data channel is 0xFF02 (write without response, host -> radio) and 0xFF01
 * (indicate, radio -> host).  The same service also carries 0xAE01/0xAE02,
 * which are a BLE-level loopback (they echo whatever is written and never
 * reach the radio) and 0xAE10, the module's UART baud rate as a little-endian
 * uint32 in Hz.  Its power-on value is NOT 38400, and until 0xAE10 is written
 * the bridge forwards nothing: the radio never answers.  The vendor app does
 * this on every connection ("写入波特率数据"); connect() below writes 38400
 * before the link is handed back.  Picking the loopback pair instead makes
 * the link look alive while every frame is lost, so the pair is chosen
 * explicitly before the property fallback.
 */
(function (global) {
  'use strict';

  /* 16-bit UUIDs, as numbers: Web Bluetooth expands 0000xxxx-0000-1000-8000-00805f9b34fb. */
  const SERVICES = [
    0xff12, 0xfff1, 0xfff0, 0xfff2, 0xfff3,
    0xffe0, 0xffe1, 0xffe5, 0xff00, 0xffe2, 0xffe3,
  ];

  /* K10 Pro module: the vendor APK's own transparent UART service. */
  const K10_SERVICE = 0xff12;
  /* BF_Writer / K-head BLE bridge: the radio's K-head UART, 38400 8N1 on the
   * adapter side (the K1's stock K-head rate; BLE itself has no baud). */
  const KHEAD_SERVICE = 0xff00;
  const KHEAD_WRITE = 0xff02;
  const KHEAD_NOTIFY = 0xff01;
  const LOOPBACK_WRITE = 0xae01;
  const LOOPBACK_NOTIFY = 0xae02;
  const CONFIG_CHAR = 0xae10;
  /* 0xAE10 holds the module's UART baud rate (u32 LE, Hz).  The K-head
   * bridge ships at 00 00 00 00, which is not 38400; the vendor app writes the
   * rate before the first frame, and so do we.  38400 is the K1's stock K-head
   * rate, so the radio needs no menu change. */
  const MODULE_BAUD = 38400;

  /* DX32-PS1AT (dual-mode firmware, mode=2) is configured over its UART as a
   * plain GATT pipe: AT+UUID=FF00, AT+CHAR=FF01 (notify), AT+WRITE=FF02.
   * It has no 0xAE10 register, so the profile never reads or writes one; the
   * UART rate is whatever AT+BAUD set (3 = 38400) and GATT cannot read it
   * back.  Web Bluetooth has no requestMTU, so writes are split into the
   * 20-byte MTU-23 payload: an Android stack drops the tail of a longer
   * single write. */
  const DX32_PROFILE = 'dx32';
  const DX32_BAUD = 38400;
  const CHUNK_SIZE = 20;
  const CHUNK_GAP_MS = 5;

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

  /* "0000ff02-0000-1000-8000-00805f9b34fb" -> 0xff02.  A short or vendor
   * 128-bit UUID returns 0, which simply never matches a known pair. */
  function shortUuid(uuid) {
    const m = /^0{4}([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(
      String(uuid || ''));
    return m ? parseInt(m[1], 16) : 0;
  }

  function isWritable(char) {
    const p = (char && char.properties) || {};
    return !!(p.write || p.writeWithoutResponse);
  }

  /* "0000ff02-…" -> "0xFF02", for the DX32 error message. */
  function uuidText(uuid) {
    const s = shortUuid(uuid);
    return s ? '0x' + s.toString(16).toUpperCase().padStart(4, '0')
      : String(uuid || '');
  }

  function sleep(ms) {
    return new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  function isNotify(char) {
    const p = (char && char.properties) || {};
    return !!(p.notify || p.indicate);
  }

  /* All visible characteristics, each paired with the service it came from. */
  async function collect(server) {
    const services = await server.getPrimaryServices();
    const entries = [];
    for (const service of services) {
      let chars;
      try {
        chars = await service.getCharacteristics();
      } catch (e) {
        continue;                       /* blocked or empty service */
      }
      for (const char of chars) entries.push({ service, char });
    }
    return { services, entries };
  }

  function firstWith(entries, uuid) {
    return entries.find((e) => shortUuid(e.char.uuid) === uuid) || null;
  }

  function baudBytes(baud) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, baud, true);
    return b;
  }

  /* The module's baud register (0xAE10), or null when it cannot be read. */
  async function readModuleBaud(char) {
    if (typeof char.readValue !== 'function') return null;
    try {
      const v = await char.readValue();
      const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      if (b.length !== 4) return null;
      return new DataView(b.buffer, b.byteOffset, 4).getUint32(0, true);
    } catch (e) {
      return null;
    }
  }

  /* Write the module's UART baud.  The register is volatile (back to 0 after
   * the adapter loses power), so it is written again after every power-up;
   * an already matching value is left alone.  Resolves to the baud now in
   * effect (the read-back, or the value written when it cannot be read). */
  async function setModuleBaud(char, baud) {
    if ((await readModuleBaud(char)) === baud) return baud;
    const want = baudBytes(baud);
    if (typeof char.writeValue === 'function') {
      await char.writeValue(want);
    } else if (typeof char.writeValueWithoutResponse === 'function') {
      await char.writeValueWithoutResponse(want);
    } else {
      throw new Error('模块波特率寄存器不可写');
    }
    const after = await readModuleBaud(char);
    return after === null ? baud : after;
  }

  /* Pick a writable characteristic and a notifying one.
   *
   *   1. 0xFF12 with its own pair                 (K10 Pro module)
   *   2. 0xFF02 write + 0xFF01 indicate           (K-head BLE bridge)
   *   3. same service: writeNR + notifier         (generic transparent UART)
   *   4. same service: any write + notifier
   *   5. 0xAE01/0xAE02 loopback, then anything    (last resort)
   *
   * 0xAE10 is never chosen: it is the module's configuration register, and
   * earlier builds that preferred write-with-response sent every frame
   * there, so the radio answered nothing.  A pair in the same service wins
   * over two halves in different ones; otherwise the first of each is used. */
  async function pickChannels(server, options) {
    const strict = !!(options && options.strict);
    const { services, entries } = await collect(server);

    /* DX32 profile: FF00 only, FF02 write + FF01 notify, nothing else.  A
     * loopback (AE01/AE02) or the config register must never be picked here:
     * the link would look alive while every frame is lost. */
    if (strict) {
      const svc = services.find((s) => shortUuid(s.uuid) === KHEAD_SERVICE) || null;
      const pool = svc ? entries.filter((e) => e.service === svc) : entries;
      const w = firstWith(pool, KHEAD_WRITE);
      const n = firstWith(pool, KHEAD_NOTIFY);
      const missing = [];
      if (!w || !isWritable(w.char)) missing.push('0xFF02（写）');
      if (!n || !isNotify(n.char)) missing.push('0xFF01（通知）');
      if (missing.length) {
        const have = entries.map((e) => uuidText(e.char.uuid)).join(' ') || '（无）';
        throw new Error('DX32：没找到 ' + missing.join(' / ') +
          '；现有特征：' + have +
          '（核对 AT+UUID=FF00、AT+CHAR=FF01、AT+WRITE=FF02）');
      }
      return {
        service: svc || w.service,
        write: w.char,
        notify: n.char,
        config: null,
        dialect: 'khead',
      };
    }

    /* 0xAE10 is writable but is not a data path; it is returned separately
     * so connect() can program the module's UART baud. */
    const config = firstWith(entries, CONFIG_CHAR);
    const writables = entries.filter((e) =>
      isWritable(e.char) && shortUuid(e.char.uuid) !== CONFIG_CHAR);
    const notifiers = entries.filter((e) => isNotify(e.char));

    let write = null;
    let notify = null;

    const k10 = services.find((s) => shortUuid(s.uuid) === K10_SERVICE);
    if (k10) {
      write = writables.find((e) => e.service === k10) || null;
      notify = notifiers.find((e) => e.service === k10) || null;
    }

    if (!write || !notify) {
      const kheadWrite = firstWith(writables, KHEAD_WRITE);
      const kheadNotify = firstWith(notifiers, KHEAD_NOTIFY);
      if (kheadWrite && kheadNotify) {
        write = kheadWrite;
        notify = kheadNotify;
      }
    }

    if (!write || !notify) {
      for (const w of writables) {
        const p = w.char.properties || {};
        if (!p.writeWithoutResponse) continue;
        const n = notifiers.find((e) => e.service === w.service);
        if (n) { write = w; notify = n; break; }
      }
    }

    if (!write || !notify) {
      for (const w of writables) {
        const n = notifiers.find((e) => e.service === w.service);
        if (n) { write = w; notify = n; break; }
      }
    }

    if (!write || !notify) {
      const loopWrite = firstWith(writables, LOOPBACK_WRITE);
      const loopNotify = firstWith(notifiers, LOOPBACK_NOTIFY);
      if (loopWrite && loopNotify) {
        write = loopWrite;
        notify = loopNotify;
      }
    }

    if (!write) write = writables[0] || null;
    if (!notify) notify = notifiers[0] || null;
    if (!write || !notify) {
      throw new Error('没有找到可写 + 可通知的透传特征');
    }

    /* A long 0x0741 is 152 B, i.e. ~40 ms on the bridge's 38400 UART; the
     * dialect only changes the label and the poll pacing. */
    const dialect = (shortUuid(write.char.uuid) === KHEAD_WRITE ||
                     shortUuid(notify.char.uuid) === KHEAD_NOTIFY)
      ? 'khead'
      : (shortUuid((write.service && write.service.uuid) || '') === K10_SERVICE
          ? 'k10' : 'uart');

    return {
      service: write.service,
      write: write.char,
      notify: notify.char,
      config: config ? config.char : null,
      dialect,
    };
  }

  /* options: { bluetooth?, device?, onData(bytes), onClose() }
   * Resolves to a link: { kind, name, service, write(bytes), close() }. */
  async function connect(options) {
    const o = options || {};
    const profile = String(o.profile || '');
    const dx32 = profile === DX32_PROFILE;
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

    /* Android Chrome's first gatt.connect() after a device pick often fails
     * with "GATT Server is disconnected", and Windows/Edge can resolve
     * gatt.connect() but still throw "GATT Server is disconnected. Cannot
     * retrieve services" from getPrimaryServices() a moment later.  Retry
     * the whole connect + service discovery, not just gatt.connect().  A real
     * GATT table error (no writable/notify pair) is not retried. */
    let server;
    let channels;
    for (let attempt = 0; ; attempt++) {
      try {
        server = await device.gatt.connect();
        channels = await pickChannels(server, { strict: dx32 });
        break;
      } catch (e) {
        const msg = String(e && e.message ? e.message : e);
        const transient = /disconnected|Cannot retrieve services|Connection attempt failed/i.test(msg);
        if (!transient || attempt >= 2) {
          try { device.gatt.disconnect(); } catch (_) { /* already gone */ }
          throw e;
        }
        try { device.gatt.disconnect(); } catch (_) { /* already gone */ }
        await sleep(500);
      }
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
      if (dx32) {
        throw new Error('DX32：0xFF01 通知订阅失败（' +
          (e && e.message ? e.message : e) +
          '）；核对 AT+CHAR=FF01 是否带 Notify 与 CCCD(2902)');
      }
      throw e;
    }

    /* Program the K-head bridge's UART baud before the first frame; without
     * it the bridge forwards nothing (see the header comment).  The DX32
     * profile reports config:null, so nothing is ever written there. */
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

    /* PC BLE measurement (2026-12-24, bleak/WinRT, UV-K10Pro-24): FFF2
     * forwards only Write Without Response.  A Write Request (ack) succeeds
     * at the GATT layer but the module passes nothing to the radio - 0x02BC
     * and 0x0740 produced 0 notifications - while the same frames sent as
     * Write Commands answered 0x02BD / 0x0741 at once.  So K10 (and the
     * K-head bridge) try no-response first; only a characteristic without
     * writeValueWithoutResponse falls back to ack.  Try NR on K10 even if
     * the OS property list omits writeWithoutResponse (WinRT reports only
     * `write`): a NotSupportedError then falls back to ack below. */
    const writeProps = writeChar.properties || {};
    const hasNr = typeof writeChar.writeValueWithoutResponse === 'function';
    const noResponse = hasNr && (channels.dialect === 'k10' ||
      (!!writeProps.writeWithoutResponse &&
        (channels.dialect === 'khead' || !writeProps.write)));
    let useNr = noResponse;
    let writeMode = noResponse ? 'nr' : 'ack';

    async function writeRaw(value) {
      if (useNr) {
        try {
          await writeChar.writeValueWithoutResponse(value);
          return;
        } catch (e) {
          if (typeof writeChar.writeValue !== 'function') throw e;
          useNr = false;
          writeMode = 'ack';
        }
      }
      await writeChar.writeValue(value);
    }

    /* DX32: one write per MTU-23 payload, serialised so two frames can never
     * interleave on the 38400 UART.  A chunk is retried twice; Android throws
     * "GATT operation already in progress" when writes overlap. */
    let writeQueue = Promise.resolve();
    async function writeChunked(value) {
      for (let off = 0; off < value.length; off += CHUNK_SIZE) {
        const chunk = value.slice(off, off + CHUNK_SIZE);
        let sent = false;
        let lastErr = null;
        for (let attempt = 0; attempt < 3 && !sent; attempt++) {
          try {
            await writeRaw(chunk);
            sent = true;
          } catch (e) {
            lastErr = e;
            await sleep(CHUNK_GAP_MS * 2);
          }
        }
        if (!sent) throw lastErr || new Error('BLE 写入失败');
        if (off + CHUNK_SIZE < value.length) await sleep(CHUNK_GAP_MS);
      }
    }

    /* The K10 module's write characteristic is normally writeWithoutResponse
     * (MTU-23), so a frame longer than 20 B has to be split like DX32's; the
     * page's own frames are 12/20 B today but a future 0x02C3 flash read is
     * 24 B.  One write per MTU-3 payload, serialised. */
    const chunked = dx32 || channels.dialect === 'k10';

    async function write(bytes) {
      const value = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      if (!chunked) {
        await writeRaw(value);
        return;
      }
      const job = writeQueue.then(() => writeChunked(value));
      writeQueue = job.catch(() => { /* keep the chain alive */ });
      return job;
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
      dialect: channels.dialect,
      profile: dx32 ? DX32_PROFILE : '',
      writeUuid: writeChar.uuid,
      notifyUuid: notifyChar.uuid,
      baud: dx32 ? DX32_BAUD : moduleBaud,
      baudText: dx32 ? '38400（AT+BAUD=3）'
        : (moduleBaud ? String(moduleBaud) : ''),
      chunkSize: chunked ? CHUNK_SIZE : 0,
      get writeType() { return writeMode; },
      write,
      close,
    };
  }

  const api = {
    SERVICES, DX32_PROFILE, CHUNK_SIZE, CHUNK_GAP_MS,
    supported, pickChannels, connect, shortUuid,
  };
  global.RailBle = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
