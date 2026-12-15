// Channel-record codec for the LBJ/TDCS firmware's external flash.
//
// Layout (App/settings.c, App/radio.c):
//   0x000000 + n*16  16-byte channel record
//   0x004000 + n*16  10-byte GB2312 name (6 bytes padding)
//   0x008000 + n*2   2-byte attribute word
//
// The record is the same one SETTINGS_SaveChannel() writes:
//   u32 rxFreq @0, u32 txOffset @4, rxCode @8, txCode @9,
//   (txCodeType<<4)|rxCodeType @10, (modulation<<4)|direction @11,
//   flags @12, (pttId<<1)|dtmf @13, step @14, scrambling @15.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.UVTOOLS_CHANNEL_FORMAT = api;
  root.RailChannelFormat = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const CHANNEL_COUNT = 1024;
  const RECORD_BASE = 0x000000;
  const NAME_BASE = 0x004000;
  const ATTR_BASE = 0x008000;
  const RECORD_SIZE = 16;
  const NAME_SIZE = 10;
  const NAME_BLOCK = 16;
  const ATTR_SIZE = 2;

  // Values match the firmware's MODULATION_* enum for the published LBJRadio
  // builds (BYP/RAW + LBJ + TDCS/KLW, no TCC).
  const MODULATIONS = [
    { value: 0, label: 'FM' },
    { value: 1, label: 'AM' },
    { value: 2, label: 'USB' },
    { value: 3, label: 'BYP' },
    { value: 4, label: 'RAW' },
    { value: 5, label: 'LBJ' },
    { value: 6, label: 'TDC' },
    { value: 7, label: 'KLW' }
  ];
  const MODULATION_LABELS = MODULATIONS.reduce((map, item) => {
    map[item.value] = item.label;
    return map;
  }, {});

  // gStepFrequencyTable order, kept identical to the firmware.
  const STEP_NAMES = [
    '2.5k', '5k', '6.25k', '10k', '12.5k', '25k', '8.33k', '0.01k',
    '0.05k', '0.1k', '0.25k', '0.5k', '1k', '1.25k', '9k', '15k',
    '20k', '30k', '50k', '100k', '125k', '200k', '250k', '500k'
  ];

  const POWER_NAMES = ['USER', 'LOW 1', 'LOW 2', 'LOW 3', 'LOW 4', 'LOW 5', 'MID', 'HIGH'];
  const DIRECTIONS = ['OFF', '+', '-'];
  const TONE_TYPES = ['OFF', 'CTCSS', 'DCS', 'DCS-R'];

  const CTCSS_VALS = [
    670, 693, 719, 744, 770, 797, 825, 854, 885, 915, 948, 974, 1000, 1035,
    1072, 1109, 1148, 1188, 1230, 1273, 1318, 1365, 1413, 1462, 1514, 1567,
    1598, 1622, 1655, 1679, 1713, 1738, 1773, 1799, 1835, 1862, 1899, 1928,
    1966, 1995, 2035, 2065, 2107, 2181, 2257, 2291, 2336, 2418, 2503, 2541
  ];

  const DCS_VALS = [
    0x0013, 0x0015, 0x0016, 0x0019, 0x001a, 0x001e, 0x0023, 0x0027, 0x0029,
    0x002b, 0x002c, 0x0035, 0x0039, 0x003a, 0x003b, 0x003c, 0x004c, 0x004d,
    0x004e, 0x0052, 0x0055, 0x0059, 0x005a, 0x005c, 0x0063, 0x0065, 0x006a,
    0x006d, 0x006e, 0x0072, 0x0075, 0x007a, 0x007c, 0x0085, 0x008a, 0x0093,
    0x0095, 0x0096, 0x00a3, 0x00a4, 0x00a5, 0x00a6, 0x00a9, 0x00aa, 0x00ad,
    0x00b1, 0x00b3, 0x00b5, 0x00b6, 0x00b9, 0x00bc, 0x00c6, 0x00c9, 0x00cd,
    0x00d5, 0x00d9, 0x00da, 0x00e3, 0x00e6, 0x00e9, 0x00ee, 0x00f4, 0x00f5,
    0x00f9, 0x0109, 0x010a, 0x010b, 0x0113, 0x0119, 0x011a, 0x0125, 0x0126,
    0x012a, 0x012c, 0x012d, 0x0132, 0x0134, 0x0135, 0x0136, 0x0143, 0x0146,
    0x014e, 0x0153, 0x0156, 0x015a, 0x0166, 0x0175, 0x0186, 0x018a, 0x0194,
    0x0197, 0x0199, 0x019a, 0x01ac, 0x01b2, 0x01b4, 0x01c3, 0x01ca, 0x01d3,
    0x01d9, 0x01da, 0x01dc, 0x01e3, 0x01ec
  ];

  // Same order as FREQUENCY_GetBand(): BAND1_50MHz (0) .. BAND7_470MHz (6).
  function bandFromFrequency(freq) {
    if (freq >= 47000000) return 6;
    if (freq >= 40000000) return 5;
    if (freq >= 35000000) return 4;
    if (freq >= 17400000) return 3;
    if (freq >= 13700000) return 2;
    if (freq >= 10800000) return 1;
    return 0;
  }

  // A channel is only usable when the firmware would accept it:
  // RADIO_CheckValidChannel() rejects an empty slot by its attribute word
  // (band 7).  Checking the frequency alone used to expose the pre-v5
  // calibration block at 0x1E00..0x1F8F (channels 481..505) as channels.
  function isValid(channel) {
    return channel.rxFreq !== 0 && channel.rxFreq !== 0xFFFFFFFF
      && channel.band <= 6;
  }

  function formatFrequency(freq) {
    if (freq === 0 || freq === 0xFFFFFFFF) return '-';
    return (freq / 100000).toFixed(5);
  }

  function parseFrequency(text) {
    const value = Math.round(parseFloat(String(text).replace(',', '.')) * 100000);
    if (!Number.isFinite(value) || value < 1800000 || value > 130000000) return null;
    return value;
  }

  function parseRecord(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    // An erased MR slot is all 0xFF.  The firmware does not decode the flag
    // bytes bit by bit in that case: RADIO_ConfigureChannel() and
    // SETTINGS_FetchChannelScanDisplayInfo() turn 0xFF into their defaults
    // (frequency reverse off, wide, LOW 1, BCL off, TX lock on, no DTMF).
    // Decoding 0xFF literally used to tick "frequency reverse" on a brand-new
    // channel, and saving that bit made the radio swap RX and TX.
    const flags = bytes[12];
    const toneFlags = bytes[13];
    const erasedFlags = flags === 0xFF;
    const erasedToneFlags = toneFlags === 0xFF;

    // Same clamps as RADIO_ConfigureChannel(): an out-of-range mode falls back
    // to FM, a bad direction to OFF and a bad step to 12.5 kHz.
    let modulation = bytes[11] >> 4;
    if (modulation >= MODULATIONS.length) modulation = 0;
    let direction = bytes[11] & 0x0F;
    if (direction > 2) direction = 0;
    let stepSetting = bytes[14];
    if (stepSetting >= STEP_NAMES.length) stepSetting = 4;

    return {
      rxFreq: view.getUint32(0, true),
      txOffset: view.getUint32(4, true),
      rxCode: bytes[8],
      txCode: bytes[9],
      rxCodeType: bytes[10] & 0x0F,
      txCodeType: bytes[10] >> 4,
      modulation,
      direction,
      freqReverse: erasedFlags ? false : !!(flags & 1),
      bandwidth: erasedFlags ? 0 : (flags >> 1) & 1,
      outputPower: erasedFlags ? 1 : (flags >> 2) & 7,
      bcl: erasedFlags ? false : !!(flags & 0x20),
      txLock: erasedFlags ? true : !!(flags & 0x40),
      dtmfDecode: erasedToneFlags ? false : !!(toneFlags & 1),
      pttIdMode: erasedToneFlags ? 0 : (toneFlags >> 1) & 7,
      stepSetting,
      scrambling: bytes[15]
    };
  }

  function buildRecord(channel) {
    const bytes = new Uint8Array(RECORD_SIZE);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, channel.rxFreq >>> 0, true);
    view.setUint32(4, channel.txOffset >>> 0, true);
    bytes[8] = channel.rxCode & 0xFF;
    bytes[9] = channel.txCode & 0xFF;
    bytes[10] = ((channel.txCodeType & 0x0F) << 4) | (channel.rxCodeType & 0x0F);
    bytes[11] = ((channel.modulation & 0x0F) << 4) | (channel.direction & 0x0F);
    bytes[12] = (channel.txLock ? 0x40 : 0)
      | (channel.bcl ? 0x20 : 0)
      | ((channel.outputPower & 7) << 2)
      | ((channel.bandwidth & 1) << 1)
      | (channel.freqReverse ? 1 : 0);
    bytes[13] = ((channel.pttIdMode & 7) << 1) | (channel.dtmfDecode ? 1 : 0);
    bytes[14] = channel.stepSetting & 0xFF;
    bytes[15] = channel.scrambling & 0xFF;
    return bytes;
  }

  function parseAttributes(bytes) {
    const value = bytes[0] | (bytes[1] << 8);
    return {
      band: value & 7,
      compander: (value >> 3) & 3,
      exclude: (value >> 7) & 1,
      scanlist: (value >> 8) & 0xFF
    };
  }

  function buildAttributeWord(channel, existing) {
    const band = bandFromFrequency(channel.rxFreq);
    const compander = channel.compander ?? ((existing >> 3) & 3);
    const exclude = channel.exclude ?? ((existing >> 7) & 1);
    const scanlist = channel.scanlist ?? ((existing >> 8) & 0xFF);
    return (band & 7)
      | ((compander & 3) << 3)
      | ((exclude & 1) << 7)
      | ((scanlist & 0xFF) << 8);
  }

  function decodeName(bytes) {
    let end = bytes.length;
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0) { end = i; break; }
    }
    try {
      return new TextDecoder('gbk').decode(bytes.subarray(0, end)).trimEnd();
    } catch (error) {
      return '';
    }
  }

  let gbkMap = null;

  // The browser can decode GBK but cannot encode it. Build a reverse map once
  // from TextDecoder('gbk'), restricted to the GB2312 range the firmware's
  // SETTINGS_FetchChannelName() understands (lead A1..F7, trail A1..FE).
  function getGbkMap() {
    if (gbkMap) return gbkMap;
    const decoder = new TextDecoder('gbk');
    const map = new Map();
    for (let lead = 0xA1; lead <= 0xF7; lead++) {
      for (let trail = 0xA1; trail <= 0xFE; trail++) {
        const text = decoder.decode(Uint8Array.of(lead, trail));
        if (text.length === 1 && text !== '\uFFFD' && !map.has(text)) {
          map.set(text, [lead, trail]);
        }
      }
    }
    gbkMap = map;
    return map;
  }

  function encodeName(text) {
    const value = String(text ?? '');
    const map = getGbkMap();
    const out = [];
    for (const character of value) {
      const code = character.codePointAt(0);
      if (code < 0x80) {
        if (code < 0x20 || code === 0x7F) throw new Error('control');
        out.push(code);
        continue;
      }
      const bytes = map.get(character);
      if (!bytes) throw new Error(`unsupported:${character}`);
      out.push(bytes[0], bytes[1]);
    }
    if (out.length > NAME_SIZE) throw new Error('too-long');
    const result = new Uint8Array(NAME_BLOCK);
    result.set(out);
    return result;
  }

  function parseChannel(index, recordBytes, nameBytes, attrBytes) {
    const channel = Object.assign({ num: index }, parseRecord(recordBytes));
    const attributes = parseAttributes(attrBytes);
    channel.name = decodeName(nameBytes.subarray(0, NAME_SIZE));
    channel._nameBytes = new Uint8Array(nameBytes.subarray(0, NAME_BLOCK));
    channel.band = attributes.band;
    channel.compander = attributes.compander;
    channel.exclude = attributes.exclude;
    channel.scanlist = attributes.scanlist;
    channel._modified = false;
    return channel;
  }

  function toneLabel(type, code) {
    if (type === 0 || code >= 0xFF) return '-';
    if (type === 1 && code < CTCSS_VALS.length) return (CTCSS_VALS[code] / 10).toFixed(1) + 'Hz';
    if (type >= 2 && code < DCS_VALS.length) return 'D' + DCS_VALS[code].toString(8).padStart(3, '0');
    return '?';
  }

  /* ---- UV-K5 / K6 V1 (200 channels, ASCII names, 1-byte attributes) ---- */
  const K5_CHANNEL_COUNT = 200;
  const K5_RECORD_BASE = 0x000000;
  const K5_NAME_BASE = 0x0F50;
  const K5_ATTR_BASE = 0x0D60;
  const K5_MODULATIONS = [
    { value: 0, label: 'FM' },
    { value: 1, label: 'AM' },
    { value: 2, label: 'USB' },
    { value: 3, label: 'TDC' },
    { value: 4, label: 'LBJ' }
  ];

  function parseK5Attributes(bytes) {
    const value = bytes[0];
    return {
      band: value & 7,
      compander: (value >> 3) & 3,
      scanlist1: (value >> 5) & 1,
      scanlist2: (value >> 6) & 1,
      scanlist3: (value >> 7) & 1
    };
  }

  function buildK5AttributeByte(channel, existing) {
    const band = bandFromFrequency(channel.rxFreq);
    const compander = channel.compander ?? ((existing >> 3) & 3);
    return (band & 7)
      | ((compander & 3) << 3)
      | (((channel.scanlist1 ?? ((existing >> 5) & 1)) & 1) << 5)
      | (((channel.scanlist2 ?? ((existing >> 6) & 1)) & 1) << 6)
      | (((channel.scanlist3 ?? ((existing >> 7) & 1)) & 1) << 7);
  }

  function decodeK5Name(bytes) {
    let out = '';
    for (let i = 0; i < NAME_SIZE; i++) {
      const c = bytes[i];
      if (!c) break;
      if (c < 0x20 || c > 0x7E) break;
      out += String.fromCharCode(c);
    }
    return out.trimEnd();
  }

  function encodeK5Name(text) {
    const value = String(text ?? '');
    const out = [];
    for (const character of value) {
      const code = character.codePointAt(0);
      if (code < 0x20 || code > 0x7E) throw new Error(`unsupported:${character}`);
      out.push(code);
    }
    if (out.length > NAME_SIZE) throw new Error('too-long');
    const result = new Uint8Array(NAME_BLOCK);
    result.set(out);
    return result;
  }

  function parseK5Channel(index, recordBytes, nameBytes, attrBytes) {
    const channel = Object.assign({ num: index }, parseRecord(recordBytes));
    const attributes = parseK5Attributes(attrBytes);
    channel.name = decodeK5Name(nameBytes.subarray(0, NAME_SIZE));
    channel._nameBytes = new Uint8Array(nameBytes.subarray(0, NAME_BLOCK));
    Object.assign(channel, attributes);
    channel._modified = false;
    return channel;
  }

  function modelK1(edition) {
    const modulations = edition === 'lbj' ? MODULATIONS : MODULATIONS.slice(0, 7);
    return {
      id: 'k1',
      count: CHANNEL_COUNT,
      recordBase: RECORD_BASE,
      nameBase: NAME_BASE,
      attrBase: ATTR_BASE,
      recordSize: RECORD_SIZE,
      nameBlock: NAME_BLOCK,
      attrSize: ATTR_SIZE,
      modulations,
      modulationLabels: modulations.reduce((m, x) => { m[x.value] = x.label; return m; }, {}),
      powerNames: POWER_NAMES,
      stepNames: STEP_NAMES,
      directions: DIRECTIONS,
      toneTypes: TONE_TYPES,
      ctcss: CTCSS_VALS,
      dcs: DCS_VALS,
      isValid,
      parseChannel,
      parseRecord,
      buildRecord,
      buildAttributeWord,
      parseAttributes,
      decodeName,
      encodeName,
      toneLabel
    };
  }

  function modelK5() {
    return {
      id: 'k5',
      count: K5_CHANNEL_COUNT,
      recordBase: K5_RECORD_BASE,
      nameBase: K5_NAME_BASE,
      attrBase: K5_ATTR_BASE,
      recordSize: RECORD_SIZE,
      nameBlock: NAME_BLOCK,
      attrSize: 1,
      modulations: K5_MODULATIONS,
      modulationLabels: K5_MODULATIONS.reduce((m, x) => { m[x.value] = x.label; return m; }, {}),
      powerNames: POWER_NAMES,
      stepNames: STEP_NAMES,
      directions: DIRECTIONS,
      toneTypes: TONE_TYPES,
      ctcss: CTCSS_VALS,
      dcs: DCS_VALS,
      isValid(channel) {
        return channel.rxFreq !== 0 && channel.rxFreq !== 0xFFFFFFFF && channel.band <= 6;
      },
      parseChannel: parseK5Channel,
      parseRecord,
      buildRecord,
      buildAttributeWord: buildK5AttributeByte,
      parseAttributes: parseK5Attributes,
      decodeName: decodeK5Name,
      encodeName: encodeK5Name,
      toneLabel
    };
  }

  function getModel(id, edition) {
    return id === 'k5' ? modelK5() : modelK1(edition);
  }

  return {
    CHANNEL_COUNT,
    RECORD_BASE,
    NAME_BASE,
    ATTR_BASE,
    RECORD_SIZE,
    NAME_SIZE,
    NAME_BLOCK,
    ATTR_SIZE,
    MODULATIONS,
    MODULATION_LABELS,
    STEP_NAMES,
    POWER_NAMES,
    DIRECTIONS,
    TONE_TYPES,
    CTCSS_VALS,
    DCS_VALS,
    bandFromFrequency,
    isValid,
    formatFrequency,
    parseFrequency,
    parseRecord,
    buildRecord,
    parseAttributes,
    buildAttributeWord,
    decodeName,
    encodeName,
    parseChannel,
    toneLabel,
    getModel
  };
});
