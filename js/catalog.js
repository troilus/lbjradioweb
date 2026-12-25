// Firmware & app catalog — lists the LBJ archive published at lbj.xanyi.eu.org.
//
// Source of truth is the GitHub Contents API for troilus/lbjradioweb @ main
// (the branch GitHub Pages serves as https://lbj.xanyi.eu.org). Only two
// requests are ever needed: the archive root for .bin firmware images (and the
// companion .apk), and archive/apps for .app overlays.
//
// Unauthenticated GitHub API calls are limited to 60 per hour per IP, so a
// successful listing is cached in localStorage for CACHE_TTL_MS, and a 403/429
// rate-limit response parks all further requests until GitHub's window resets
// (falling back to the cached listing when one exists).
//
// The parsing/grouping helpers are pure and exported for Node tests; the browser
// runtime is guarded and self-boots.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.UVTOOLS_CATALOG = api;

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    root.UVTOOLS_CATALOG.boot();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const REPO = 'troilus/lbjradioweb';
  const BRANCH = 'main';
  const ARCHIVE_PATH = 'archive';
  const APPS_PATH = 'archive/apps';
  // Public download host (GitHub Pages, CORS: *). API `download_url`s point at
  // raw.githubusercontent.com, which is rate-limited the same way as the API.
  const DOWNLOAD_BASE = 'https://lbj.xanyi.eu.org/archive';

  const API_BASE = 'https://api.github.com/repos/' + REPO + '/contents/';
  const CACHE_TTL_MS = 10 * 60 * 1000;
  const REQUEST_TIMEOUT_MS = 12000;

  const CACHE_PREFIX = 'lbjtools.archive.';
  // v2: k5lbj v1.0.7 became a packed image, so every cached listing holds a
  // stale size for it and fetchBinary would reject the download.
  const CACHE_FIRMWARE_KEY = CACHE_PREFIX + 'firmware.v4';
  const CACHE_APPS_KEY = CACHE_PREFIX + 'apps';
  const RATE_LIMIT_KEY = CACHE_PREFIX + 'ratelimit';

  // ===========================================================================
  // PURE HELPERS
  // ===========================================================================

  function isFirmwareFile(name) {
    return typeof name === 'string' && /\.bin$/i.test(name);
  }

  function isAppFile(name) {
    return typeof name === 'string' && /\.app$/i.test(name);
  }

  // The phone app (LBJ固件伴侣 APP) sits in the archive root next to the .bin
  // images, so the firmware listing already carries it and no extra API request
  // is needed.
  function isApkFile(name) {
    return typeof name === 'string' && /\.apk$/i.test(name);
  }

  // "LBJRADIO.v5.5.0.bin"        -> LBJRADIO / 5.5.0
  // "f4hwn.fusion.v5.5.0.bin"    -> F4HWN Fusion / 5.5.0
  // "quansheng.k1.v7.03.01.bin"  -> Quansheng K1 / 7.03.01
  function splitVersionedName(name, extension) {
    const pattern = extension instanceof RegExp ? extension : new RegExp('\\.' + extension + '$', 'i');
    const stem = String(name || '').replace(pattern, '');
    const match = stem.match(/^(.*?)[._-]v(\d+(?:\.\d+)*)([._-].*)?$/i);
    if (!match) return { base: stem, version: '', suffix: '' };
    return { base: match[1], version: match[2], suffix: match[3] || '' };
  }

  function titleCase(text) {
    return String(text || '')
      .split(/[\s._-]+/)
      .filter(Boolean)
      .map(token => token.charAt(0).toUpperCase() + token.slice(1))
      .join(' ');
  }

  // Keep technical brand names readable instead of shouting them back at the user.
  function humanizeBase(base) {
    const text = String(base || "").trim();
    if (!text) return "";
    const tokens = text.split(/[._-]+/).filter(Boolean);
    if (!tokens.length) return text;
    const first = tokens[0].toLowerCase();
    if (first === "f4hwn") {
      return ["F4HWN"].concat(tokens.slice(1).map(token => titleCase(token))).join(" ").trim();
    }
    if (first === "quansheng") {
      return ["Quansheng"].concat(tokens.slice(1).map(token => titleCase(token))).join(" ").trim();
    }
    // UV-K5 TDCS firmware: archive/k5tdcs-v<version>.bin
    if (first === "k5tdcs") {
      return "K5 TDCS";
    }
    // UV-K5 TDCS+LBJ firmware: archive/k5lbj-v<version>.bin
    if (first === "k5lbj") {
      return "K5 LBJ";
    }
    // Railway apps built for the original F4HWN 8.0.0 (K1 and K10):
    // archive/apps/LBJRX-for-f4hwn-8.0.0.v<version>.app. The label is the app
    // header name, so findNewestFor() pairs it with the name the radio reports.
    const eightBase = text.match(/^(lbjrx|tdcsrx)-for-f4hwn-8\.0\.0$/i);
    if (eightBase) {
      return (eightBase[1].toLowerCase() === "lbjrx" ? "LBJ RX" : "TDCS RX") + " 8.0.0";
    }
    // UV-K10 Pro RailRadio: archive/k10.railradio.v<version>.bin
    if (first === "k10" && tokens[1] && tokens[1].toLowerCase() === "railradio") {
      return "K10 RailRadio";
    }
    return text;
  }

  function parseFirmwareName(name) {
    if (!isFirmwareFile(name)) return null;
    const { base, version, suffix } = splitVersionedName(name, 'bin');
    const label = humanizeBase(base) || String(name);
    return {
      name,
      kind: 'firmware',
      base,
      group: label.toLowerCase(),
      label,
      version,
      suffix
    };
  }

  function parseAppName(name) {
    if (!isAppFile(name)) return null;
    const { base, version, suffix } = splitVersionedName(name, 'app');
    const label = humanizeBase(base) || String(name);
    return {
      name,
      kind: 'app',
      base,
      group: label.toLowerCase(),
      label,
      version,
      suffix
    };
  }

  // "LBJCompanion-v0.0.1.apk" -> LBJCompanion / 0.0.1
  function parseApkName(name) {
    if (!isApkFile(name)) return null;
    const { base, version, suffix } = splitVersionedName(name, 'apk');
    const label = humanizeBase(base) || String(name);
    return {
      name,
      kind: 'apk',
      base,
      group: label.toLowerCase(),
      label,
      version,
      suffix
    };
  }

  // Group entries by their leading name, newest version first. Groups keep a
  // stable alphabetical order so the select does not jump between refreshes.
  function groupEntries(entries) {
    const groups = new Map();
    (Array.isArray(entries) ? entries : []).forEach(entry => {
      if (!entry) return;
      const key = entry.group;
      if (!groups.has(key)) {
        groups.set(key, { key, label: entry.label, entries: [] });
      }
      groups.get(key).entries.push(entry);
    });

    const list = Array.from(groups.values());
    list.forEach(group => {
      // Newest first; identical versions keep a deterministic file-name order.
      group.entries.sort((a, b) => {
        const delta = compareVersionDesc(a.version, b.version);
        return delta !== 0 ? delta : a.name.localeCompare(b.name);
      });
    });
    list.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
    return list;
  }

  // Firmware variants of one edition should list -font (external font) ahead
  // of -cn (embedded font) instead of plain alphabetical order (-cn < -font).
  function firmwareGroupInfo(label) {
    const text = String(label || '');
    const stem = text.replace(/-(?:font|cn)$/i, '');
    const rank = /-font$/i.test(text) ? 1 : (/-cn$/i.test(text) ? 2 : 0);
    return { stem, rank };
  }

  function compareFirmwareGroups(a, b) {
    const left = firmwareGroupInfo(a.label);
    const right = firmwareGroupInfo(b.label);
    const stemOrder = left.stem.localeCompare(right.stem, undefined, { numeric: true });
    if (stemOrder !== 0) return stemOrder;
    if (left.rank !== right.rank) return left.rank - right.rank;
    return String(a.label).localeCompare(String(b.label), undefined, { numeric: true });
  }

  function categorizeFirmware(files) {
    return groupEntries((Array.isArray(files) ? files : [])
      .filter(file => !isK5TdcsFile(file && file.name) && !isK5LbjFile(file && file.name))
      .map(file => {
        const parsed = parseFirmwareName(file && file.name);
        if (!parsed) return null;
        return Object.assign(parsed, {
          size: Number(file.size) || 0,
          path: ARCHIVE_PATH + '/' + parsed.name,
          url: downloadUrl(parsed.name)
        });
      })
      .filter(Boolean)).sort(compareFirmwareGroups);
  }

  // V1-only TDCS images share the archive root but must never show up in the
  // V3/K1 firmware lists: they are too small for those radios and use the old
  // bootloader protocol. They get their own page and their own list.
  const K5_TDCS_PATTERN = /^k5tdcs(?:[-_.]|$)/i;
  const K5_LBJ_PATTERN = /^k5lbj(?:[-_.]|$)/i;

  function isK5TdcsFile(name) {
    return typeof name === 'string' &&
      /\.bin$/i.test(name) && K5_TDCS_PATTERN.test(name);
  }

  function isK5LbjFile(name) {
    return typeof name === 'string' &&
      /\.bin$/i.test(name) && K5_LBJ_PATTERN.test(name);
  }

  function parseK5TdcsVersion(name) {
    const match = String(name || '').match(/^k5tdcs[-_.]v?(\d+(?:\.\d+)*)/i);
    return match ? match[1] : '';
  }

  function parseK5LbjVersion(name) {
    const match = String(name || '').match(/^k5lbj[-_.]v?(\d+(?:\.\d+)*)/i);
    return match ? match[1] : '';
  }

  function categorizeK5Firmware(files) {
    return (Array.isArray(files) ? files : [])
      .filter(file => isK5TdcsFile(file && file.name) || isK5LbjFile(file && file.name))
      .map(file => {
        const name = file.name;
        const lbj = isK5LbjFile(name);
        return {
          name,
          kind: 'firmware',
          base: lbj ? 'k5lbj' : 'k5tdcs',
          group: 'k5tdcs',
          // Both images belong to the same V1 railway build; the newer one
          // decodes TDCS and LBJ, the older one TDCS only.
          label: 'K5/K6 V1 LBJ/TDCS',
          version: lbj ? parseK5LbjVersion(name) : parseK5TdcsVersion(name),
          size: Number(file.size) || 0,
          path: ARCHIVE_PATH + '/' + name,
          url: downloadUrl(name)
        };
      })
      .sort((a, b) => {
        const delta = compareVersionDesc(a.version, b.version);
        return delta !== 0 ? delta : a.name.localeCompare(b.name);
      });
  }

  // Apps that only exist for one radio: Broadcast and GPSInfo need the K10's
  // BK1080/Si4732 and GNSS, and RAILRX has been retired from the K1 list. They
  // stay in archive/apps (the K10 Apps page names its files itself) but are not
  // offered by this flat, radio-agnostic catalogue.
  const HIDDEN_APP_PATTERN = /^(broadcast|gpsinfo|railrx)(?:[._-]|$)/i;

  function categorizeApps(files) {
    return groupEntries((Array.isArray(files) ? files : [])
      .filter(file => !HIDDEN_APP_PATTERN.test(String(file && file.name || "")))
      .map(file => {
        const parsed = parseAppName(file && file.name);
        if (!parsed) return null;
        return Object.assign(parsed, {
          size: Number(file.size) || 0,
          path: APPS_PATH + '/' + parsed.name,
          url: downloadUrl('apps/' + parsed.name)
        });
      })
      .filter(Boolean));
  }

  // Newest APK first; the companion page only shows entries[0].
  function categorizeApks(files) {
    return (Array.isArray(files) ? files : [])
      .map(file => {
        const parsed = parseApkName(file && file.name);
        if (!parsed) return null;
        return Object.assign(parsed, {
          size: Number(file.size) || 0,
          path: ARCHIVE_PATH + '/' + parsed.name,
          url: downloadUrl(parsed.name)
        });
      })
      .filter(Boolean)
      .sort((a, b) => {
        const delta = compareVersionDesc(a.version, b.version);
        return delta !== 0 ? delta : a.name.localeCompare(b.name);
      });
  }

  function downloadUrl(path) {
    return DOWNLOAD_BASE + '/' + String(path || '')
      .split('/')
      .map(segment => encodeURIComponent(segment))
      .join('/');
  }

  // The offline RAIL TNC page ships as archive/RAILTNC-offline-v<ver>.zip. The
  // companion page lists it from the same archive listing the APK uses, so no
  // extra GitHub API request is spent on it.
  const OFFLINE_ZIP_PATTERN = /^railtnc-offline[-_.]v?(\d+(?:\.\d+)*)([-_.][a-z0-9]+)*\.zip$/i;

  function isOfflineZipFile(name) {
    return typeof name === 'string' && OFFLINE_ZIP_PATTERN.test(name);
  }

  function parseOfflineZipName(name) {
    if (!isOfflineZipFile(name)) return null;
    const match = String(name).match(OFFLINE_ZIP_PATTERN);
    return {
      name,
      kind: 'zip',
      base: 'RAILTNC-offline',
      version: match[1],
      suffix: match[2] || ''
    };
  }

  function categorizeOfflineZips(files) {
    return (Array.isArray(files) ? files : [])
      .map(file => {
        const parsed = parseOfflineZipName(file && file.name);
        if (!parsed) return null;
        return Object.assign(parsed, {
          size: Number(file.size) || 0,
          path: ARCHIVE_PATH + '/' + parsed.name,
          url: downloadUrl(parsed.name)
        });
      })
      .filter(Boolean)
      .sort((a, b) => {
        const delta = compareVersionDesc(a.version, b.version);
        return delta !== 0 ? delta : a.name.localeCompare(b.name);
      });
  }

  function compareVersionDesc(a, b) {
    const left = String(a || '').split('.').map(Number);
    const right = String(b || '').split('.').map(Number);
    const length = Math.max(left.length, right.length);
    for (let i = 0; i < length; i++) {
      const delta = (right[i] || 0) - (left[i] || 0);
      if (delta) return delta;
    }
    return 0;
  }

  function formatSize(size) {
    const value = Number(size);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value < 1024) return `${value} B`;
    return `${Math.round(value / 1024)} KB`;
  }

  // "v5.5.0 · 103 KB" — the version is the only thing users compare.  The
  // suffix is kept when the archive name carries one (e.g. v5.6.3-test), so a
  // test build is not mistaken for the stable release of the same number.
  function formatEntryLabel(entry) {
    if (!entry) return '';
    const version = entry.version ? 'v' + entry.version + (entry.suffix || '') : entry.name;
    const parts = [version];
    const size = formatSize(entry.size);
    if (size) parts.push(size);
    return parts.join(' · ');
  }

  function flatten(groups) {
    return (Array.isArray(groups) ? groups : []).reduce(
      (all, group) => all.concat(group.entries), []);
  }

  function findEntry(groups, name) {
    const needle = String(name || '').trim().toLowerCase();
    if (!needle) return null;
    return flatten(groups).find(entry => entry.name.toLowerCase() === needle) || null;
  }

  // Newest catalog entry for an installed app's name (used by the Update action).
  function findNewestFor(groups, name) {
    const entry = findEntry(groups, name);
    if (entry) return entry;
    // The radio stores the header name ("LBJ RX"), not the file stem: fall back
    // to a loose comparison so "LBJ RX" still matches "LBJRX.v5.5.0.app".
    const squash = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const target = squash(name);
    if (!target) return null;
    for (const group of Array.isArray(groups) ? groups : []) {
      if (squash(group.label) === target || squash(group.key) === target) {
        return group.entries[0] || null;
      }
    }
    return null;
  }

  // ===========================================================================
  // BROWSER RUNTIME
  // ===========================================================================

  function preferences() {
    return typeof window !== 'undefined' ? window.UVStudioPreferences : null;
  }

  function cacheGet(key) {
    const store = preferences();
    if (!store) return null;
    try {
      const raw = store.get(key, '');
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.files)) return null;
      return parsed;
    } catch (error) {
      return null;
    }
  }

  function cacheSet(key, files) {
    const store = preferences();
    if (!store) return;
    try {
      store.set(key, JSON.stringify({ fetchedAt: Date.now(), files }));
    } catch (error) {
      /* Quota or private mode: the in-memory result still works this session. */
    }
  }

  function rateLimitUntil() {
    const store = preferences();
    if (!store) return 0;
    const value = Number(store.get(RATE_LIMIT_KEY, '0'));
    return Number.isFinite(value) ? value : 0;
  }

  function setRateLimitUntil(epochMs) {
    const store = preferences();
    if (!store) return;
    if (epochMs > Date.now()) store.set(RATE_LIMIT_KEY, String(epochMs));
    else store.remove(RATE_LIMIT_KEY);
  }

  function apiUrl(path) {
    return API_BASE + path + '?ref=' + encodeURIComponent(BRANCH);
  }

  async function requestListing(path) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
    let response;
    try {
      response = await fetch(apiUrl(path), {
        cache: 'no-store',
        headers: { Accept: 'application/vnd.github+json' },
        signal: controller ? controller.signal : undefined
      });
    } catch (error) {
      throw Object.assign(new Error('network'), { kind: 'network' });
    } finally {
      if (timer) clearTimeout(timer);
    }

    if (!response.ok) {
      const remaining = response.headers.get('x-ratelimit-remaining');
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      if ((response.status === 403 || response.status === 429) && remaining === '0' && reset) {
        const until = reset * 1000;
        setRateLimitUntil(until);
        throw Object.assign(new Error('rate-limit'), { kind: 'rate-limit', resetAt: until });
      }
      if (response.status === 404) return [];
      throw Object.assign(new Error('http-' + response.status), {
        kind: 'http', status: response.status
      });
    }

    const payload = await response.json();
    if (!Array.isArray(payload)) return [];
    return payload
      .filter(item => item && item.type === 'file' && typeof item.name === 'string')
      .map(item => ({ name: item.name, size: Number(item.size) || 0 }));
  }

  async function loadListing(options) {
    const settings = options || {};
    const cacheKey = settings.cacheKey;
    const path = settings.path;
    const cached = cacheGet(cacheKey);
    const fresh = cached && (Date.now() - cached.fetchedAt) < CACHE_TTL_MS;

    if (fresh && !settings.force) {
      return { files: cached.files, stale: false, cached: true, error: null };
    }

    const blockedUntil = rateLimitUntil();
    if (blockedUntil > Date.now()) {
      return {
        files: cached ? cached.files : [],
        stale: Boolean(cached),
        cached: Boolean(cached),
        error: { kind: 'rate-limit', resetAt: blockedUntil }
      };
    }

    try {
      const files = await requestListing(path);
      cacheSet(cacheKey, files);
      return { files, stale: false, cached: false, error: null };
    } catch (error) {
      if (error && error.kind === 'rate-limit') setRateLimitUntil(error.resetAt);
      return {
        files: cached ? cached.files : [],
        stale: Boolean(cached),
        cached: Boolean(cached),
        error: { kind: error?.kind || 'network', status: error?.status, resetAt: error?.resetAt }
      };
    }
  }

  async function loadFirmware(options) {
    const result = await loadListing({
      path: ARCHIVE_PATH, cacheKey: CACHE_FIRMWARE_KEY, force: options && options.force
    });
    return Object.assign(result, { groups: categorizeFirmware(result.files) });
  }

  async function loadK5Firmware(options) {
    const result = await loadListing({
      path: ARCHIVE_PATH, cacheKey: CACHE_FIRMWARE_KEY, force: options && options.force
    });
    return Object.assign(result, { entries: categorizeK5Firmware(result.files) });
  }

  async function loadApps(options) {
    const result = await loadListing({
      path: APPS_PATH, cacheKey: CACHE_APPS_KEY, force: options && options.force
    });
    return Object.assign(result, { groups: categorizeApps(result.files) });
  }

  async function loadApks(options) {
    const result = await loadListing({
      path: ARCHIVE_PATH, cacheKey: CACHE_FIRMWARE_KEY, force: options && options.force
    });
    return Object.assign(result, { entries: categorizeApks(result.files) });
  }

  // Same cached archive listing as loadApks(): one GitHub API call feeds both
  // the APK button and the offline ZIP button.
  async function loadOfflineZips(options) {
    const result = await loadListing({
      path: ARCHIVE_PATH, cacheKey: CACHE_FIRMWARE_KEY, force: options && options.force
    });
    return Object.assign(result, { entries: categorizeOfflineZips(result.files) });
  }

  // Download an archive file (CORS is open on the Pages host). The API's `size`
  // is authoritative: Pages serves gzip, so Content-Length is not the real size.
  async function fetchBinary(url, expectedSize) {
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) {
      throw Object.assign(new Error('HTTP ' + response.status), {
        kind: 'http', status: response.status
      });
    }
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (Number.isFinite(expectedSize) && expectedSize > 0 && bytes.length !== expectedSize) {
      throw Object.assign(new Error('size'), {
        kind: 'size', expected: expectedSize, actual: bytes.length
      });
    }
    return bytes;
  }

  function boot() {
    /* Nothing to do at load time: the views ask for the catalog when they are
       first shown, so visitors who only use the LBJ log spend no API calls. */
  }

  return {
    REPO, BRANCH, ARCHIVE_PATH, APPS_PATH, DOWNLOAD_BASE, CACHE_TTL_MS,
    // pure helpers
    isFirmwareFile, isAppFile, splitVersionedName, parseFirmwareName, parseAppName,
    isApkFile, parseApkName, categorizeApks,
    isOfflineZipFile, parseOfflineZipName, categorizeOfflineZips,
    categorizeFirmware, categorizeApps, groupEntries, downloadUrl, compareVersionDesc,
    isK5TdcsFile, parseK5TdcsVersion, categorizeK5Firmware,
    isK5LbjFile, parseK5LbjVersion,
    formatSize, formatEntryLabel, flatten, findEntry, findNewestFor,
    // runtime
    loadFirmware, loadK5Firmware, loadApps, loadApks, loadOfflineZips, fetchBinary, boot
  };
});
