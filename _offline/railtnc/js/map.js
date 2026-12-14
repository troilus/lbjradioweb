/* Lightweight slippy map for the detail panel.  Tiles are keyless Amap
 * raster tiles; each train's reported fixes are drawn as dots in time order
 * and joined by a thin straight line (no route geometry, no arrows).  The
 * newest fix gets the visible label.  If the tiles cannot be fetched the same
 * dots and lines are drawn on a plain projected map instead. */
(function (global) {
  'use strict';

  const TILE = 256;
  const PI = Math.PI;
  const A = 6378245.0;
  const EE = 0.00669342162296594323;
  const MAX_FAIL = 3;

  function outOfChina(lon, lat) {
    return !(lon > 73.66 && lon < 135.05 && lat > 3.86 && lat < 53.55);
  }

  function transformLat(x, y) {
    let ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y +
              0.2 * Math.sqrt(Math.abs(x));
    ret += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    ret += (20 * Math.sin(y * PI) + 40 * Math.sin(y / 3 * PI)) * 2 / 3;
    ret += (160 * Math.sin(y / 12 * PI) + 320 * Math.sin(y * PI / 30)) * 2 / 3;
    return ret;
  }

  function transformLon(x, y) {
    let ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y +
              0.1 * Math.sqrt(Math.abs(x));
    ret += (20 * Math.sin(6 * x * PI) + 20 * Math.sin(2 * x * PI)) * 2 / 3;
    ret += (20 * Math.sin(x * PI) + 40 * Math.sin(x / 3 * PI)) * 2 / 3;
    ret += (150 * Math.sin(x / 12 * PI) + 300 * Math.sin(x / 30 * PI)) * 2 / 3;
    return ret;
  }

  /* The GPS decoder, browser geolocation and the train table are WGS-84;
   * Amap tiles are GCJ-02. */
  function wgs84ToGcj02(lat, lon) {
    if (!isFinite(lat) || !isFinite(lon) || outOfChina(lon, lat)) {
      return { lat, lon };
    }
    let dLat = transformLat(lon - 105, lat - 35);
    let dLon = transformLon(lon - 105, lat - 35);
    const radLat = lat / 180 * PI;
    let magic = Math.sin(radLat);
    magic = 1 - EE * magic * magic;
    const sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180) / ((A * (1 - EE)) / (magic * sqrtMagic) * PI);
    dLon = (dLon * 180) / (A / sqrtMagic * Math.cos(radLat) * PI);
    return { lat: lat + dLat, lon: lon + dLon };
  }

  function tileXY(lat, lon, z) {
    const n = Math.pow(2, z);
    const c = Math.max(-85, Math.min(85, lat));
    const s = Math.sin(c * PI / 180);
    return {
      x: (lon + 180) / 360 * n,
      y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * PI)) * n,
    };
  }

  function tileUrl(x, y, z) {
    const n = Math.pow(2, z);
    const tx = ((x % n) + n) % n;
    const ty = Math.max(0, Math.min(n - 1, y));
    const host = 1 + (((tx + ty) % 4) + 4) % 4;
    return 'https://wprd0' + host + '.is.autonavi.com/appmaptile' +
      '?lang=zh_cn&size=1&scale=1&style=7&x=' + tx + '&y=' + ty + '&z=' + z;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  function fmtHM(ms) {
    if (!ms) return '--:--';
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '--:--';
    return String(d.getHours()).padStart(2, '0') + ':' +
           String(d.getMinutes()).padStart(2, '0');
  }

  function labelFor(track) {
    const e = track.latest && track.latest.e;
    if (!e) return esc(track.no);
    return esc(track.no) + ' ' + esc(e.speed || '--') + 'km/h ' + fmtHM(e.time);
  }

  function create(opts) {
    const view = opts.viewport;
    const tiles = opts.tiles;
    const overlay = opts.overlay;
    if (!view || !overlay) return null;

    const ctrl = {
      enabled: false,
      /* Offline builds start on the projected view: no tile request leaves the
       * machine until the user ticks 加载在线地图. */
      tileMode: opts.tilesEnabled !== false,
      z: 11,
      cx: 0, cy: 0,
      tracks: [],
      user: null,
      failures: 0,
      fallback: null,
      initialized: false,
      sig: null,
      onSelect: opts.onSelect || null,
    };

    function size() {
      return { w: view.clientWidth || 800, h: view.clientHeight || 460 };
    }

    function project(lat, lon) {
      const { w, h } = size();
      const q = wgs84ToGcj02(lat, lon);
      if (!ctrl.tileMode && ctrl.fallback) {
        const f = ctrl.fallback;
        return {
          x: (q.lon - f.lon0) / (f.lon1 - f.lon0) * (w - 2 * f.pad) + f.pad,
          y: (f.lat1 - q.lat) / (f.lat1 - f.lat0) * (h - 2 * f.pad) + f.pad,
        };
      }
      const p = tileXY(q.lat, q.lon, ctrl.z);
      return {
        x: (p.x - ctrl.cx) * TILE + w / 2,
        y: (p.y - ctrl.cy) * TILE + h / 2,
      };
    }

    function fit() {
      const pts = [];
      for (const t of ctrl.tracks) {
        for (const f of t.fixes) pts.push([f.lat, f.lon]);
      }
      if (ctrl.user) pts.push([ctrl.user.lat, ctrl.user.lon]);
      if (!pts.length) {
        ctrl.z = 11;
        const c = tileXY(35, 105, ctrl.z);
        ctrl.cx = c.x; ctrl.cy = c.y;
        ctrl.fallback = { lat0: 25, lat1: 50, lon0: 95, lon1: 125, pad: 24 };
        return;
      }
      let minLat = Infinity, maxLat = -Infinity;
      let minLon = Infinity, maxLon = -Infinity;
      for (const [lat, lon] of pts) {
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
      }
      const span = Math.max(maxLat - minLat, (maxLon - minLon) *
        Math.cos((minLat + maxLat) / 2 * PI / 180));
      let z = 12;
      while (z > 3 && span * Math.pow(2, z) / 360 > 1.4) z--;
      ctrl.z = z;
      const a = tileXY(minLat, minLon, z);
      const b = tileXY(maxLat, maxLon, z);
      ctrl.cx = (a.x + b.x) / 2;
      ctrl.cy = (a.y + b.y) / 2;

      const q0 = wgs84ToGcj02(minLat, minLon);
      const q1 = wgs84ToGcj02(maxLat, maxLon);
      const dLat = Math.max(0.02, (q1.lat - q0.lat) * 1.25);
      const dLon = Math.max(0.02, (q1.lon - q0.lon) * 1.25);
      ctrl.fallback = {
        lat0: q0.lat - dLat / 2, lat1: q1.lat + dLat / 2,
        lon0: q0.lon - dLon / 2, lon1: q1.lon + dLon / 2, pad: 24,
      };
    }

    function renderTiles() {
      if (!tiles) return;
      tiles.textContent = '';
      if (!ctrl.tileMode) return;
      const { w, h } = size();
      const x0 = Math.floor(ctrl.cx - w / (2 * TILE));
      const x1 = Math.ceil(ctrl.cx + w / (2 * TILE));
      const y0 = Math.floor(ctrl.cy - h / (2 * TILE));
      const y1 = Math.ceil(ctrl.cy + h / (2 * TILE));
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          if (y < 0 || y >= Math.pow(2, ctrl.z)) continue;
          const img = document.createElement('img');
          img.className = 'map-tile';
          img.alt = '';
          if (!img.style) img.style = {};
          img.style.left = ((x - ctrl.cx) * TILE + w / 2) + 'px';
          img.style.top = ((y - ctrl.cy) * TILE + h / 2) + 'px';
          img.onerror = () => {
            img.style.display = 'none';
            if (++ctrl.failures >= MAX_FAIL && ctrl.tileMode) {
              ctrl.tileMode = false;
              render();
            }
          };
          img.src = tileUrl(x, y, ctrl.z);
          tiles.appendChild(img);
        }
      }
    }

    function renderOverlay() {
      const { w, h } = size();
      if (overlay.setAttribute) overlay.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
      let s = '';
      for (const t of ctrl.tracks) {
        const no = String(t.no || '');
        const color = (/^\d+$/.test(no) && Number(no) % 2 === 1)
          ? '#16a34a' : '#2563eb';
        const pts = (t.fixes || []).map((f) => project(f.lat, f.lon));
        if (!pts.length) continue;
        if (pts.length > 1) {
          s += '<polyline class="map-track" stroke="' + color + '" points="' +
            pts.map((q) => q.x.toFixed(1) + ',' + q.y.toFixed(1)).join(' ') +
            '"/>';
        }
        for (let i = 0; i < pts.length; i++) {
          const q = pts[i];
          if (q.x < -80 || q.y < -40 || q.x > w + 80 || q.y > h + 40) continue;
          const old = !t.fixes[i].latest;
          s += '<g class="map-train" data-no="' + esc(no) + '">' +
            '<circle class="map-train-dot' + (old ? ' old' : '') + '" cx="' +
            q.x.toFixed(1) + '" cy="' + q.y.toFixed(1) + '" r="' +
            (old ? 4 : 7) + '" fill="' + color + '"' +
            (old ? ' fill-opacity="0.55"' : '') + '/>' +
            (old ? '' : '<text x="' + q.x.toFixed(1) + '" y="' +
              (q.y - 13).toFixed(1) + '" text-anchor="middle" fill="' +
              color + '">' + labelFor(t) + '</text>') +
            '</g>';
        }
      }
      if (ctrl.user) {
        const q = project(ctrl.user.lat, ctrl.user.lon);
        s += '<circle class="map-me" cx="' + q.x.toFixed(1) + '" cy="' +
             q.y.toFixed(1) + '" r="7"/>';
      }
      overlay.innerHTML = s;
    }

    function render() {
      if (!ctrl.enabled) {
        if (tiles) tiles.textContent = '';
        overlay.innerHTML = '';
        return;
      }
      renderTiles();
      renderOverlay();
      if (opts.zoomIn) opts.zoomIn.disabled = !ctrl.tileMode;
      if (opts.zoomOut) opts.zoomOut.disabled = !ctrl.tileMode;
      if (opts.status) {
        opts.status.textContent = ctrl.tileMode
          ? '瓦片 z' + ctrl.z : '离线底图';
      }
    }

    /* The 加载在线地图 checkbox: the projected view draws every fix on its own
     * bounding box, so switching tiles back on has to re-fit the tile grid. */
    function setTiles(on) {
      const want = !!on;
      if (want === ctrl.tileMode) return;
      ctrl.tileMode = want;
      ctrl.failures = 0;
      if (want) fit();
      render();
    }

    function zoom(delta) {
      const z = Math.max(3, Math.min(17, ctrl.z + delta));
      if (z === ctrl.z) return;
      const k = Math.pow(2, z - ctrl.z);
      ctrl.cx *= k; ctrl.cy *= k;
      ctrl.z = z;
      render();
    }

    function setData(tracks, user) {
      const next = tracks || [];
      const sig = JSON.stringify([
        next.map((t) => [t.no, (t.fixes || []).map((f) =>
          [f.lat, f.lon, f.time])]),
        user && [user.lat, user.lon],
      ]);
      if (sig === ctrl.sig) return;       /* the 5 Hz poll has no new fixes */
      ctrl.sig = sig;
      ctrl.tracks = next;
      ctrl.user = user || null;
      if (!ctrl.initialized) {
        ctrl.initialized = true;
        fit();
      }
      render();
    }

    function show(on) {
      ctrl.enabled = !!on;
      view.classList.toggle('hidden', !ctrl.enabled);
      render();
    }

    let dragging = false, sx = 0, sy = 0, scx = 0, scy = 0;
    view.addEventListener('pointerdown', (e) => {
      if (!ctrl.enabled || e.button !== 0) return;
      /* Let clicks on a train dot reach the overlay's click handler. */
      if (e.target && e.target.closest && e.target.closest('.map-train')) return;
      dragging = true; sx = e.clientX; sy = e.clientY;
      scx = ctrl.cx; scy = ctrl.cy;
      if (view.setPointerCapture) view.setPointerCapture(e.pointerId);
    });
    view.addEventListener('pointermove', (e) => {
      if (!dragging || !ctrl.enabled) return;
      ctrl.cx = scx - (e.clientX - sx) / TILE;
      ctrl.cy = scy - (e.clientY - sy) / TILE;
      render();
    });
    const stop = () => { dragging = false; };
    view.addEventListener('pointerup', stop);
    view.addEventListener('pointercancel', stop);
    view.addEventListener('wheel', (e) => {
      if (!ctrl.enabled) return;
      e.preventDefault();
      zoom(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });

    overlay.addEventListener('click', (e) => {
      if (!ctrl.onSelect) return;
      let node = e.target;
      while (node && node !== overlay &&
             !(node.getAttribute && node.getAttribute('data-no'))) {
        node = node.parentNode;
      }
      if (node && node !== overlay && ctrl.onSelect) {
        ctrl.onSelect(node.getAttribute('data-no'));
      }
    });

    if (opts.zoomIn) opts.zoomIn.addEventListener('click', () => zoom(1));
    if (opts.zoomOut) opts.zoomOut.addEventListener('click', () => zoom(-1));
    if (opts.fitBtn) opts.fitBtn.addEventListener('click', () => { fit(); render(); });

    ctrl.setData = setData;
    ctrl.show = show;
    ctrl.setTiles = setTiles;
    ctrl.fit = () => { fit(); render(); };
    ctrl.zoom = zoom;
    ctrl.project = project;
    ctrl.render = render;
    return ctrl;
  }

  const api = { TILE, wgs84ToGcj02, tileXY, tileUrl, fmtHM, labelFor, create };
  global.RailMap = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
