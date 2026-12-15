/* Local APRS page logic: Web Bluetooth -> KISS -> AX.25 -> APRS.
 * No network access; received packets are kept in memory only. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const STORE_KEY = 'aprs-ble-page-v1';
  const MAX_PACKETS = 300;
  const MAX_LOG = 200;

  let link = null;
  let connecting = false;
  let packets = [];
  let selected = -1;
  const parser = new AprsKiss.KissParser();

  function log(msg, cls) {
    const el = $('log');
    const line = document.createElement('div');
    if (cls) line.className = cls;
    line.textContent = new Date().toLocaleTimeString() + '  ' + msg;
    el.appendChild(line);
    while (el.childNodes.length > MAX_LOG) el.removeChild(el.firstChild);
    el.scrollTop = el.scrollHeight;
  }

  function setStatus(text, cls) {
    const el = $('status');
    el.textContent = text;
    el.className = 'pill' + (cls ? ' ' + cls : '');
  }

  function updateButton() {
    const btn = $('btn-connect');
    btn.textContent = link ? 'Disconnect' : 'Connect BLE';
    btn.disabled = connecting;
    btn.className = 'btn ' + (link ? '' : 'primary');
  }

  function hex(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) {
      s += (bytes[i] & 0xff).toString(16).padStart(2, '0').toUpperCase();
      if (i + 1 < bytes.length) s += ' ';
    }
    return s;
  }

  function parseList(text) {
    return String(text || '').split(',').map((s) => s.trim()).filter(Boolean);
  }

  function getConfig() {
    return {
      call: $('f-call').value.trim().toUpperCase(),
      dest: $('f-dest').value.trim().toUpperCase() || 'APRS',
      path: parseList($('f-path').value),
      comment: $('f-comment').value.trim(),
      msgTo: $('f-msgto').value.trim().toUpperCase(),
      msgText: $('f-msgtext').value,
      status: $('f-status').value,
    };
  }

  function saveConfig() {
    try {
      const c = getConfig();
      localStorage.setItem(STORE_KEY, JSON.stringify({
        call: c.call, dest: c.dest, path: c.path.join(','), comment: c.comment,
        msgTo: c.msgTo, msgText: c.msgText, status: c.status,
      }));
    } catch (e) { /* storage disabled */ }
  }

  function restoreConfig() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      const c = JSON.parse(raw);
      if (c.call) $('f-call').value = c.call;
      if (c.dest) $('f-dest').value = c.dest;
      if (c.path !== undefined) $('f-path').value = c.path;
      if (c.comment) $('f-comment').value = c.comment;
      if (c.msgTo) $('f-msgto').value = c.msgTo;
      if (c.msgText) $('f-msgtext').value = c.msgText;
      if (c.status) $('f-status').value = c.status;
    } catch (e) { /* corrupt or disabled */ }
  }

  function onBleData(bytes) {
    const frames = parser.feed(bytes);
    for (const frame of frames) {
      if (frame.command !== AprsKiss.CMD_DATA) continue;
      if (!frame.data || frame.data.length < 2) continue;
      let ax;
      try {
        ax = AprsAx25.decode(frame.data);
      } catch (e) {
        log('Bad AX.25 frame (' + frame.data.length + ' B): ' + e.message, 'err');
        continue;
      }
      const decoded = Aprs.decodeInfo(ax.info);
      const path = ax.path.map(AprsAx25.formatCall);
      packets.push({
        time: new Date(),
        from: AprsAx25.formatCall(ax.from),
        to: AprsAx25.formatCall(ax.to),
        path,
        info: ax.info,
        decoded,
        raw: frame.data,
      });
      if (packets.length > MAX_PACKETS) {
        packets.shift();
        if (selected >= 0) selected--;
      }
    }
    if (frames.length) renderTable();
  }

  function renderTable() {
    const body = $('pkt-body');
    body.textContent = '';
    for (let i = 0; i < packets.length; i++) {
      const p = packets[i];
      const tr = document.createElement('tr');
      if (i === selected) tr.className = 'sel';
      const cells = [
        ['time', p.time.toLocaleTimeString()],
        ['from', p.from],
        ['to', p.to + (p.path.length ? ' via ' + p.path.join(',') : '')],
        ['type', p.decoded.type],
        ['info', p.decoded.summary || p.info],
      ];
      for (const [cls, text] of cells) {
        const td = document.createElement('td');
        td.className = cls;
        td.textContent = text;
        tr.appendChild(td);
      }
      tr.addEventListener('click', () => {
        selected = i;
        renderTable();
        showDetail();
      });
      body.appendChild(tr);
    }
    $('pkt-count').textContent = String(packets.length);
    $('pkt-empty').hidden = packets.length > 0;
    if (selected < 0) {
      $('pkt-detail').hidden = true;
    }
  }

  function addField(dl, name, value) {
    const dt = document.createElement('dt');
    dt.textContent = name;
    const dd = document.createElement('dd');
    if (typeof Node !== 'undefined' && value instanceof Node) dd.appendChild(value);
    else dd.textContent = value;
    dl.appendChild(dt);
    dl.appendChild(dd);
  }

  function showDetail() {
    const box = $('pkt-detail');
    const p = packets[selected];
    if (!p) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    box.textContent = '';
    const dl = document.createElement('dl');
    const d = p.decoded;
    addField(dl, 'Time', p.time.toLocaleString());
    addField(dl, 'From', p.from);
    addField(dl, 'To', p.to);
    addField(dl, 'Path', p.path.length ? p.path.join(', ') : '(none)');
    addField(dl, 'Type', d.type + (d.typeCode ? ' (' + d.typeCode + ')' : ''));
    addField(dl, 'Info', p.info);
    if (typeof d.lat === 'number' && typeof d.lon === 'number') {
      const pos = Aprs.formatLatLon(d.lat, d.lon);
      const a = document.createElement('a');
      a.href = 'https://www.openstreetmap.org/?mlat=' + d.lat.toFixed(6) +
        '&mlon=' + d.lon.toFixed(6) + '#map=14/' + d.lat.toFixed(6) + '/' + d.lon.toFixed(6);
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = pos;
      addField(dl, 'Position', a);
      if (d.comment) addField(dl, 'Comment', d.comment.trim());
      addField(dl, 'Symbol', (d.symbolTable || '/') + (d.symbol || '>'));
    } else if (d.type === 'message') {
      addField(dl, 'Addressee', d.to || '');
      addField(dl, 'Text', d.text || '');
      if (d.messageId) addField(dl, 'Message ID', d.messageId);
    } else if (d.type === 'status') {
      addField(dl, 'Status', d.status || '');
    } else if (d.type === 'object') {
      addField(dl, 'Object', (d.name || '') + (d.live ? ' (live)' : ' (dead)'));
      if (d.comment) addField(dl, 'Comment', d.comment.trim());
    }
    const rawCode = document.createElement('code');
    rawCode.textContent = hex(p.raw);
    addField(dl, 'AX.25 (no FCS)', rawCode);
    box.appendChild(dl);
  }

  async function sendInfo(info, label) {
    if (!link) {
      log('Not connected: click Connect BLE first', 'err');
      return;
    }
    const cfg = getConfig();
    try {
      const from = AprsAx25.parseAddress(cfg.call);
      const frame = AprsAx25.encode({
        from, to: cfg.dest, path: cfg.path, info,
      });
      const kiss = AprsKiss.encode(frame, AprsKiss.CMD_DATA);
      await link.write(kiss);
      log('TX ' + label + ' (' + frame.length + ' B AX.25, ' + kiss.length + ' B KISS): ' + info, 'tx');
    } catch (e) {
      log('Send failed: ' + (e && e.message ? e.message : e), 'err');
    }
  }

  async function doConnect() {
    if (link) {
      await doDisconnect();
      return;
    }
    if (connecting) return;
    connecting = true;
    updateButton();
    setStatus('CONNECTING...', '');
    try {
      const l = await AprsBle.connect({
        showAll: $('chk-all').checked,
        onData: onBleData,
        onClose: () => {
          if (link) {
            link = null;
            setStatus('DISCONNECTED', 'off');
            updateButton();
            log('BLE link lost', 'err');
          }
        },
      });
      link = l;
      parser.reset();
      setStatus('BLE: ' + l.name, 'on');
      updateButton();
      log('Connected to ' + l.name + (l.baud ? ' (module UART ' + l.baud + ')' : ''), 'ok');
    } catch (e) {
      setStatus('ERROR', 'err');
      log('Connect failed: ' + (e && e.message ? e.message : e), 'err');
      updateButton();
    } finally {
      connecting = false;
      updateButton();
    }
  }

  async function doDisconnect() {
    const l = link;
    link = null;
    updateButton();
    if (l) {
      try { await l.close(); } catch (e) { /* already gone */ }
      log('Disconnected');
    }
    setStatus('DISCONNECTED', 'off');
    updateButton();
  }

  function wire() {
    $('btn-connect').addEventListener('click', doConnect);
    $('btn-clear').addEventListener('click', () => {
      packets = [];
      selected = -1;
      renderTable();
      showDetail();
    });
    $('btn-geo').addEventListener('click', () => {
      if (!navigator.geolocation) {
        log('Geolocation is not available in this browser', 'err');
        return;
      }
      log('Requesting browser location...');
      navigator.geolocation.getCurrentPosition((pos) => {
        $('f-lat').value = pos.coords.latitude.toFixed(5);
        $('f-lon').value = pos.coords.longitude.toFixed(5);
        log('Location set: ' + pos.coords.latitude.toFixed(5) + ', ' + pos.coords.longitude.toFixed(5), 'ok');
        saveConfig();
      }, (err) => {
        log('Geolocation failed: ' + (err && err.message ? err.message : err), 'err');
      }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
    });
    $('btn-pos').addEventListener('click', async () => {
      const lat = parseFloat($('f-lat').value);
      const lon = parseFloat($('f-lon').value);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        log('Enter latitude and longitude (or use "Use my location")', 'err');
        return;
      }
      let info;
      try {
        info = Aprs.encodePosition({ lat, lon, comment: getConfig().comment });
      } catch (e) {
        log('Position: ' + e.message, 'err');
        return;
      }
      await sendInfo(info, 'position');
    });
    $('btn-msg').addEventListener('click', async () => {
      const cfg = getConfig();
      if (!cfg.msgTo) {
        log('Enter the message addressee', 'err');
        return;
      }
      let info;
      try {
        info = Aprs.encodeMessage({ to: cfg.msgTo, text: cfg.msgText });
      } catch (e) {
        log('Message: ' + e.message, 'err');
        return;
      }
      await sendInfo(info, 'message');
    });
    $('btn-status').addEventListener('click', async () => {
      const text = getConfig().status.trim();
      if (!text) {
        log('Enter status text', 'err');
        return;
      }
      await sendInfo(Aprs.encodeStatus(text), 'status');
    });
    for (const id of ['f-call', 'f-dest', 'f-path', 'f-comment', 'f-msgto', 'f-msgtext', 'f-status']) {
      $(id).addEventListener('change', saveConfig);
    }
  }

  function init() {
    restoreConfig();
    wire();
    renderTable();
    updateButton();
    if (!AprsBle.supported()) {
      setStatus('NO WEB BLUETOOTH', 'err');
      log('Web Bluetooth is not available here. Use Chrome or Edge over HTTPS, localhost, or file:// on desktop.', 'err');
    } else {
      log('Ready. Connect the BF_Writer adapter, then launch KISSTNCBLE on the radio.');
    }
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
})();
