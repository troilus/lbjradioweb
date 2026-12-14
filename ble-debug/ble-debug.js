/* BLE debug console for Baofeng BLE dongles (BF_Writer) and the K10's own BLE.
 *
 * Web Bluetooth can only see services listed at requestDevice() time, so the
 * list below is a superset of the known vendor UART services.
 *
 * A BF_Writer K-head dongle exposes service 0xFF00 with 0xFF02 (write without
 * response, host -> radio) and 0xFF01 (indicate, radio -> host); that pair is
 * the transparent UART and the only one that ever answers a radio command.
 * 0xAE01/0xAE02 in the same service are a BLE-level loopback: the module
 * returns every write byte-identical in ~15 ms no matter the length, so a
 * reply there proves nothing.  0xAE10 is the module's 4-byte config register,
 * 0xAE04 a second silent notifier, and 0xAE3A/0xAE3B/0xAE3C a second,
 * unused pair.  The AE00/AE01/AE02 UUIDs in the AEWT/Ola dex come from
 * com.jieli.jl_bt_ota (the module's own firmware-update SDK), not from the
 * radio link.
 *
 * 0x50FF was an earlier guess and is not the transparent pipe.
 */
(function () {
  'use strict';

  const VCP = window.RailVcpDebug;
  if (!VCP) {
    document.body.insertAdjacentHTML('afterbegin',
      '<div class="warn">vcp.js 没有加载，页面无法工作。</div>');
    return;
  }

  const $ = function (id) { return document.getElementById(id); };

  const el = {
    connState: $('connState'),
    connText: $('connText'),
    unsupported: $('unsupported'),
    btnConnect: $('btnConnect'),
    btnDisconnect: $('btnDisconnect'),
    btnAdv: $('btnAdv'),
    devInfo: $('devInfo'),
    svcChips: $('svcChips'),
    extraServices: $('extraServices'),
    servicesCard: $('servicesCard'),
    servicesList: $('servicesList'),
    serviceCount: $('serviceCount'),
    writeTarget: $('writeTarget'),
    decodeTarget: $('decodeTarget'),
    autoWrite: $('autoWrite'),
    fmtHex: $('fmtHex'),
    fmtText: $('fmtText'),
    appendCrlf: $('appendCrlf'),
    payload: $('payload'),
    presets: $('presets'),
    btnSend: $('btnSend'),
    repeatCount: $('repeatCount'),
    repeatMs: $('repeatMs'),
    btnRepeat: $('btnRepeat'),
    autoPoll: $('autoPoll'),
    btnTestVcp: $('btnTestVcp'),
    btnScan: $('btnScan'),
    btnTestAt: $('btnTestAt'),
    btnTestProgram: $('btnTestProgram'),
    btnListen: $('btnListen'),
    diag: $('diag'),
    statLine: $('statLine'),
    statFrame: $('statFrame'),
    logList: $('logList'),
    btnClear: $('btnClear'),
    btnCopy: $('btnCopy'),
    btnDownload: $('btnDownload'),
    showAscii: $('showAscii')
  };

  const BASE = '-0000-1000-8000-00805f9b34fb';
  const KNOWN_SERVICES = [
    [0xae00, '杰理 OTA（模块固件升级）'],
    [0xff00, 'BF_Writer 数据口（FF02/FF01）'],
    [0xae3a, 'BF_Writer 第二组（AE3B/AE3C）'],
    [0x50ff, '旧假设，非 A1D 透传'],
    [0xff12, 'K10 固件 BLE'],
    [0xffe0, '常见透传 FFE0'],
    [0xffe1, 'FFE1'],
    [0xfff0, 'FFF0'],
    [0xfff1, 'FFF1'],
    [0xfff2, 'FFF2'],
    [0xfff3, 'FFF3'],
    [0xffe2, 'FFE2'],
    [0xffe3, 'FFE3'],
    [0xffe5, 'FFE5'],
    [0x1800, 'GAP'],
    [0x1801, 'GATT'],
    [0x180a, 'Device Info'],
    [0x180f, 'Battery']
  ];
  const NORDIC_UART = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  /* GAP/GATT are on Chrome's GATT blocklist: never requestable, and requesting
   * them in optionalServices can abort requestDevice().  They stay in the label
   * table only so an already-granted service still prints a name. */
  const NEVER_REQUEST = new Set([0x1800, 0x1801]);

  /* The BF_Writer K-head bridge carries the radio UART on 0xFF02 (host ->
   * radio, write without response) and 0xFF01 (radio -> host, indicate).
   * 0xAE01/0xAE02 look like a data pair but are a pure BLE-level loopback:
   * every write comes back byte-identical in ~15 ms regardless of length, so
   * they never prove anything reached the radio.  (The AE00/AE01/AE02 UUIDs
   * found in the AEWT/Ola dex belong to com.jieli.jl_bt_ota, the module's own
   * firmware-update SDK, not to the radio link.) */
  const UART_WRITE_FF02 = '0xFF02';
  const UART_NOTIFY_FF01 = '0xFF01';
  const LOOPBACK_WRITE_AE01 = '0xAE01';
  const LOOPBACK_NOTIFY_AE02 = '0xAE02';

  const CHAR_LABELS = {
    '0xFF02': '数据入口 writeNR',
    '0xFF01': '数据出口 indicate',
    '0xAE01': '回环测试 writeNR',
    '0xAE02': '回环测试 notify',
    '0xAE04': '第二路 notify',
    '0xAE10': '模块配置 read/write',
    '0xAE3B': '第二组 writeNR',
    '0xAE3C': '第二组 notify'
  };

  const state = {
    device: null,
    server: null,
    services: [],
    chars: [],
    charRows: new Map(),
    subButtons: new Map(),
    subs: new Map(),
    frameHistory: [],
    serviceOf: new Map(),
    writeChar: null,
    autoChar: null,
    decodeChar: null,
    autoDecode: null,
    scanning: false,
    parseAll: false,
    connected: false,
    polling: false,
    repeatRunning: false,
    restByChar: new Map(),
    rxText: '',
    log: [],
    diagLines: [],
    stats: {
      services: 0,
      chars: 0,
      writable: 0,
      notify: 0,
      txBytes: 0,
      rxBytes: 0,
      txN: 0,
      rxN: 0,
      frames: 0,
      lastFrame: null,
      lastRxAt: 0,
      has50ff: false
    }
  };

  /* ----------------------------- helpers ------------------------------ */

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function clock(date) {
    const d = date || new Date();
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' +
      pad2(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }

  function hex(bytes) {
    const out = [];
    for (let i = 0; i < bytes.length; i++) {
      out.push((bytes[i] & 0xff).toString(16).padStart(2, '0').toUpperCase());
    }
    return out.join(' ');
  }

  function ascii(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i] & 0xff;
      if (b === 13) out += '\\r';
      else if (b === 10) out += '\\n';
      else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
      else out += '.';
    }
    return out;
  }

  function shortUuid(uuid) {
    const u = String(uuid || '').toLowerCase();
    const m = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/.exec(u);
    if (m) return '0x' + m[1].toUpperCase();
    return u.toUpperCase();
  }

  function normalizeUuid(raw) {
    let v = String(raw || '').trim().toLowerCase();
    if (!v) return '';
    if (v.startsWith('0x')) v = v.slice(2);
    if (/^[0-9a-f]{1,4}$/.test(v)) return '0000' + v.padStart(4, '0') + BASE;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) {
      return v;
    }
    return '';
  }

  function serviceUuids() {
    const set = new Set();
    KNOWN_SERVICES.forEach(function (entry) {
      if (NEVER_REQUEST.has(entry[0])) return;
      set.add(normalizeUuid(entry[0].toString(16)));
    });
    set.add(NORDIC_UART);
    String(el.extraServices.value || '').split(/[\s,;]+/).forEach(function (part) {
      const uuid = normalizeUuid(part);
      if (uuid) set.add(uuid);
    });
    return Array.from(set);
  }

  function serviceLabel(uuid) {
    const submitted = String(uuid || '').toLowerCase();
    for (let i = 0; i < KNOWN_SERVICES.length; i++) {
      const short = '0000' + KNOWN_SERVICES[i][0].toString(16).padStart(4, '0') + BASE;
      if (submitted === short) return KNOWN_SERVICES[i][1];
    }
    if (submitted === NORDIC_UART) return 'Nordic UART';
    return '';
  }

  function charLabel(uuid) {
    return CHAR_LABELS[shortUuid(uuid)] || '';
  }

  /** "0xAE00/0xAE02" — the channel a byte came from or went to. */
  function charSource(char) {
    const service = state.serviceOf.get(char);
    const svc = service ? shortUuid(service.uuid) : '?';
    return svc + '/' + shortUuid(char.uuid);
  }

  function isWritable(entry) {
    const p = entry.char.properties || {};
    return !!(p.write || p.writeWithoutResponse);
  }

  function isNotify(entry) {
    const p = entry.char.properties || {};
    return !!(p.notify || p.indicate);
  }

  function readStored(key) {
    try {
      return localStorage.getItem(key) || '';
    } catch (_) {
      return '';
    }
  }

  function writeStored(key, value) {
    try {
      localStorage.setItem(key, value || '');
    } catch (_) { }
  }

  function parseHex(text) {
    const source = String(text || '').replace(/0x/gi, '');
    const parts = source.split(/[\s,;:\-]+/).filter(Boolean);
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (!/^[0-9a-fA-F]+$/.test(p) || (p.length & 1)) {
        throw new Error('HEX 格式不对：' + p);
      }
      for (let j = 0; j < p.length; j += 2) {
        out.push(parseInt(p.substr(j, 2), 16));
      }
    }
    return new Uint8Array(out);
  }

  function concat(a, b) {
    if (!a.length) return b;
    if (!b.length) return a;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  function setStatus(kind, text) {
    el.connState.dataset.state = kind;
    el.connText.textContent = text;
  }

  function diag(text) {
    state.diagLines.push('[' + clock() + '] ' + text);
    if (state.diagLines.length > 200) state.diagLines.shift();
    el.diag.textContent = state.diagLines.join('\n');
    el.diag.scrollTop = el.diag.scrollHeight;
  }

  function diagClear() {
    state.diagLines = [];
    el.diag.textContent = '';
  }

  function readStoredExtra() {
    try {
      return localStorage.getItem('lbj.bleDebug.extra') || '';
    } catch (_) {
      return '';
    }
  }

  /* ------------------------------ log --------------------------------- */

  function log(dir, source, bytes, note, quiet) {
    if (quiet) return;
    const entry = {
      at: new Date(),
      dir: dir,
      source: source || '',
      bytes: Array.from(bytes || []),
      note: note || ''
    };
    state.log.push(entry);
    if (state.log.length > 800) state.log.shift();
    renderLog(entry);
  }

  function renderLog(entry) {
    const li = document.createElement('li');
    li.className = 'line line-' + entry.dir.toLowerCase();

    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = clock(entry.at);

    const dir = document.createElement('span');
    dir.className = 'dir';
    dir.textContent = entry.dir;

    const src = document.createElement('span');
    src.className = 'src';
    src.textContent = entry.source;

    const body = document.createElement('span');
    body.className = 'body';
    const hexEl = document.createElement('span');
    hexEl.className = 'hex';
    hexEl.textContent = hex(entry.bytes);
    body.appendChild(hexEl);
    if (entry.bytes.length) {
      const asciiEl = document.createElement('span');
      asciiEl.className = 'ascii';
      asciiEl.hidden = !el.showAscii.checked;
      asciiEl.textContent = ' | ' + ascii(entry.bytes);
      body.appendChild(asciiEl);
    }
    if (entry.note) {
      const note = document.createElement('span');
      note.className = 'note';
      note.textContent = ' · ' + entry.note;
      body.appendChild(note);
    }

    li.appendChild(time);
    li.appendChild(dir);
    li.appendChild(src);
    li.appendChild(body);
    el.logList.appendChild(li);

    const nearBottom = el.logList.scrollHeight - el.logList.scrollTop -
      el.logList.clientHeight < 90;
    if (nearBottom) el.logList.scrollTop = el.logList.scrollHeight;
  }

  function logText() {
    return state.log.map(function (entry) {
      return clock(entry.at) + ' ' + entry.dir + ' ' + entry.source + ' ' +
        hex(entry.bytes) + ' | ' + ascii(entry.bytes) +
        (entry.note ? ' | ' + entry.note : '');
    }).join('\n');
  }

  /* --------------------------- connection ----------------------------- */

  async function connect() {
    if (!navigator.bluetooth) {
      diag('这个浏览器没有 navigator.bluetooth');
      return;
    }
    el.btnConnect.disabled = true;
    setStatus('connecting', '选择设备…');
    try {
      const device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: serviceUuids()
      });
      if (!device) return;
      state.device = device;
      el.devInfo.textContent = (device.name || '(无名设备)') + ' · ' + device.id;
      setStatus('connecting', '连接中…');
      device.addEventListener('gattserverdisconnected', onDisconnected);

      const server = await device.gatt.connect();
      state.server = server;
      state.connected = true;
      state.restByChar.clear();
      state.rxText = '';
      setStatus('on', '已连接');
      el.btnDisconnect.disabled = false;
      el.btnConnect.disabled = true;
      el.servicesCard.hidden = false;
      log('INFO', '', [], '已连接 ' + (device.name || device.id));

      await enumerate(server);
      await subscribeAll();
      await probeAE10();
      updateStats();
    } catch (error) {
      if (error && error.name === 'NotFoundError') {
        setStatus('idle', '未连接');
        diag('没有选择设备');
      } else {
        fail(error);
      }
    } finally {
      if (!state.connected) el.btnConnect.disabled = false;
    }
  }

  function fail(error) {
    const message = (error && error.message) || String(error);
    setStatus('err', '连接失败');
    diag('错误：' + message);
    log('ERR', '', [], message);
    el.btnConnect.disabled = false;
  }

  function onDisconnected() {
    const wasConnected = state.connected;
    state.connected = false;
    state.scanning = false;
    stopPoll();
    state.repeatRunning = false;
    el.btnRepeat.textContent = '开始重复';
    cleanupSubscriptions();
    setStatus('idle', '已断开');
    el.btnConnect.disabled = false;
    el.btnDisconnect.disabled = true;
    el.writeChar = null;
    if (wasConnected) {
      diag('连接已断开');
      log('INFO', '', [], '连接已断开');
    }
    updateStats();
  }

  async function disconnect() {
    if (!state.device) return;
    try {
      state.device.gatt.disconnect();
    } catch (error) {
      diag('断开失败：' + error.message);
    }
  }

  function cleanupSubscriptions() {
    state.subs.forEach(function (handler, char) {
      try { char.removeEventListener('characteristicvaluechanged', handler); } catch (_) { }
    });
    state.subs.clear();
  }

  async function enumerate(server) {
    state.stats.services = 0;
    state.stats.chars = 0;
    state.stats.writable = 0;
    state.stats.notify = 0;
    state.stats.has50ff = false;
    state.chars = [];
    state.charRows.clear();
    state.subButtons.clear();
    state.serviceOf.clear();
    state.frameHistory = [];
    state.restByChar.clear();
    state.autoChar = null;
    state.writeChar = null;
    state.decodeChar = null;
    state.autoDecode = null;
    el.servicesList.textContent = '';
    el.writeTarget.textContent = '';
    el.decodeTarget.textContent = '';

    let services = [];
    try {
      services = await server.getPrimaryServices();
    } catch (error) {
      diag('读取服务失败：' + error.message);
      return;
    }
    state.services = services;
    state.stats.services = services.length;

    for (let i = 0; i < services.length; i++) {
      const service = services[i];
      let chars = [];
      try {
        chars = await service.getCharacteristics();
      } catch (_) {
        continue;
      }
      if (shortUuid(service.uuid) === '0x50FF') state.stats.has50ff = true;
      el.servicesList.appendChild(renderService(service, chars));
    }

    const writables = state.chars.filter(isWritable);
    const notifies = state.chars.filter(isNotify);

    /* The BF_Writer bridge is a UART pipe: write 0xFF02, listen on 0xFF01.
     * 0xAE01/0xAE02 rank below it only as a last resort - they echo writes at
     * BLE level and never carry the radio.  After that we fall back to "a
     * writeNR characteristic living in the same service as a notifier" and
     * finally to any writable char.  write-with-response used to win, which
     * sent every frame to 0xAE10 (the module's configuration register). */
    const preferredWrite =
      writables.find(function (c) { return shortUuid(c.char.uuid) === UART_WRITE_FF02; }) ||
      writables.find(function (c) { return shortUuid(c.char.uuid) === LOOPBACK_WRITE_AE01; }) ||
      writables.find(function (c) {
        return c.char.properties.writeWithoutResponse &&
          notifies.some(function (n) { return n.service === c.service; });
      }) ||
      writables.find(function (c) {
        return notifies.some(function (n) { return n.service === c.service; });
      }) ||
      writables.find(function (c) { return shortUuid(c.service.uuid) === '0x50FF'; }) ||
      writables.find(function (c) { return c.char.properties.write; }) ||
      writables[0];

    /* Remember what the user picked last time, but only apply it when the char
     * is still present after reconnecting. */
    const storedWrite = readStored('lbj.bleDebug.write');
    const storedDecode = readStored('lbj.bleDebug.decode');
    const explicitWrite = writables.find(function (c) {
      return shortUuid(c.char.uuid) === storedWrite;
    });
    const chosenWrite = explicitWrite || preferredWrite;

    const preferredNotify =
      notifies.find(function (c) { return shortUuid(c.char.uuid) === UART_NOTIFY_FF01; }) ||
      notifies.find(function (c) { return shortUuid(c.char.uuid) === LOOPBACK_NOTIFY_AE02; }) ||
      notifies.find(function (c) {
        return chosenWrite && c.service === chosenWrite.service;
      }) ||
      notifies[0];
    const explicitDecode = notifies.find(function (c) {
      return shortUuid(c.char.uuid) === storedDecode;
    });
    const chosenDecode = explicitDecode || preferredNotify;

    state.autoChar = preferredWrite ? preferredWrite.char : null;
    state.writeChar = chosenWrite ? chosenWrite.char : null;
    state.autoDecode = preferredNotify ? preferredNotify.char : null;
    state.decodeChar = chosenDecode ? chosenDecode.char : null;

    writables.forEach(addTargetOption);
    notifies.forEach(addDecodeOption);
    if (state.writeChar) el.writeTarget.value = state.writeChar.uuid;
    if (state.decodeChar) el.decodeTarget.value = state.decodeChar.uuid;

    state.stats.chars = state.chars.length;
    if (!services.length) {
      diag('没有可访问的服务。把 nRF Connect 里看到的服务 UUID 填到“额外 UUID”后重连。');
    }
    if (state.chars.length) {
      const describeChannel = function (char) {
        if (!char) return '无';
        const label = charLabel(char.uuid);
        return charSource(char) + (label ? ' · ' + label : '');
      };
      diag('写入通道：' + describeChannel(state.writeChar) +
        '；解码通道：' + describeChannel(state.decodeChar));
      if (!state.writeChar) {
        diag('这台设备没有可写特征，只能读/订阅。');
      }
    }
    updateStats();
  }

  function renderService(service, chars) {
    const box = document.createElement('div');
    box.className = 'service';

    const head = document.createElement('div');
    head.className = 'service-head';
    const name = document.createElement('b');
    name.textContent = shortUuid(service.uuid);
    head.appendChild(name);
    const label = serviceLabel(service.uuid);
    if (label) {
      const span = document.createElement('span');
      span.className = 'service-label';
      span.textContent = label;
      head.appendChild(span);
    }
    const count = document.createElement('span');
    count.className = 'service-count';
    count.textContent = chars.length + ' 个特征';
    head.appendChild(count);
    box.appendChild(head);

    chars.forEach(function (char) {
      state.chars.push({ service: service, char: char });
      state.serviceOf.set(char, service);
      box.appendChild(renderChar(service, char));
    });
    return box;
  }

  function renderChar(service, char) {
    const row = document.createElement('div');
    row.className = 'char';

    const line = document.createElement('div');
    line.className = 'char-line';
    const name = document.createElement('code');
    name.textContent = shortUuid(char.uuid);
    line.appendChild(name);

    const hint = charLabel(char.uuid);
    if (hint) {
      const span = document.createElement('span');
      span.className = 'service-label';
      span.textContent = hint;
      line.appendChild(span);
    }

    const p = char.properties || {};
    const badges = [];
    if (p.read) badges.push('read');
    if (p.write) badges.push('write');
    if (p.writeWithoutResponse) badges.push('writeNR');
    if (p.notify) badges.push('notify');
    if (p.indicate) badges.push('indicate');
    badges.forEach(function (b) {
      const badge = document.createElement('span');
      badge.className = 'badge badge-' + b.toLowerCase();
      badge.textContent = b;
      line.appendChild(badge);
    });

    const actions = document.createElement('div');
    actions.className = 'char-actions';

    if (p.read) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini';
      btn.textContent = '读';
      btn.addEventListener('click', function () { readChar(char, valueEl); });
      actions.appendChild(btn);
    }
    if (p.notify || p.indicate) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini';
      btn.textContent = '订阅';
      btn.addEventListener('click', function () {
        toggleSubscribe(char, btn, valueEl);
      });
      actions.appendChild(btn);
      state.subButtons.set(char, btn);

      const decodeBtn = document.createElement('button');
      decodeBtn.type = 'button';
      decodeBtn.className = 'mini';
      decodeBtn.textContent = '用作解码';
      decodeBtn.addEventListener('click', function () {
        selectDecode({ service: service, char: char });
      });
      actions.appendChild(decodeBtn);
    }
    if (p.write || p.writeWithoutResponse) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'mini';
      btn.textContent = '用作写入';
      btn.addEventListener('click', function () {
        state.writeChar = char;
        el.autoWrite.checked = false;
        if (!targetOptionExists(char)) addTargetOption({ char: char, service: service });
        el.writeTarget.value = char.uuid;
        writeStored('lbj.bleDebug.write', shortUuid(char.uuid));
        diag('写入通道改为 ' + charSource(char));
      });
      actions.appendChild(btn);
      state.stats.writable++;
    }
    if (p.notify || p.indicate) state.stats.notify++;

    line.appendChild(actions);
    row.appendChild(line);

    const valueEl = document.createElement('div');
    valueEl.className = 'char-value';
    row.appendChild(valueEl);

    state.charRows.set(char, valueEl);
    return row;
  }

  function targetOptionExists(char) {
    return Array.from(el.writeTarget.options).some(function (o) {
      return o.value === char.uuid;
    });
  }

  function addTargetOption(entry) {
    if (targetOptionExists(entry.char)) return;
    const option = document.createElement('option');
    option.value = entry.char.uuid;
    option.textContent = shortUuid(entry.service.uuid) + ' / ' +
      shortUuid(entry.char.uuid) +
      (charLabel(entry.char.uuid) ? ' · ' + charLabel(entry.char.uuid) : '');
    el.writeTarget.appendChild(option);
  }

  function decodeOptionExists(char) {
    return Array.from(el.decodeTarget.options).some(function (o) {
      return o.value === char.uuid;
    });
  }

  function addDecodeOption(entry) {
    if (decodeOptionExists(entry.char)) return;
    const option = document.createElement('option');
    option.value = entry.char.uuid;
    option.textContent = shortUuid(entry.service.uuid) + ' / ' +
      shortUuid(entry.char.uuid) +
      (charLabel(entry.char.uuid) ? ' · ' + charLabel(entry.char.uuid) : '');
    el.decodeTarget.appendChild(option);
  }

  function selectDecode(entry) {
    state.decodeChar = entry.char;
    state.restByChar.clear();
    if (!decodeOptionExists(entry.char)) addDecodeOption(entry);
    el.decodeTarget.value = entry.char.uuid;
    writeStored('lbj.bleDebug.decode', shortUuid(entry.char.uuid));
    diag('解码通道改为 ' + charSource(entry.char));
  }

  async function readChar(char, valueEl) {
    try {
      const view = await char.readValue();
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      valueEl.textContent = hex(bytes);
      onRx(char, bytes, '读');
    } catch (error) {
      diag('读取 ' + shortUuid(char.uuid) + ' 失败：' + error.message);
    }
  }

  async function toggleSubscribe(char, btn, valueEl) {
    if (state.subs.has(char)) {
      try { await char.stopNotifications(); } catch (_) { }
      const handler = state.subs.get(char);
      try { char.removeEventListener('characteristicvaluechanged', handler); } catch (_) { }
      state.subs.delete(char);
      btn.textContent = '订阅';
      return;
    }
    await subscribe(char, btn, valueEl);
  }

  async function subscribe(char, btn, valueEl) {
    if (state.subs.has(char)) return;
    const handler = function (event) {
      const view = event.target.value;
      if (!view) return;
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      if (valueEl) valueEl.textContent = hex(bytes);
      onRx(char, bytes, shortUuid(char.uuid));
    };
    char.addEventListener('characteristicvaluechanged', handler);
    try {
      await char.startNotifications();
      state.subs.set(char, handler);
      if (btn) btn.textContent = '取消订阅';
    } catch (error) {
      try { char.removeEventListener('characteristicvaluechanged', handler); } catch (_) { }
      diag('订阅 ' + shortUuid(char.uuid) + ' 失败：' + error.message);
    }
  }

  async function subscribeAll() {
    const targets = state.chars.filter(function (c) {
      const p = c.char.properties || {};
      return p.notify || p.indicate;
    });
    for (let i = 0; i < targets.length; i++) {
      const row = state.charRows.get(targets[i].char);
      const btn = state.subButtons.get(targets[i].char) || null;
      await subscribe(targets[i].char, btn, row);
    }
    diag('已订阅 ' + state.subs.size + ' 个通知特征');
  }

  /* The module's 0xAE10 is read/write and usually holds module text (name, baud
   * or build id).  Read it once: it costs nothing and may answer the baud
   * question without a single frame reaching the radio. */
  async function probeAE10() {
    const target = state.chars.find(function (c) {
      return shortUuid(c.char.uuid) === '0xAE10' && c.char.properties.read;
    });
    if (!target) return;
    try {
      const view = await target.char.readValue();
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      const text = ascii(bytes);
      log('RX', charSource(target.char), bytes,
        'AE10 配置' + (text.replace(/\./g, '').length ? ' · ' + text : ''));
      const readable = text.replace(/\./g, '').replace(/\\r|\\n/g, ' ').trim();
      if (readable) diag('AE10 可读内容：' + readable);
    } catch (error) {
      diag('读取 AE10 失败：' + error.message);
    }
  }

  /* ------------------------------ RX ---------------------------------- */

  function onRx(char, bytes, source) {
    if (!bytes.length) return;
    state.stats.rxN++;
    state.stats.rxBytes += bytes.length;
    state.stats.lastRxAt = Date.now();

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i] & 0xff;
      state.rxText += (b === 13) ? '\r' : (b === 10) ? '\n' :
        (b >= 0x20 && b <= 0x7e) ? String.fromCharCode(b) : '.';
    }
    if (state.rxText.length > 4000) state.rxText = state.rxText.slice(-4000);

    const from = source || (char ? charSource(char) : '');
    const decoded = state.parseAll || !state.decodeChar || char === state.decodeChar;
    log('RX', from, bytes, decoded ? '' : '非解码通道');
    if (decoded) parseRx(bytes, char);
    updateStats();
  }

  function parseRx(bytes, char) {
    const key = char || 'shared';
    const rest = state.restByChar.get(key) || new Uint8Array(0);
    const merged = concat(rest, bytes);
    const result = VCP.parseFrames(merged);
    state.restByChar.set(key, result.rest);
    result.frames.forEach(function (frame) {
      state.stats.frames++;
      frame.at = Date.now();
      frame.from = char ? charSource(char) : '';
      state.stats.lastFrame = frame;
      state.frameHistory.push(frame);
      if (state.frameHistory.length > 100) state.frameHistory.shift();
      const note = VCP.describe(frame) + ' · body ' +
        (frame.body.length ? hex(frame.body) : '(空)');
      log('VCP', frame.from, frame.raw, note);
    });
  }

  /* ------------------------------ TX ---------------------------------- */

  function targetChar() {
    if (el.autoWrite.checked && state.autoChar) return state.autoChar;
    const selected = el.writeTarget.value;
    const found = state.chars.find(function (c) { return c.char.uuid === selected; });
    return found ? found.char : state.autoChar;
  }

  async function writeTo(char, bytes) {
    const p = char.properties || {};
    if (p.write && typeof char.writeValue === 'function') {
      try {
        await char.writeValue(bytes);
        return 'write';
      } catch (error) {
        if (!p.writeWithoutResponse ||
            typeof char.writeValueWithoutResponse !== 'function') {
          throw error;
        }
      }
    }
    if (p.writeWithoutResponse &&
        typeof char.writeValueWithoutResponse === 'function') {
      await char.writeValueWithoutResponse(bytes);
      return 'writeNR';
    }
    throw new Error('该特征不可写');
  }

  async function sendBytes(bytes, note, quiet) {
    if (!state.connected) throw new Error('还没有连接');
    const char = targetChar();
    if (!char) throw new Error('没有可写特征');
    state.stats.txBytes += bytes.length;
    state.stats.txN++;
    const how = await writeTo(char, bytes);
    log('TX', charSource(char), bytes,
      (note ? note : '') + (quiet ? '' : (how === 'writeNR' ? ' · 无响应写' : '')), quiet);
    updateStats();
  }

  function buildPayload() {
    if (el.fmtText.checked) {
      let text = el.payload.value;
      if (el.appendCrlf.checked) text += '\r\n';
      return new TextEncoder().encode(text);
    }
    return parseHex(el.payload.value);
  }

  async function sendCurrent(quiet) {
    try {
      const bytes = buildPayload();
      if (!bytes.length) {
        diag('没有数据可发');
        return;
      }
      await sendBytes(bytes, '', quiet);
    } catch (error) {
      diag('发送失败：' + error.message);
    }
  }

  function stopPoll() {
    state.polling = false;
    el.autoPoll.checked = false;
  }

  async function pollLoop() {
    if (state.polling) return;
    state.polling = true;
    diag('开始 200 ms 轮询 0x0740');
    try {
      while (state.polling && state.connected) {
        await sendBytes(VCP.makeMonitorPoll(), 'poll', true);
        await sleep(200);
      }
    } catch (error) {
      diag('轮询停止：' + error.message);
    } finally {
      state.polling = false;
      el.autoPoll.checked = false;
    }
  }

  async function repeatSend() {
    if (state.repeatRunning) {
      state.repeatRunning = false;
      el.btnRepeat.textContent = '开始重复';
      return;
    }
    const count = Math.min(100, Math.max(1, parseInt(el.repeatCount.value, 10) || 1));
    const gap = Math.min(10000, Math.max(20, parseInt(el.repeatMs.value, 10) || 200));
    state.repeatRunning = true;
    el.btnRepeat.textContent = '停止';
    diag('重复发送 ' + count + ' 次，间隔 ' + gap + ' ms');
    try {
      for (let i = 0; i < count && state.repeatRunning; i++) {
        await sendCurrent(false);
        if (i + 1 < count) await sleep(gap);
      }
    } finally {
      state.repeatRunning = false;
      el.btnRepeat.textContent = '开始重复';
    }
  }

  function updateStats() {
    const s = state.stats;
    el.statLine.textContent = '服务 ' + s.services + ' · 特征 ' + s.chars +
      ' · 可写 ' + s.writable + ' · 可通知 ' + s.notify +
      ' · TX ' + s.txBytes + ' B · RX ' + s.rxBytes + ' B · VCP ' +
      s.frames + ' 帧' + (s.has50ff ? ' · 含 0x50FF' : '');
    el.statFrame.textContent = s.lastFrame
      ? '最近帧：' + VCP.describe(s.lastFrame)
      : '最近帧：—';
  }

  /* --------------------------- diagnostics ---------------------------- */
  function requireLink() {
    if (!state.connected) {
      diag('请先连接蓝牙');
      return false;
    }
    if (!targetChar()) {
      diag('没有可写特征，先在上面选一个');
      return false;
    }
    return true;
  }

  /* Send the same probe to every writable characteristic and see which one
   * wakes the radio.  Read-only frames only: 0x0740 never changes state.
   * Results are grouped per write channel with the notifier that answered. */
  async function scanChannels() {
    if (!requireLink()) return;
    if (state.scanning) { diag('扫描已经在跑'); return; }
    stopPoll();
    diagClear();
    state.scanning = true;
    diag('== 通道扫描 ==');
    diag('对每个写口发 2×0x0740 + 1×0x0514；期间所有通知通道都参与解码。');

    const writables = state.chars.filter(isWritable);
    const savedDecode = state.decodeChar;
    const savedParseAll = state.parseAll;
    state.parseAll = true;
    const summary = [];

    for (let i = 0; i < writables.length; i++) {
      const entry = writables[i];
      state.restByChar.clear();
      const t0 = Date.now();
      const rx0 = state.stats.rxBytes;
      let writeError = '';
      try {
        await writeTo(entry.char, VCP.makeMonitorPoll());
        await sleep(250);
        await writeTo(entry.char, VCP.makeMonitorPoll());
        await sleep(250);
        await writeTo(entry.char, VCP.makeDevInfo());
        await sleep(750);
      } catch (error) {
        writeError = error.message;
      }

      const frames = state.frameHistory.filter(function (f) { return f.at >= t0; });
      const rxBytes = state.stats.rxBytes - rx0;
      const line = charSource(entry.char) + ' ' + charLabel(entry.char.uuid);
      if (writeError) {
        summary.push(line + ' → 写入失败：' + writeError);
        diag(summary[summary.length - 1]);
        continue;
      }
      if (frames.length) {
        /* A byte-identical mirror of what we just sent parses back as the
         * command itself (0x0740/0x0514), so it is a loopback echo and must
         * not count as "this port answers".  Only the +1 reply commands do. */
        const echoes = frames.filter(function (f) {
          return f.cmd === VCP.CMD_MONITOR || f.cmd === VCP.CMD_DEV_INFO;
        });
        const real = frames.filter(function (f) {
          return f.cmd !== VCP.CMD_MONITOR && f.cmd !== VCP.CMD_DEV_INFO;
        });
        const byChannel = new Map();
        real.forEach(function (f) {
          const key = (f.from || '?') + ' ' + VCP.describe(f);
          byChannel.set(key, (byChannel.get(key) || 0) + 1);
        });
        summary.push(line + ' → 回声 ' + echoes.length + ' / 真实回复 ' + real.length);
        diag(summary[summary.length - 1]);
        byChannel.forEach(function (count, key) {
          diag('    ' + key + (count > 1 ? ' ×' + count : ''));
        });
        if (real.length === 0 && echoes.length) {
          diag('    （只有回声：这是 BLE 层回环，数据没有到达电台）');
        }
      } else if (rxBytes > 0) {
        summary.push(line + ' → 收 ' + rxBytes + ' B，无 VCP 帧（疑似波特率不符/非透传）');
        diag(summary[summary.length - 1]);
      } else {
        summary.push(line + ' → 无任何回包');
        diag(summary[summary.length - 1]);
      }
    }

    state.parseAll = savedParseAll;
    state.decodeChar = savedDecode;
    state.scanning = false;

    const anyReal = summary.some(function (l) { return /真实回复 [1-9]/.test(l); });
    const anyEcho = summary.some(function (l) { return /回声 [1-9]/.test(l); });
    if (anyReal) {
      diag('结论：标“真实回复”的写口就是数据口；把它设为写入通道即可。');
    } else if (anyEcho) {
      diag('结论：只有回声 —— 那个写口是模块内部的 BLE 回环（AE01/AE02 就是），不是电台链路。');
    } else if (summary.some(function (l) { return /疑似波特率/.test(l); })) {
      diag('结论：通道是通的，但回包不是 VCP —— 优先怀疑两边波特率不一致（9600/38400）。');
    } else {
      diag('结论：所有写口都没声音。再试“宝峰 PROGRAM”，或先确认 K 头接好、电台开机。');
    }
  }

  async function testVcp() {
    if (!requireLink()) return;
    stopPoll();
    diagClear();
    diag('== VCP 判定 ==');
    diag('设备：' + (state.device && state.device.name ? state.device.name : 'BLE'));

    const rx0 = state.stats.rxN;
    const frames0 = state.stats.frames;
    const t0 = Date.now();
    diag('发送 0x0740 ×3…');
    for (let i = 0; i < 3; i++) {
      await sendBytes(VCP.makeMonitorPoll(), 'test');
      await sleep(200);
    }
    await sleep(700);

    const gotPoll = state.frameHistory.some(function (f) {
      return f.cmd === VCP.REP_MONITOR && f.at >= t0;
    });
    if (gotPoll) {
      diag('✓ 收到 0x0741（RAIL 回包）');
    } else {
      diag('✗ 没有 0x0741 回复');
      diag('发送 0x0514 握手（当前时间戳）…');
      const t1 = Date.now();
      await sendBytes(VCP.makeDevInfo(), 'test');
      await sleep(900);
      const gotInfo = state.frameHistory.some(function (f) {
        return f.cmd === VCP.REP_DEV_INFO && f.at >= t1;
      });
      if (gotInfo) {
        diag('✓ 收到 0x0515（版本回包）');
      } else {
        diag('✗ 没有 0x0515 回复');
      }
    }

    const gotFrames = state.stats.frames - frames0;
    const gotNotifies = state.stats.rxN - rx0;
    if (gotPoll) {
      diag('结论：这条通道可以透传，能直接接入 App。');
      diag('写入通道：' + (state.writeChar ? charSource(state.writeChar) : '?') +
        '；解码通道：' + (state.decodeChar ? charSource(state.decodeChar) : '?'));
    } else if (gotFrames > 0) {
      diag('结论：收到 VCP 帧但不是 0x0741；固件可能不支持 RAIL 监视。');
    } else if (gotNotifies > 0) {
      diag('结论：有回包但不是 VCP 帧。先看“通道扫描”，确认 0x0740 是不是写错了口；');
      diag('若扫描也这样，两边波特率可能不一致（9600/38400）。');
    } else {
      diag('结论：这条写口完全无回包。');
      diag('先点“通道扫描”，它会分别试 FF02 / AE01 / AE3B / AE10；');
      diag('BF_Writer 的数据口是 FF02→FF01；AE01/AE02 只是 BLE 层回环，不能用来判定。');
      diag('若所有口都没声音：确认 K 头插好、电台开机，再看两边波特率（9600/38400）。');
    }
  }

  async function testAt() {
    if (!requireLink()) return;
    stopPoll();
    diagClear();
    diag('== AT 探测 ==');
    const startLen = state.rxText.length;
    const commands = ['AT\r\n', 'AT+BAUD?\r\n', 'AT+UART?\r\n',
      'AT+VERSION?\r\n', '+++'];
    for (let i = 0; i < commands.length; i++) {
      diag('TX 文本：' + JSON.stringify(commands[i]));
      await sendBytes(new TextEncoder().encode(commands[i]), 'AT');
      await sleep(400);
    }
    await sleep(500);
    const tail = state.rxText.slice(startLen);
    if (/OK|\+BAUD|\+UART|\+VERSION|\+NAME|\+ADDR/i.test(tail)) {
      diag('✓ 收到 AT 风格响应：');
      diag(tail.replace(/\r/g, '\\r').replace(/\n/g, '\\n'));
      diag('说明适配器可被 AT 配置；若 BAUD 可写，可尝试改成 38400。');
    } else {
      diag('✗ 没有 AT 响应（AT 命令大概率被原样转给了电台）。');
      diag('这不能证明适配器不是透传，只能说明模块没有 AT 配置层。');
    }
  }

  async function testProgram() {
    if (!requireLink()) return;
    stopPoll();
    diagClear();
    diag('== 宝峰 PROGRAM 握手 ==');
    const program = new Uint8Array([0x02, 0x50, 0x52, 0x4f, 0x47,
      0x52, 0x41, 0x4d]);
    const rx0 = state.stats.rxN;
    await sendBytes(program, 'PROGRAM');
    await sleep(900);
    const got = state.stats.rxN - rx0;
    if (got) {
      diag('收到 ' + got + ' 个通知；看日志里的 RX 帧。');
    } else {
      diag('没有回复。若适配器是宝峰 CPS 专用，通常这里会有回应。');
    }
  }

  async function testListen() {
    if (!requireLink()) return;
    stopPoll();
    diagClear();
    const rx0 = state.stats.rxN;
    diag('== 被动监听 5 秒（不发送）==');
    await sleep(5000);
    const got = state.stats.rxN - rx0;
    diag(got ? ('收到 ' + got + ' 个通知，看日志。') : '没有主动数据。');
  }

  async function scanAdvertisements() {
    if (!navigator.bluetooth ||
        typeof navigator.bluetooth.requestLEScan !== 'function') {
      diag('这个浏览器不支持 requestLEScan');
      return;
    }
    try {
      const scan = await navigator.bluetooth.requestLEScan({
        acceptAllAdvertisements: true
      });
      const onAdv = function (event) {
        const uuids = Array.from(event.uuids || []).join(', ');
        diag('广播 ' + (event.device.name || '(无名)') +
          ' rssi ' + event.rssi + ' uuids [' + uuids + ']');
      };
      scan.addEventListener('advertisementreceived', onAdv);
      diag('广播扫描 10 秒…');
      await sleep(10000);
      scan.stop();
      scan.removeEventListener('advertisementreceived', onAdv);
      diag('扫描结束');
    } catch (error) {
      diag('扫描失败：' + error.message);
    }
  }

  /* ------------------------------ init -------------------------------- */

  function buildPresets() {
    const presets = [
      {
        label: '0x0740 轮询',
        hex: 'AB CD 04 00 56 6B 14 E6 22 7A DC BA'
      },
      {
        label: '0x0514（当前时间）',
        make: function () { return VCP.makeDevInfo(); }
      },
      {
        label: '0x0514 固定 ts',
        hex: 'AB CD 08 00 02 69 10 E6 FC 93 9B 09 55 38 DC BA'
      },
      { label: '宝峰 PROGRAM', hex: '02 50 52 4F 47 52 41 4D' },
      { label: 'AT', text: 'AT\r\n' },
      { label: 'AT+BAUD?', text: 'AT+BAUD?\r\n' },
      { label: 'AT+UART?', text: 'AT+UART?\r\n' },
      { label: 'AT+VERSION?', text: 'AT+VERSION?\r\n' },
      { label: '+++', text: '+++' }
    ];
    presets.forEach(function (preset) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.textContent = preset.label;
      btn.addEventListener('click', function () {
        el.appendCrlf.checked = false;
        if (preset.text !== undefined) {
          el.fmtText.checked = true;
          el.fmtHex.checked = false;
          el.payload.value = preset.text;
        } else {
          el.fmtHex.checked = true;
          el.fmtText.checked = false;
          el.payload.value = preset.make ? hex(preset.make()) : preset.hex;
        }
      });
      el.presets.appendChild(btn);
    });
  }

  function buildServiceChips() {
    KNOWN_SERVICES.forEach(function (entry) {
      const chip = document.createElement('span');
      chip.className = 'chip static';
      chip.textContent = '0x' + entry[0].toString(16).slice(-4).toUpperCase() +
        ' ' + entry[1];
      el.svcChips.appendChild(chip);
    });
    const nordic = document.createElement('span');
    nordic.className = 'chip static';
    nordic.textContent = 'Nordic UART';
    el.svcChips.appendChild(nordic);
  }

  function init() {
    buildPresets();
    buildServiceChips();

    if (!navigator.bluetooth) {
      el.unsupported.hidden = false;
      el.btnConnect.disabled = true;
    } else if (typeof navigator.bluetooth.requestLEScan === 'function') {
      el.btnAdv.hidden = false;
      el.btnAdv.addEventListener('click', scanAdvertisements);
    }

    el.btnConnect.addEventListener('click', connect);
    el.btnDisconnect.addEventListener('click', disconnect);

    el.btnSend.addEventListener('click', function () { sendCurrent(false); });
    el.btnRepeat.addEventListener('click', repeatSend);

    el.autoPoll.addEventListener('change', function () {
      if (el.autoPoll.checked) {
        if (!state.connected) {
          el.autoPoll.checked = false;
          diag('请先连接蓝牙');
          return;
        }
        pollLoop();
      } else {
        state.polling = false;
      }
    });

    el.autoWrite.addEventListener('change', function () {
      if (el.autoWrite.checked && state.autoChar) {
        el.writeTarget.value = state.autoChar.uuid;
      }
    });

    el.writeTarget.addEventListener('change', function () {
      el.autoWrite.checked = false;
      const found = state.chars.find(function (c) {
        return c.char.uuid === el.writeTarget.value;
      });
      if (found) {
        state.writeChar = found.char;
        writeStored('lbj.bleDebug.write', shortUuid(found.char.uuid));
        diag('写入通道改为 ' + charSource(found.char));
      }
    });

    el.decodeTarget.addEventListener('change', function () {
      const found = state.chars.find(function (c) {
        return c.char.uuid === el.decodeTarget.value;
      });
      if (!found) return;
      state.decodeChar = found.char;
      state.restByChar.clear();
      state.autoDecode = found.char;
      writeStored('lbj.bleDebug.decode', shortUuid(found.char.uuid));
      diag('解码通道改为 ' + charSource(found.char));
    });

    el.extraServices.value = readStoredExtra();
    el.extraServices.addEventListener('change', function () {
      try {
        localStorage.setItem('lbj.bleDebug.extra', el.extraServices.value);
      } catch (_) { }
    });

    el.btnTestVcp.addEventListener('click', testVcp);
    el.btnScan.addEventListener('click', scanChannels);
    el.btnTestAt.addEventListener('click', testAt);
    el.btnTestProgram.addEventListener('click', testProgram);
    el.btnListen.addEventListener('click', testListen);

    el.btnClear.addEventListener('click', function () {
      state.log = [];
      el.logList.textContent = '';
    });

    el.btnCopy.addEventListener('click', async function () {
      const text = logText();
      try {
        await navigator.clipboard.writeText(text);
        diag('日志已复制');
      } catch (error) {
        diag('复制失败：' + error.message);
      }
    });

    el.btnDownload.addEventListener('click', function () {
      const blob = new Blob([logText()], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const d = new Date();
      a.href = url;
      a.download = 'ble-debug-' + d.getFullYear() + pad2(d.getMonth() + 1) +
        pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) +
        pad2(d.getSeconds()) + '.txt';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    });

    el.showAscii.addEventListener('change', function () {
      Array.from(el.logList.querySelectorAll('.ascii')).forEach(function (node) {
        node.hidden = !el.showAscii.checked;
      });
    });

    window.addEventListener('beforeunload', function () {
      if (state.device) {
        try { state.device.gatt.disconnect(); } catch (_) { }
      }
    });

    updateStats();
    diag('就绪。连接适配器后先点“通道扫描”，再点“VCP 判定”。');
  }

  init();
})();
