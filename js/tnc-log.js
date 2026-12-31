// TNC (formerly TDCS) train-number-check log protocol and CSV helpers shared by
// the Web Serial UI and tests. Mirrors App/app/tnc_log.c + tdcs_dual.c.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./lbj-log.js'));
  } else {
    root.UVTOOLS_TNC_LOG = factory(root.UVTOOLS_LBJ_LOG);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (LBJ) {
  'use strict';

  // ---------------------------------------------------------------------------
  // Zone and record geometry — keep in sync with App/app/tnc_log.c.
  //   0x01C000..0x01FFFF: 4 x 4 KiB sectors, 64 x 64-byte records per sector.
  // ---------------------------------------------------------------------------

  const LOG_BASE = 0x01C000;
  const LOG_SECTORS = 4;
  const SECTOR_SIZE = 0x1000;
  const LOG_SIZE = LOG_SECTORS * SECTOR_SIZE;   // 16 KiB
  const REC_SIZE = 64;
  const REC_COUNT = LOG_SIZE / REC_SIZE;        // 256
  const FRAME_BYTES = 45;
  const COMMIT = 0xA5;
  const EMPTY_BYTE = 0xFF;

  const WALL_NONE = 0xFFFFFFFF;
  const WALL_HM = 0x80000000;

  const MODEL = (LBJ && LBJ.MODEL) || {};

  const SIG_NAMES = {
    0: '始发车', 1: '编组站', 2: '出站', 3: '进站',
    4: '通过', 5: '预告', 6: '容许'
  };
  const SIG_TYPE_NAMES = {
    2: '出站', 3: '进站', 4: '通过', 5: '预告', 6: '容许'
  };

  const COLUMNS = [
    'seq', 'time', 'uptime_s', 'train', 'speed_kmh', 'km_post', 'model',
    'loco_number', 'cars', 'weight_t', 'length_m', 'station', 'station_ext',
    'section', 'route', 'driver', 'driver_ext', 'signal', 'signal_type',
    'rssi_dbm'
  ];

  const HEAD_EN = {
    seq: 'seq', time: 'time', uptime_s: 'uptime_s', train: 'train',
    speed_kmh: 'speed_kmh', km_post: 'km_post', model: 'model',
    loco_number: 'loco_number', cars: 'cars', weight_t: 'weight_t',
    length_m: 'length_m', station: 'station', station_ext: 'station_ext',
    section: 'section', route: 'route', driver: 'driver',
    driver_ext: 'driver_ext', signal: 'signal', signal_type: 'signal_type',
    rssi_dbm: 'rssi_dbm'
  };

  const HEAD_CN = {
    seq: '序号', time: '时间', uptime_s: '开机秒', train: '车次',
    speed_kmh: '速度', km_post: '公里标', model: '车型',
    loco_number: '机车号', cars: '辆数', weight_t: '重量',
    length_m: '换长', station: '站号', station_ext: '站序',
    section: '区段号', route: '实际线路', driver: '司机号',
    driver_ext: '副司机号', signal: '信号机', signal_type: '信号类型',
    rssi_dbm: '信号强度'
  };

  // Initial value 0x5A, polynomial 0x31 (MSB first) — App/app/tnc_log.c.
  function crc8(bytes) {
    let crc = 0x5A;
    for (let i = 0; i < bytes.length; i++) {
      crc ^= bytes[i] & 0xFF;
      for (let bit = 0; bit < 8; bit++) {
        crc = (crc & 0x80) ? ((crc << 1) ^ 0x31) & 0xFF : (crc << 1) & 0xFF;
      }
    }
    return crc;
  }

  function crc16(bytes, count) {
    let crc = 0;
    for (let i = 0; i < count; i++) {
      crc ^= (bytes[i] & 0xFF) << 8;
      for (let bit = 0; bit < 8; bit++) {
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
      }
    }
    return crc;
  }

  function le16(b, o) {
    return b[o] | (b[o + 1] << 8);
  }

  function le24(b, o) {
    return b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
  }

  function asciiField(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      const c = bytes[i];
      if (c === 0 || c === EMPTY_BYTE || c === 0x20) continue;
      out += (c >= 0x20 && c < 0x7F) ? String.fromCharCode(c) : '.';
    }
    return out;
  }

  function formatWallTime(wall) {
    if (wall === WALL_NONE) return '';
    if (wall & WALL_HM) {
      const md = wall & 0xFFFF;
      if (md >= 1440) return '';
      const hh = String(Math.floor(md / 60)).padStart(2, '0');
      const mm = String(md % 60).padStart(2, '0');
      return `---- -- -- ${hh}:${mm}`;
    }
    return LBJ && LBJ.formatWallTime ? LBJ.formatWallTime(wall) : '';
  }

  // Parse one 45-byte TDCS/TNC frame. Returns null when the frame is not valid.
  function parseFrame(f) {
    if (!f || f.length < FRAME_BYTES) return null;
    if (f[0] !== 0x0C || f[1] !== 43 || f[10] !== 32) return null;
    if (f[3] !== 0x3F || f[4] !== 0x1F) return null;
    const test = f[7] === 0xFF && f[8] === 0xFF && f[9] === 0xFF;
    if (!test && (f[7] !== 0x1F || f[8] !== 0x8C || f[9] !== 0x30)) return null;
    if ((f[1] + 2) !== (f[10] + 13)) return null;
    const rx = (f[43] << 8) | f[44];
    const ok = crc16(f, FRAME_BYTES - 2) === rx;
    if (!ok) return null;

    const p = 11;
    const cls = asciiField(f.subarray(p + 3, p + 7));
    const trainNo = le24(f, p + 7);
    const locoType = f[p + 10];
    const locoExt = f[p + 11];
    const locoNo = le16(f, p + 12);
    const kmRaw = le24(f, p + 14);
    const kmTest = kmRaw === 9999888 || kmRaw === 8888888;
    const kmValid = (kmRaw & 0x3FFFFF) <= 999999 && !kmTest;
    const kmAbs = kmRaw & 0x3FFFFF;
    const kmNeg = (kmRaw & 0x800000) ? 1 : 0;
    const kmInc = (kmRaw & 0x400000) ? 1 : 0;
    const speed = le24(f, p + 17) & 0x3FF;
    const weight = le16(f, p + 20);
    const length10 = le16(f, p + 22);
    const cars = f[p + 24];
    const station = f[p + 25];
    const stationExt = f[p + 26];
    const section = f[p + 27];
    const route = f[p + 28];
    const driver = le16(f, p + 29);
    const driverExt = f[p + 31];
    const sig = f[p] & 0x0F;
    const sigType = f[p + 1] & 0x07;

    const kmText = kmValid
      ? `${kmNeg ? '-' : ''}K${Math.floor(kmAbs / 1000)}+${String(kmAbs % 1000).padStart(3, '0')}${kmInc ? '^' : 'v'}`
      : '';
    const train = trainNo <= 9999999
      ? `${cls}${String(trainNo)}`
      : cls;

    return {
      train,
      speed_kmh: speed,
      km_post: kmText,
      model: MODEL[locoType] !== undefined ? MODEL[locoType] : String(locoType),
      loco_number: locoNo,
      cars,
      weight_t: weight,
      length_m: (length10 * 11 / 10).toFixed(1),
      station,
      station_ext: stationExt,
      section,
      route,
      driver,
      driver_ext: driverExt,
      signal: SIG_NAMES[sig] || String(sig),
      signal_type: SIG_TYPE_NAMES[sigType] || String(sigType),
      rssi_dbm: 0,
      test: test || kmTest
    };
  }

  // One 64-byte record -> row object, or null when not committed / CRC-valid.
  function parseRecord(rec) {
    if (!rec || rec.length !== REC_SIZE) return null;
    if (rec[63] !== COMMIT) return null;
    if (rec[62] !== crc8(rec.subarray(0, 62))) return null;

    const view = new DataView(rec.buffer, rec.byteOffset, rec.byteLength);
    const seq = view.getUint16(0, true);
    const sec = view.getUint16(2, true);
    const wall = view.getUint32(4, true);
    const rssi = view.getInt16(53, true);
    const frame = rec.subarray(8, 8 + FRAME_BYTES);
    const parsed = parseFrame(frame) || {};
    const time = formatWallTime(wall);

    const row = {
      seq,
      time,
      uptime_s: wall === WALL_NONE ? sec : '',
      rssi_dbm: rssi
    };
    for (const column of COLUMNS) {
      if (!(column in row)) row[column] = parsed[column] !== undefined ? parsed[column] : '';
    }
    return row;
  }

  // Whole 16 KiB zone -> { rows, slots, valid, unwritten, badCrc }.
  function parseLog(image) {
    if (!image) throw new Error('TNC log image is empty');
    if (image.length !== LOG_SIZE) {
      throw new Error(`Unexpected TNC log size ${image.length} (expected ${LOG_SIZE})`);
    }

    const rows = [];
    let unwritten = 0;
    let badCrc = 0;
    for (let off = 0; off < LOG_SIZE; off += REC_SIZE) {
      const rec = image.subarray(off, off + REC_SIZE);
      if (rec[63] !== COMMIT) {
        unwritten++;
        continue;
      }
      const parsed = parseRecord(rec);
      if (parsed === null) {
        badCrc++;
        continue;
      }
      rows.push(parsed);
    }
    rows.sort((a, b) => a.seq - b.seq);
    return { rows, slots: REC_COUNT, valid: rows.length, unwritten, badCrc };
  }

  function csvCell(value) {
    const text = String(value === null || value === undefined ? '' : value);
    const timeOnly = /^---- -- -- \d{2}:\d{2}$/.test(text);
    const safe = (!timeOnly && /^[=+\-@\t\r]/.test(text)) ? `'${text}` : text;
    return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  }

  function rowsToCsv(rows, options) {
    const settings = Object.assign({ chinese: false }, options);
    const head = settings.chinese ? HEAD_CN : HEAD_EN;
    const lines = [COLUMNS.map(column => csvCell(head[column])).join(',')];
    Array.from(rows)
      .slice()
      .sort((a, b) => a.seq - b.seq)
      .forEach(row => {
        lines.push(COLUMNS.map(column => csvCell(row[column])).join(','));
      });
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  return {
    LOG_BASE,
    LOG_SECTORS,
    SECTOR_SIZE,
    LOG_SIZE,
    REC_SIZE,
    REC_COUNT,
    FRAME_BYTES,
    COMMIT,
    WALL_NONE,
    WALL_HM,
    SIG_NAMES,
    SIG_TYPE_NAMES,
    COLUMNS,
    HEAD_EN,
    HEAD_CN,
    crc8,
    crc16,
    formatWallTime,
    parseFrame,
    parseRecord,
    parseLog,
    rowsToCsv
  };
});
