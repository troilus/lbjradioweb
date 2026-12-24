/* Radio settings + memory-channel editor for the offline RAIL TNC page.
 *
 * Everything here talks to the resident firmware over the VCP channel:
 *   0x0514 handshake (session timestamp)
 *   0x051B/0x051D  EEPROM read/write
 *   0x0738/0x073A/0x073C  physical external-flash read/erase/write (LBJ position)
 *
 * Bytes are only written when the operator presses the page's write button.
 * A reboot is needed afterwards because the firmware loads settings/channels
 * once at boot.
 */
(function (global) {
  'use strict';

  const $ = (id) => document.getElementById(id);
  let host = null;
  let version = '';
  let modelId = '';
  let edition = '';
  let tab = 'settings';

  let settingsMem = null;
  let settingsItems = [];
  let settingsLoaded = false;
  let settingsDirty = new Set();
  let settingsBusy = false;

  let chanModel = null;
  let channels = [];
  let chanLoaded = false;
  let chanDirty = new Set();
  let chanBusy = false;
  let editIndex = -1;

  let posSector = null;          /* Uint8Array(4096) or null */
  let posDirty = false;
  let posPrimary = 0xFF;
  let posSlots = [];

  /* ====================================================================== */
  /* small DOM helpers                                                       */
  /* ====================================================================== */

  function el(tag, attrs, text) {
    const node = document.createElement(tag);
    if (attrs) for (const k of Object.keys(attrs)) {
      if (k === 'class') node.className = attrs[k];
      else if (k === 'text') node.textContent = attrs[k];
      else node.setAttribute(k, attrs[k]);
    }
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function note(text, kind) {
    const status = $('rs-status');
    if (status) {
      status.textContent = text;
      status.className = 'rs-status' + (kind ? ' ' + kind : '');
    }
    if (host && host.note) host.note(text);
  }

  function chanNote(text, kind) {
    const status = $('rs-ch-status');
    if (status) {
      status.textContent = text;
      status.className = 'rs-status' + (kind ? ' ' + kind : '');
    }
  }

  function detectModel(ver) {
    const v = String(ver || '').trim();
    if (/^K5LBJ\b/i.test(v) || /\bK5LBJ\b/i.test(v)) return 'k5';
    if (/^LBJRADIO\b/i.test(v)) return 'k1';
    if (/^BD8CKF\b/i.test(v) || /^EGZUMER\+BD8CKF\b/i.test(v) ||
        /(^|\s)Fusion(\s|$)/i.test(v)) return 'k1';
    if (/^F4HWN\b/i.test(v)) return 'k10';
    return 'unknown';
  }

  function detectEdition(ver) {
    return /^LBJRADIO\b/i.test(String(ver || '').trim()) ? 'lbj' : 'fusion';
  }

  function modelName() {
    if (modelId === 'k1') return edition === 'lbj' ? 'K1 LBJRadio' : 'K1 Fusion';
    if (modelId === 'k5') return '老 K5 / K6 V1';
    if (modelId === 'k10') return 'K10（暂不支持设置）';
    return '未知机型';
  }

  /* ====================================================================== */
  /* EEPROM memory image                                                     */
  /* ====================================================================== */

  class Mem {
    constructor() {
      this.parts = [];
    }
    add(base, bytes) {
      const part = { base, bytes: new Uint8Array(bytes), dirty: false };
      this.parts.push(part);
      return part;
    }
    part(addr) {
      for (const p of this.parts) {
        if (addr >= p.base && addr < p.base + p.bytes.length) return p;
      }
      return null;
    }
    u8(addr) {
      const p = this.part(addr);
      return p ? p.bytes[addr - p.base] : 0xFF;
    }
    setU8(addr, value, mask, shift) {
      const p = this.part(addr);
      if (!p) return;
      const i = addr - p.base;
      const m = (mask === undefined) ? 0xFF : mask;
      const s = shift || 0;
      p.bytes[i] = (p.bytes[i] & ~m) | ((value << s) & m);
      p.dirty = true;
    }
    u16(addr) {
      return this.u8(addr) | (this.u8(addr + 1) << 8);
    }
    setU16(addr, value) {
      this.setU8(addr, value & 0xFF);
      this.setU8(addr + 1, (value >> 8) & 0xFF);
    }
    dirtyParts() {
      return this.parts.filter((p) => p.dirty);
    }
    clearDirty() {
      for (const p of this.parts) p.dirty = false;
    }
  }

  /* ====================================================================== */
  /* item helpers                                                            */
  /* ====================================================================== */

  function opt(value, cn, en) { return { value, cn, en }; }

  /* A select option whose label is already the radio's own display text. */
  function rawOpt(value, label) { return opt(value, label, ''); }

  function optionLabel(o) {
    return (o.en && o.en !== o.cn) ? (o.cn + ' / ' + o.en) : o.cn;
  }

  function fmtMMSS(totalSec) {
    const s = Math.max(0, Number(totalSec) | 0);
    return String(Math.floor(s / 60)).padStart(2, '0') + 'm:' +
      String(s % 60).padStart(2, '0') + 's';
  }

  /* Firmware prints DEDGAN as tenths of a dB: (value - 114) / 2 dB. */
  function fmtSignedTenths(tenths) {
    const neg = tenths < 0;
    const a = Math.abs(tenths | 0);
    return (neg ? '-' : '+') + String(Math.floor(a / 10)).padStart(2, '0') +
      '.' + String(a % 10);
  }

  function rangeOptions(min, max, labelFn) {
    const out = [];
    for (let v = min; v <= max; v++) out.push(rawOpt(v, labelFn(v)));
    return out;
  }

  function channelOptions(max, zeroLabel) {
    const out = [];
    if (zeroLabel !== undefined) out.push(rawOpt(0, zeroLabel));
    for (let n = 1; n <= max; n++) out.push(rawOpt(n, 'M' + n));
    return out;
  }

  function k1MicLabel(index) {
    const table = [3, 8, 16, 24, 32, 40, 48, 56, 63];
    const mic = table[index] !== undefined ? table[index] : table[4];
    return '+' + Math.floor(mic / 2) + '.' + ((mic % 2) * 5) + 'dB';
  }

  function k5MicLabel(index) {
    const table = [3, 8, 16, 24, 31];
    const mic = table[index] !== undefined ? table[index] : table[4];
    return '+' + Math.floor(mic / 2) + '.' + (mic % 2) + 'dB';
  }

  function enumItem(id, cn, en, addr, mask, shift, options, group, noteText) {
    return {
      id, cn, en, group, note: noteText, kind: 'enum', addr, mask, shift, options,
      get(mem) { return (mem.u8(addr) & mask) >> shift; },
      set(mem, value) { mem.setU8(addr, value, mask, shift); }
    };
  }

  function boolItem(id, cn, en, addr, mask, shift, group, noteText) {
    return enumItem(id, cn, en, addr, mask, shift,
      [opt(0, '关', 'OFF'), opt(1, '开', 'ON')], group, noteText);
  }

  function rangeItem(id, cn, en, addr, min, max, group, noteText, mask, shift) {
    return {
      id, cn, en, group, note: noteText, kind: 'range', addr, min, max,
      mask: (mask === undefined) ? 0xFF : mask,
      shift: shift || 0,
      get(mem) { return (mem.u8(addr) & this.mask) >> this.shift; },
      set(mem, value) {
        const v = Math.max(this.min, Math.min(this.max, Number(value) | 0));
        mem.setU8(this.addr, v, this.mask, this.shift);
      }
    };
  }

  function customItem(id, cn, en, group, noteText, get, set, options, extra) {
    const item = {
      id, cn, en, group, note: noteText,
      kind: options ? 'enum' : 'custom', get, set
    };
    if (options) item.options = options;
    if (extra) Object.assign(item, extra);
    return item;
  }

  /* ====================================================================== */
  /* K1 settings                                                             */
  /* ====================================================================== */

  function k1Actions() {
    const base = [
      [0, '无', 'NONE'], [1, '手电', 'FLASHLIGHT'], [2, '功率', 'POWER'],
      [3, '监听', 'MONITOR'], [4, '扫描', 'SCAN'], [7, 'FM 收音机', 'FM RADIO'],
      [9, '锁键盘', 'LOCK KEYPAD'], [10, 'VFO A/B', 'VFO A/B'],
      [11, 'VFO/信道', 'VFO/MEM'], [12, '模式', 'MODE'],
      [14, '接收模式', 'RX MODE'], [15, '仅主信道', 'MAIN ONLY'],
      [16, 'PTT', 'PTT'], [17, '宽/窄', 'WIDE/NARROW'],
      [19, '静音', 'MUTE'],
      [21, '提示音呼叫', 'TONE CALL'], [22, 'LBJ 窗口', 'LBJMSG'],
      [23, 'TDCS 窗口', 'TDCMSG'], [24, '消息窗口', 'MSGBOX']
    ];
    if (edition === 'fusion') {
      base.splice(8, 0, [8, '1750Hz', '1750Hz']);
    } else {
      base.push([25, 'KLW 窗口', 'KLWMSG']);
    }
    return base.map((a) => opt(a[0], a[1], a[2]));
  }

  function k1PonMsg() {
    return edition === 'lbj'
      ? [opt(0, '全部', 'ALL'), opt(1, '声音', 'SOUND'), opt(2, '信息', 'MESSAGE'),
         opt(3, '电压', 'VOLTAGE'), opt(4, '无', 'NONE')]
      : [opt(0, '全部', 'ALL'), opt(1, '声音', 'SOUND'), opt(2, '信息', 'MESSAGE'),
         opt(3, '电压', 'VOLTAGE'), opt(4, '标志', 'LOGO'), opt(5, '无', 'NONE')];
  }

  function k1Roger() {
    return edition === 'lbj'
      ? [opt(0, '关', 'OFF'), opt(1, 'Roger', 'ROGER'), opt(2, '滴滴', 'DIDI')]
      : [opt(0, '关', 'OFF'), opt(1, 'Roger', 'ROGER'), opt(2, '滴滴', 'DIDI'),
         opt(3, 'APRS', 'APRS')];
  }

  function k1MonConfigured(m) {
    for (const addr of [0xA0F0, 0xA0F6]) {
      const w = m.u16(addr);
      if ((w & 0x8000) && (w & 0x7FFF) <= 1023) return true;
    }
    return false;
  }

  function k1RxMode(m) {
    const dual = m.u8(0xA00C);
    if (dual === 0) return 0;
    if (dual === 3 && k1MonConfigured(m)) return 2;
    return 1;
  }

  function k1SetRxMode(m, v) {
    const tx = m.u8(0xA0C3) & 1;
    if (Number(v) === 0) {
      m.setU8(0xA00C, 0); m.setU8(0xA00A, 0);
    } else if (Number(v) === 2) {
      const full = k1MonConfigured(m);
      m.setU8(0xA00C, full ? 3 : tx + 1);
      m.setU8(0xA00A, tx + 1);
    } else {
      m.setU8(0xA00C, tx + 1); m.setU8(0xA00A, tx + 1);
    }
  }

  function k1MonGet(addr) {
    return (m) => {
      const w = m.u16(addr);
      if (!(w & 0x8000)) return 0;
      const ch = w & 0x7FFF;
      return ch <= 1023 ? ch + 1 : 0;
    };
  }

  function k1MonSet(addr) {
    return (m, v) => {
      const n = Number(v) | 0;
      m.setU16(addr, n >= 1 && n <= 1024 ? (0x8000 | (n - 1)) : 0xFFFF);
    };
  }

  function k1Items() {
    const actions = k1Actions();
    const items = [];
    const add = (x) => items.push(x);

    add(rangeItem('sql', '静噪', 'Squelch', 0xA001, 0, 9, 'radio'));
    add(customItem('rxmode', '接收模式', 'RX Mode', 'radio',
      '全守需先设置 MON3/MON4（Fusion / LBJRadio-font）',
      k1RxMode, k1SetRxMode,
      [opt(0, '仅主信道', 'MAIN ONLY'), opt(1, '双守', 'MAIN TX DUAL RX'),
       opt(2, '全守', 'FULL WATCH')]));
    add(enumItem('tot', '发射超时', 'TxTOut', 0xA002, 0xFF, 0,
      rangeOptions(5, 179, (v) => fmtMMSS((v + 1) * 5)), 'radio'));
    add(enumItem('totalt', '发射超时提示', 'SetTOT', 0xA15E, 0xF0, 4,
      [opt(0, '关', 'OFF'), opt(1, '声音', 'SOUND'), opt(2, '可视', 'VISUAL'), opt(3, '全部', 'ALL')], 'radio'));
    add(enumItem('eotalt', '发射结束提示', 'SetEOT', 0xA15E, 0x0F, 0,
      [opt(0, '关', 'OFF'), opt(1, '声音', 'SOUND'), opt(2, '可视', 'VISUAL'), opt(3, '全部', 'ALL')], 'radio'));
    add(enumItem('keylock', '自动键盘锁', 'KeyLck', 0xA0AE, 0xFF, 0,
      rangeOptions(0, 40, (v) => v === 0 ? 'OFF' : fmtMMSS(v * 15)), 'keys'));
    add(enumItem('setlck', '锁键范围', 'SetLck', 0xA15D, 0x20, 5,
      [opt(0, '按键', 'KEYS'), opt(1, '按键+PTT', 'KEYS+PTT')], 'keys'));
    add(enumItem('setptt', '一键通模式', 'SetPTT', 0xA15F, 0x01, 0,
      [opt(0, 'Classic', 'CLASSIC'), opt(1, 'OnePush', 'ONEPUSH')], 'keys'));
    add(enumItem('mic', '麦克风增益', 'Mic', 0xA007, 0xFF, 0,
      rangeOptions(0, 8, k1MicLabel), 'audio'));
    add(enumItem('batsav', '省电模式', 'BatSav', 0xA00B, 0xFF, 0,
      rangeOptions(0, 5, (v) => v === 0 ? 'OFF' : '1:' + v), 'power'));
    add(enumItem('battxt', '电池显示', 'BatTxt', 0xA157, 0x0C, 2,
      [opt(0, '无', 'NONE'), opt(1, '电压', 'VOLTAGE'), opt(2, '百分比', 'PERCENT'), opt(3, '两者', 'BOTH')], 'display'));
    add(enumItem('battyp', '电池类型', 'BatTyp', 0xA0C4, 0xFF, 0,
      [opt(0, '1600mAh K5', '1600mAh K5'), opt(1, '2200mAh K5', '2200mAh K5'),
       opt(2, '3500mAh K5', '3500mAh K5'), opt(3, '1400mAh K1', '1400mAh K1'),
       opt(4, '2500mAh K1', '2500mAh K1')], 'power'));
    add(enumItem('chdisp', '信道显示', 'ChDisp', 0xA009, 0xFF, 0,
      [opt(0, '频率', 'FREQ'), opt(1, '信道号', 'CHANNEL NUMBER'),
       opt(2, '名称', 'NAME'), opt(3, '名称+频率', 'NAME+FREQ')], 'display'));
    add(enumItem('ponmsg', '开机显示', 'POnMsg', 0xA0AF, 0xFF, 0, k1PonMsg(), 'display'));
    add(enumItem('bltime', '背光时间', 'BLTime', 0xA00D, 0xFF, 0,
      rangeOptions(0, 61, (v) => v === 0 ? 'OFF' : (v === 61 ? 'ON' : fmtMMSS(v * 5))), 'display'));
    add(enumItem('bltxrx', '收发背光', 'BLTxRx', 0xA157, 0xC0, 6,
      [opt(0, '关', 'OFF'), opt(1, '发射', 'TX'), opt(2, '接收', 'RX'), opt(3, '收发', 'TX/RX')], 'display'));
    add(rangeItem('blmin', '屏幕亮度最低', 'BLMin', 0xA008, 0, 9, 'display', '0–9', 0xF0, 4));
    add(rangeItem('blmax', '屏幕亮度最高', 'BLMax', 0xA008, 1, 10, 'display', '1–10', 0x0F, 0));
    add(boolItem('beep', '按键音', 'Beep', 0xA0A8, 0x01, 0, 'audio'));
    add(rangeItem('setctr', '对比度', 'SetCtr', 0xA15D, 1, 15, 'display', '1–15', 0x0F, 0));
    add(enumItem('setpwr', '发射功率档', 'SetPwr', 0xA15F, 0xF0, 4,
      [opt(0, 'LOW 1', '<20mW'), opt(1, 'LOW 2', '125mW'), opt(2, 'LOW 3', '250mW'),
       opt(3, 'LOW 4', '500mW'), opt(4, 'LOW 5', '1W'), opt(5, 'MID', '2W'),
       opt(6, 'HIGH', '5W')], 'power'));
    add(enumItem('roger', '提示音', 'Roger', 0xA0C1, 0xFF, 0, k1Roger(), 'audio'));
    add(boolItem('ste', '尾音消除', 'STE', 0xA00E, 0x01, 0, 'audio'));
    add(enumItem('rpste', '中继尾音', 'RP STE', 0xA0C2, 0xFF, 0,
      rangeOptions(0, 10, (v) => v === 0 ? 'OFF' : v + '*100ms'), 'audio'));
    add(enumItem('setnav', '导航键', 'SetNav', 0xA004, 0x40, 6,
      [opt(0, '左右（UV-K1）', 'LEFT RIGHT UV-K1'),
       opt(1, '上下（UV-K5）', 'UP DOWN UV-K5')], 'keys'));
    add(enumItem('setvol', '音量/音频增益', 'SetVol', 0xB18E, 0xFF, 0,
      rangeOptions(0, 63, (v) => v === 0 ? 'OFF' : String(v).padStart(2, '0')), 'audio'));
    add(enumItem('dedgan', '解码增益', 'DEDGAN', 0xA158, 0xFF, 0,
      rangeOptions(0, 123, (v) => v === 0 ? 'OFF' : fmtSignedTenths(5 * (v - 114))), 'lbj'));
    add(customItem('batcal', '电池校准', 'BatCal', 'service', '1500–3500',
      (m) => m.u16(0xB146),
      (m, v) => m.setU16(0xB146, Math.max(1500, Math.min(3500, Number(v) | 0))),
      null, { min: 1500, max: 3500 }));
    add(customItem('onecall', '一键呼叫信道', '1 Call', 'scan', 'M1–M1024',
      (m) => (m.u16(0xA135) & 0x7FF) + 1,
      (m, v) => m.setU16(0xA135, Math.max(0, Math.min(1023, (Number(v) | 0) - 1))),
      channelOptions(1024)));

    /* side keys */
    add(enumItem('f1short', '侧键 1 短按', 'F1Shrt', 0xA0A9, 0xFF, 0, actions, 'keys'));
    add(enumItem('f1long', '侧键 1 长按', 'F1Long', 0xA0AA, 0xFF, 0, actions, 'keys'));
    add(enumItem('f2short', '侧键 2 短按', 'F2Shrt', 0xA0AB, 0xFF, 0, actions, 'keys'));
    add(enumItem('f2long', '侧键 2 长按', 'F2Long', 0xA0AC, 0xFF, 0, actions, 'keys'));
    add(enumItem('mlong', 'M 键长按', 'M Long', 0xA0A8, 0xFE, 1, actions, 'keys'));

    /* LBJ / TDCS */
    add(enumItem('lbjpop', 'LBJ 弹窗停留', 'LBJPOP', 0xA0C5, 0xFF, 0,
      [opt(0, '常驻', 'ON'), opt(1, '3s', '3s'), opt(2, '5s', '5s'), opt(3, '10s', '10s'), opt(4, '60s', '60s')], 'lbj'));
    add(boolItem('lbjlog', 'LBJ 日志', 'LBJLOG', 0xA0C6, 0xFF, 0, 'lbj'));
    add(enumItem('lbjnum', 'LBJ 号牌格式', 'LBJNUM', 0xA0C7, 0xFF, 0,
      [opt(0, '完整', 'FULL'), opt(1, '简略', 'SIMPLE')], 'lbj'));
    if (edition === 'lbj') {
      add(enumItem('lbjlang', '线路名/语言', 'LBJLANG', 0xA0F3, 0xFF, 0,
        [opt(0, '中文', 'CHN'), opt(1, 'English', 'ENG'), opt(2, 'English+线路名', 'ENLC')], 'lbj'));
    } else {
      add(enumItem('lbjrt', '线路名格式', 'LBJRT', 0xA0F3, 0xFF, 0,
        [opt(0, '中文', 'CHN'), opt(1, '拼音', 'PINYIN')], 'lbj'));
    }
    add(enumItem('lbjalt', 'LBJ 提示方式', 'LBJALT', 0xA0E9, 0x03, 0,
      [opt(0, '关', 'OFF'), opt(1, 'LED', 'LED'), opt(2, '声音', 'SOUND'), opt(3, '声音+LED', 'S+LED')], 'lbj'));
    add(boolItem('lbjmut', 'LBJ 解码静音', 'LBJMUT', 0xA0E9, 0x04, 2, 'lbj'));
    add(enumItem('tdcpop', 'TDCS 弹窗停留', 'TDCPOP', 0xA0F4, 0xFF, 0,
      [opt(0, '常驻', 'ON'), opt(1, '3s', '3s'), opt(2, '5s', '5s'), opt(3, '10s', '10s'), opt(4, '60s', '60s')], 'lbj'));
    add(enumItem('tdcalt', 'TDCS 提示方式', 'TDCALT', 0xA0EA, 0x03, 0,
      [opt(0, '关', 'OFF'), opt(1, 'LED', 'LED'), opt(2, '声音', 'SOUND'), opt(3, '声音+LED', 'S+LED')], 'lbj'));
    add(boolItem('tdcmut', 'TDCS 解码静音', 'TDCMUT', 0xA0EA, 0x04, 2, 'lbj'));
    if (edition === 'lbj') {
      add(enumItem('klwpop', 'KLW 弹窗停留', 'KLWPOP', 0xA0F5, 0xFF, 0,
        [opt(0, '常驻', 'ON'), opt(1, '3s', '3s'), opt(2, '5s', '5s'), opt(3, '10s', '10s'), opt(4, '60s', '60s')], 'lbj'));
      add(enumItem('klwalt', 'KLW 提示方式', 'KLWALT', 0xA0EB, 0x03, 0,
        [opt(0, '关', 'OFF'), opt(1, 'LED', 'LED'), opt(2, '声音', 'SOUND'), opt(3, '声音+LED', 'S+LED')], 'lbj'));
      add(boolItem('klwmut', 'KLW 解码静音', 'KLWMUT', 0xA0EB, 0x04, 2, 'lbj'));
    }
    add(customItem('mon3', '全守信道 3', 'MON3', 'lbj', 'M1–M1024，-- 为未设置',
      k1MonGet(0xA0F0), k1MonSet(0xA0F0), channelOptions(1024, '--')));
    add(customItem('mon4', '全守信道 4', 'MON4', 'lbj', 'M1–M1024，-- 为未设置',
      k1MonGet(0xA0F6), k1MonSet(0xA0F6), channelOptions(1024, '--')));
    return items;
  }

  /* ====================================================================== */
  /* K5 settings                                                             */
  /* ====================================================================== */

  function k5Actions() {
    return [
      opt(0, '无', 'NONE'), opt(2, '功率', 'POWER'), opt(3, '监听', 'MONITOR'),
      opt(4, '扫描', 'SCAN'), opt(9, '锁键盘', 'LOCK KEYPAD'),
      opt(10, 'VFO A/B', 'VFO A/B'), opt(11, 'VFO/信道', 'VFO/MEM'),
      opt(12, '模式', 'MODE'), opt(14, '接收模式', 'RX MODE'),
      opt(15, '仅主信道', 'MAIN ONLY'), opt(16, 'PTT', 'PTT'),
      opt(17, '宽/窄', 'WIDE/NARROW'), opt(19, '静音', 'MUTE')
    ];
  }

  function k5RxMode(m) {
    return (m.u8(0x0E7C) !== 0 || m.u8(0x0E7A) !== 0) ? 1 : 0;
  }

  function k5SetRxMode(m, v) {
    const tx = (m.u8(0x0EAB) & 1);
    m.setU8(0x0E7C, Number(v) ? tx + 1 : 0);
    m.setU8(0x0E7A, Number(v) ? tx + 1 : 0);
  }

  function k5Items() {
    const actions = k5Actions();
    const items = [];
    const add = (x) => items.push(x);
    const addHidden = (x) => { x.hidden = true; items.push(x); };
    add(rangeItem('sql', '静噪', 'Squelch', 0x0E71, 0, 9, 'radio'));
    add(customItem('rxmode', '接收模式', 'DWMode', 'radio', '',
      k5RxMode, k5SetRxMode,
      [opt(0, '仅主信道', 'MAIN ONLY'), opt(1, '双守', 'MAIN TX DUAL RX')]));
    addHidden(enumItem('tot', '发射超时', 'TxTOut', 0x0E72, 0xFF, 0,
      rangeOptions(5, 179, (v) => fmtMMSS((v + 1) * 5)), 'radio'));
    addHidden(enumItem('totalt', '发射超时提示', 'SetTOT', 0x1FF6, 0xF0, 4,
      [opt(0, '关', 'OFF'), opt(1, '声音', 'SOUND'), opt(2, '可视', 'VISUAL'), opt(3, '全部', 'ALL')], 'radio'));
    addHidden(enumItem('eotalt', '发射结束提示', 'SetEOT', 0x1FF6, 0x0F, 0,
      [opt(0, '关', 'OFF'), opt(1, '声音', 'SOUND'), opt(2, '可视', 'VISUAL'), opt(3, '全部', 'ALL')], 'radio'));
    addHidden(enumItem('keylock', '自动键盘锁', 'KeyLck', 0x0E96, 0xFF, 0,
      rangeOptions(0, 40, (v) => v === 0 ? 'OFF' : fmtMMSS(v * 15)), 'keys'));
    add(enumItem('setlck', '锁键范围', 'SetLck', 0x1FF5, 0x20, 5,
      [opt(0, '按键', 'KEYS'), opt(1, '按键+PTT', 'KEYS+PTT')], 'keys'));
    addHidden(enumItem('setptt', '一键通模式', 'SetPTT', 0x1FF7, 0x01, 0,
      [opt(0, 'Classic', 'CLASSIC'), opt(1, 'OnePush', 'ONEPUSH')], 'keys'));
    add(enumItem('mic', '麦克风增益', 'Mic', 0x0E77, 0xFF, 0,
      rangeOptions(0, 4, k5MicLabel), 'audio'));
    add(enumItem('batsav', '省电模式', 'BatSav', 0x0E7B, 0xFF, 0,
      rangeOptions(0, 5, (v) => v === 0 ? 'OFF' : '1:' + v), 'power'));
    add(enumItem('battxt', '电池显示', 'BatTxt', 0x0F47, 0x0C, 2,
      [opt(0, '无', 'NONE'), opt(1, '电压', 'VOLTAGE'), opt(2, '百分比', 'PERCENT')], 'display'));
    add(enumItem('battyp', '电池类型', 'BatTyp', 0x0EAC, 0xFF, 0,
      [opt(0, '1600mAh', '1600mAh'), opt(1, '2200mAh', '2200mAh'), opt(2, '3500mAh', '3500mAh')], 'power'));
    add(enumItem('chdisp', '信道显示', 'ChDisp', 0x0E79, 0xFF, 0,
      [opt(0, '频率', 'FREQ'), opt(1, '信道号', 'CHANNEL NUMBER'),
       opt(2, '名称', 'NAME'), opt(3, '名称+频率', 'NAME+FREQ')], 'display'));
    add(enumItem('bltime', '背光时间', 'BLTime', 0x0E7D, 0xFF, 0,
      rangeOptions(0, 61, (v) => v === 0 ? 'OFF' : (v === 61 ? 'ON' : fmtMMSS(v * 5))), 'display'));
    addHidden(enumItem('bltxrx', '收发背光', 'BLTxRx', 0x0F47, 0xC0, 6,
      [opt(0, '关', 'OFF'), opt(1, '发射', 'TX'), opt(2, '接收', 'RX'), opt(3, '收发', 'TX/RX')], 'display'));
    addHidden(rangeItem('blmin', '屏幕亮度最低', 'BLMin', 0x0E78, 0, 9, 'display', '0–9', 0xF0, 4));
    addHidden(rangeItem('blmax', '屏幕亮度最高', 'BLMax', 0x0E78, 1, 10, 'display', '1–10', 0x0F, 0));
    addHidden(boolItem('beep', '按键音', 'Beep', 0x0E90, 0x01, 0, 'audio'));
    addHidden(rangeItem('setctr', '对比度', 'SetCtr', 0x1FF5, 1, 15, 'display', '1–15', 0x0F, 0));
    add(customItem('batcal', '电池校准', 'BatCal', 'service', '1600–2200',
      (m) => m.u16(0x1F46),
      (m, v) => m.setU16(0x1F46, Math.max(1600, Math.min(2200, Number(v) | 0))),
      null, { min: 1600, max: 2200 }));
    addHidden(customItem('onecall', '一键呼叫信道', '1 Call', 'scan', 'M1–M200',
      (m) => { const raw = m.u8(0x0E70); return (raw <= 199 ? raw : 0) + 1; },
      (m, v) => m.setU8(0x0E70, Math.max(0, Math.min(199, (Number(v) | 0) - 1))),
      channelOptions(200)));
    add(enumItem('f1short', '侧键 1 短按', 'F1Shrt', 0x0E91, 0xFF, 0, actions, 'keys'));
    add(enumItem('f1long', '侧键 1 长按', 'F1Long', 0x0E92, 0xFF, 0, actions, 'keys'));
    add(enumItem('f2short', '侧键 2 短按', 'F2Shrt', 0x0E93, 0xFF, 0, actions, 'keys'));
    add(enumItem('f2long', '侧键 2 长按', 'F2Long', 0x0E94, 0xFF, 0, actions, 'keys'));
    add(enumItem('mlong', 'M 键长按', 'M Long', 0x0E90, 0xFE, 1, actions, 'keys'));
    return items;
  }

  /* ====================================================================== */
  /* settings read / write                                                   */
  /* ====================================================================== */

  async function readSettings() {
    if (settingsBusy) return;
    settingsBusy = true;
    setSettingsButtons();
    note('正在读取电台设置…');
    try {
      version = await host.beginRadioSession();
      modelId = detectModel(version);
      edition = detectEdition(version);
      $('rs-model').textContent = modelName() + ' · ' + version;
      if (modelId === 'k10' || modelId === 'unknown') {
        throw new Error(modelId === 'k10' ? 'K10 暂不支持设置' : '无法识别机型');
      }
      settingsMem = new Mem();
      if (modelId === 'k1') {
        settingsMem.add(0xA000, await host.readEepromRange(0xA000, 0x170));
        settingsMem.add(0xB140, await host.readEepromRange(0xB140, 0x10));
        settingsMem.add(0xB188, await host.readEepromRange(0xB188, 0x08));
      } else {
        settingsMem.add(0x0E70, await host.readEepromRange(0x0E70, 0xD8));
        settingsMem.add(0x1F40, await host.readEepromRange(0x1F40, 0x10));
        settingsMem.add(0x1FF0, await host.readEepromRange(0x1FF0, 0x08));
      }
      settingsItems = modelId === 'k1' ? k1Items() : k5Items();
      for (const item of settingsItems) item.value = item.get(settingsMem);
      settingsLoaded = true;
      settingsDirty.clear();
      renderSettings();
      if (modelId === 'k1') {
        try { await readPositions(); }
        catch (posError) { note('定位槽读取失败：' + (posError && posError.message ? posError.message : posError), 'bad'); }
      }
      note('设置已读取。修改后点“写入电台”，写完需重启电台。', 'ok');
    } catch (error) {
      settingsLoaded = false;
      note('读取失败：' + (error && error.message ? error.message : error), 'bad');
    } finally {
      settingsBusy = false;
      setSettingsButtons();
    }
  }

  function setSettingsButtons() {
    if ($('rs-read')) $('rs-read').disabled = settingsBusy;
    if ($('rs-write')) $('rs-write').disabled = settingsBusy || !settingsLoaded ||
      (settingsDirty.size === 0 && !posDirty);
    if ($('rs-reboot')) $('rs-reboot').disabled = settingsBusy || !settingsLoaded;
  }

  function setSettingsValue(item, value) {
    item.value = value;
    item._dirty = true;
    settingsDirty.add(item.id);
    const row = document.querySelector('[data-rs-item="' + item.id + '"]');
    if (row) row.classList.add('rs-item-dirty');
    setSettingsButtons();
  }

  function buildControl(item) {
    if (item.kind === 'enum') {
      const select = el('select', { class: 'rs-select' });
      for (const option of item.options) {
        select.appendChild(new Option(optionLabel(option), String(option.value)));
      }
      select.value = String(item.value);
      select.addEventListener('change', () => setSettingsValue(item, Number(select.value)));
      return select;
    }
    if (item.kind === 'range') {
      const input = el('input', {
        class: 'rs-number', type: 'number', min: String(item.min),
        max: String(item.max), step: '1'
      });
      input.value = String(item.value);
      input.addEventListener('change', () => {
        let value = Number(input.value);
        if (!Number.isFinite(value)) value = item.value;
        value = Math.max(item.min, Math.min(item.max, Math.round(value)));
        input.value = String(value);
        setSettingsValue(item, value);
      });
      return input;
    }
    const attrs = { class: 'rs-number', type: 'number', step: '1' };
    if (item.min !== undefined) attrs.min = String(item.min);
    if (item.max !== undefined) attrs.max = String(item.max);
    const input = el('input', attrs);
    input.value = String(item.value);
    input.addEventListener('change', () => {
      let value = Number(input.value);
      if (!Number.isFinite(value)) value = item.value;
      if (item.min !== undefined || item.max !== undefined) {
        const min = item.min !== undefined ? item.min : -Infinity;
        const max = item.max !== undefined ? item.max : Infinity;
        value = Math.max(min, Math.min(max, Math.round(value)));
        input.value = String(value);
      }
      setSettingsValue(item, value);
    });
    return input;
  }

  function renderSettings() {
    const form = $('rs-form');
    if (!form) return;
    form.innerHTML = '';
    const groups = [
      ['radio', '电台 / Radio'],
      ['display', '显示与背光 / Display'],
      ['audio', '音频与提示 / Audio'],
      ['keys', '按键与侧键 / Keys'],
      ['power', '功率与省电 / Power'],
      ['scan', '扫描 / Scan'],
      ['lbj', '铁路解码 / LBJ & TDCS'],
      ['service', '校准 / Service']
    ];
    for (const [key, title] of groups) {
      const items = settingsItems.filter((item) => item.group === key);
      if (!items.length) continue;
      const box = el('section', { class: 'rs-group' });
      box.appendChild(el('h3', null, title));
      for (const item of items) {
        const row = el('div', { class: 'rs-item', 'data-rs-item': item.id });
        const label = el('label', { class: 'rs-label' },
          item.cn + ' / ' + item.en);
        if (item.hidden) {
          label.appendChild(el('span', { class: 'rs-badge' }, '隐藏设置'));
        }
        const control = buildControl(item);
        row.appendChild(label);
        row.appendChild(control);
        if (item.note) row.appendChild(el('span', { class: 'rs-note' }, item.note));
        box.appendChild(row);
      }
      form.appendChild(box);
    }
  }

  async function writeSettings() {
    if (settingsBusy || !settingsLoaded) return;
    settingsBusy = true;
    setSettingsButtons();
    note('正在写入电台设置…');
    try {
      for (const item of settingsItems) {
        if (!item._dirty) continue;
        item.set(settingsMem, item.value);
      }
      for (const part of settingsMem.dirtyParts()) {
        await host.writeEepromRange(part.base, part.bytes);
      }
      settingsMem.clearDirty();
      for (const item of settingsItems) item._dirty = false;
      settingsDirty.clear();
      document.querySelectorAll('.rs-item-dirty').forEach((n) => n.classList.remove('rs-item-dirty'));
      if (modelId === 'k1' && posDirty) await writePositions();
      note('写入完成。请重启电台后生效。', 'ok');
    } catch (error) {
      note('写入失败：' + (error && error.message ? error.message : error), 'bad');
    } finally {
      settingsBusy = false;
      setSettingsButtons();
    }
  }

  /* ====================================================================== */
  /* LBJ position slots (0x012000 append-only record)                        */
  /* ====================================================================== */

  const POS_BASE = 0x012000;
  const POS_STEP = 76;
  const POS_COMMIT = 0x5A;
  const POS_MAGIC = 0x314A424C;
  const POS_VERSION = 1;
  const POS_SLOTS = 5;

  function posLoadFromSector(bytes) {
    let rec = null;
    for (let off = 0; off + POS_STEP <= bytes.length; off += POS_STEP) {
      if (bytes[off + 73] !== POS_COMMIT) break;
      const magic = bytes[off] | (bytes[off + 1] << 8) |
        (bytes[off + 2] << 16) | (bytes[off + 3] << 24);
      if ((magic >>> 0) !== POS_MAGIC || bytes[off + 4] !== POS_VERSION) continue;
      rec = bytes.subarray(off, off + 73);
    }
    posPrimary = 0xFF;
    posSlots = [];
    for (let i = 0; i < POS_SLOTS; i++) {
      const lat = [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];
      const lon = [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF];
      if (rec) {
        const base = 8 + i * 13;
        for (let k = 0; k < 6; k++) lat[k] = rec[base + k];
        for (let k = 0; k < 7; k++) lon[k] = rec[base + 6 + k];
      }
      posSlots.push({ lat, lon });
    }
    if (rec) posPrimary = rec[5] < POS_SLOTS ? rec[5] : 0xFF;
  }

  async function readPositions() {
    posSector = await host.readFlashRange(POS_BASE, 0x1000);
    posLoadFromSector(posSector);
    posDirty = false;
    renderPositions();
  }

  function digitsOk(digits, len) {
    for (let i = 0; i < len; i++) if (digits[i] > 9) return false;
    return true;
  }

  function digitsToLat(d) {
    if (!digitsOk(d, 6)) return null;
    const deg = d[0] * 10 + d[1];
    const min = d[2] * 10 + d[3];
    return deg + (min + (d[4] * 10 + d[5]) / 100) / 60;
  }

  function digitsToLon(d) {
    if (!digitsOk(d, 7)) return null;
    const deg = d[0] * 100 + d[1] * 10 + d[2];
    const min = d[3] * 10 + d[4];
    return deg + (min + (d[5] * 10 + d[6]) / 100) / 60;
  }

  function latToDigits(value) {
    let deg = Math.floor(Math.abs(value));
    let min = Math.round((Math.abs(value) - deg) * 60 * 100);
    if (min >= 6000) { min = 0; deg += 1; }
    if (deg > 90) return null;
    if (deg === 90 && min !== 0) return null;
    const s = String(deg).padStart(2, '0') + String(Math.floor(min / 100)).padStart(2, '0') + String(min % 100).padStart(2, '0');
    return s.split('').map(Number);
  }

  function lonToDigits(value) {
    let deg = Math.floor(Math.abs(value));
    let min = Math.round((Math.abs(value) - deg) * 60 * 100);
    if (min >= 6000) { min = 0; deg += 1; }
    if (deg > 180) return null;
    if (deg === 180 && min !== 0) return null;
    const s = String(deg).padStart(3, '0') + String(Math.floor(min / 100)).padStart(2, '0') + String(min % 100).padStart(2, '0');
    return s.split('').map(Number);
  }

  function parseCoord(text, isLon) {
    const raw = String(text || '').trim().replace(',', '.');
    if (!raw) return null;
    let value;
    if (raw.includes(' ')) {
      const parts = raw.split(/\s+/);
      const deg = Number(parts[0]);
      const min = Number(parts[1] || 0);
      if (!Number.isFinite(deg) || !Number.isFinite(min)) return null;
      value = Math.abs(deg) + Math.abs(min) / 60;
    } else {
      value = Number(raw);
      if (!Number.isFinite(value)) return null;
      value = Math.abs(value);
    }
    return isLon ? lonToDigits(value) : latToDigits(value);
  }

  function coordText(digits, isLon) {
    const value = isLon ? digitsToLon(digits) : digitsToLat(digits);
    return value === null ? '' : value.toFixed(6);
  }

  function renderPositions() {
    const box = $('rs-pos');
    if (!box) return;
    box.innerHTML = '';
    const head = el('div', { class: 'rs-pos-head' });
    head.appendChild(el('h3', null, 'LBJ 定位槽 / Position slots'));
    const primary = el('select', { class: 'rs-select' });
    primary.appendChild(new Option('-- / none', '255'));
    for (let i = 0; i < POS_SLOTS; i++) {
      primary.appendChild(new Option(String.fromCharCode(65 + i), String(i)));
    }
    primary.value = String(posPrimary);
    primary.addEventListener('change', () => {
      posPrimary = Number(primary.value);
      posDirty = true;
      setSettingsButtons();
    });
    head.appendChild(el('label', { class: 'rs-pos-primary' }, '主定位 / Primary '));
    head.appendChild(primary);
    box.appendChild(head);

    posSlots.forEach((slot, i) => {
      const row = el('div', { class: 'rs-pos-row' });
      row.appendChild(el('strong', null, String.fromCharCode(65 + i)));
      const lat = el('input', { class: 'rs-pos-input', type: 'text', placeholder: '纬度 / lat' });
      const lon = el('input', { class: 'rs-pos-input', type: 'text', placeholder: '经度 / lon' });
      lat.value = coordText(slot.lat, false);
      lon.value = coordText(slot.lon, true);
      const mark = () => {
        const a = parseCoord(lat.value, false);
        const b = parseCoord(lon.value, true);
        if (a) slot.lat = a;
        if (b) slot.lon = b;
        if (a || b) {
          posDirty = true;
          setSettingsButtons();
        }
      };
      lat.addEventListener('change', mark);
      lon.addEventListener('change', mark);
      const geo = el('button', { class: 'btn mini', type: 'button' }, '填入当前位置');
      geo.addEventListener('click', () => {
        if (!navigator.geolocation) {
          note('浏览器不支持定位，请手动输入。', 'bad');
          return;
        }
        navigator.geolocation.getCurrentPosition((p) => {
          const a = latToDigits(p.coords.latitude);
          const b = lonToDigits(p.coords.longitude);
          if (!a || !b) {
            note('定位结果超出范围。', 'bad');
            return;
          }
          slot.lat = a;
          slot.lon = b;
          lat.value = coordText(a, false);
          lon.value = coordText(b, true);
          posDirty = true;
          setSettingsButtons();
          note('已填入当前位置（北纬/东经）。', 'ok');
        }, (e) => note('定位失败：' + e.message, 'bad'));
      });
      row.appendChild(el('label', { class: 'rs-pos-label' }, '纬度 / Latitude'));
      row.appendChild(lat);
      row.appendChild(el('label', { class: 'rs-pos-label' }, '经度 / Longitude'));
      row.appendChild(lon);
      row.appendChild(geo);
      box.appendChild(row);
    });
    box.appendChild(el('p', { class: 'rs-note' },
      '坐标格式：小数度（如 30.123456）或“度 分.百分分”。固件只保存北纬/东经。'));
  }

  async function writePositions() {
    if (!posSector) posSector = await host.readFlashRange(POS_BASE, 0x1000);
    const rec = new Uint8Array(73);
    rec.fill(0xFF);
    const dv = new DataView(rec.buffer);
    dv.setUint32(0, POS_MAGIC, true);
    rec[4] = POS_VERSION;
    rec[5] = posPrimary < POS_SLOTS ? posPrimary : 0xFF;
    for (let i = 0; i < POS_SLOTS; i++) {
      const base = 8 + i * 13;
      rec.set(posSlots[i].lat, base);
      rec.set(posSlots[i].lon, base + 6);
    }

    let off = 0;
    for (; off + POS_STEP <= posSector.length; off += POS_STEP) {
      if (posSector[off + 73] !== POS_COMMIT) break;
    }
    if (off + POS_STEP > posSector.length) {
      await host.eraseFlashSector(POS_BASE);
      posSector.fill(0xFF);
      off = 0;
    }
    await host.writeFlashRange(POS_BASE + off, (() => {
      const out = new Uint8Array(74);
      out.set(rec, 0);
      out[73] = POS_COMMIT;
      return out;
    })());
    posSector.set(rec, off);
    posSector[off + 73] = POS_COMMIT;
    posDirty = false;
  }

  /* ====================================================================== */
  /* frequency editor                                                        */
  /* ====================================================================== */

  function countOptions() {
    const options = [16, 32, 64, 128, 256, 512, 1024];
    const max = chanModel ? chanModel.count : 1024;
    return options.filter((n) => n < max).concat([max]);
  }

  function fillCountSelect() {
    const select = $('rs-ch-count');
    if (!select) return;
    const previous = Number(select.value);
    select.innerHTML = '';
    const max = chanModel ? chanModel.count : 1024;
    const values = [16, 32, 64, 128].filter((n) => n < max);
    if (max >= 256) values.push(256);
    if (max >= 512) values.push(512);
    values.push(max);
    for (const n of values) {
      select.appendChild(new Option(n === max ? '全部 / All (' + max + ')' : String(n), String(n)));
    }
    select.value = values.includes(previous) ? String(previous) : String(Math.min(64, max));
  }

  function fillChannelSelects() {
    const dir = $('rs-ch-edit-direction');
    if (dir) {
      dir.innerHTML = '';
      dir.appendChild(new Option('关 / OFF', '0'));
      dir.appendChild(new Option('+', '1'));
      dir.appendChild(new Option('-', '2'));
    }
    const mod = $('rs-ch-edit-mod');
    if (mod && chanModel) {
      mod.innerHTML = '';
      for (const item of chanModel.modulations) mod.appendChild(new Option(item.label, String(item.value)));
    }
    const bw = $('rs-ch-edit-bw');
    if (bw) {
      bw.innerHTML = '';
      bw.appendChild(new Option('宽 / WIDE', '0'));
      bw.appendChild(new Option('窄 / NARROW', '1'));
    }
    const power = $('rs-ch-edit-power');
    if (power && chanModel) {
      power.innerHTML = '';
      chanModel.powerNames.forEach((name, i) => power.appendChild(new Option(name, String(i))));
    }
    const step = $('rs-ch-edit-step');
    if (step && chanModel) {
      step.innerHTML = '';
      chanModel.stepNames.forEach((name, i) => step.appendChild(new Option(name, String(i))));
    }
    const scan = $('rs-ch-edit-scan');
    if (scan) {
      scan.innerHTML = '';
      if (chanModel && chanModel.id === 'k5') {
        scan.appendChild(new Option('OFF', '0'));
        const label = $('rs-ch-edit-scan-label');
        if (label) label.hidden = true;
      } else {
        scan.appendChild(new Option('OFF', '0'));
        for (let i = 1; i <= 24; i++) scan.appendChild(new Option(String(i), String(i)));
        scan.appendChild(new Option('ALL', '25'));
        const label = $('rs-ch-edit-scan-label');
        if (label) label.hidden = false;
      }
    }
    const tone = $('rs-ch-edit-tone-type');
    if (tone && chanModel) {
      tone.innerHTML = '';
      chanModel.toneTypes.forEach((name, i) => tone.appendChild(new Option(name, String(i))));
    }
  }

  function selectedCount() {
    const select = $('rs-ch-count');
    return select ? Number(select.value) : 64;
  }

  async function readChannels() {
    if (chanBusy) return;
    chanBusy = true;
    setChanButtons();
    chanNote('正在读取信道…');
    try {
      version = await host.beginRadioSession();
      modelId = detectModel(version);
      edition = detectEdition(version);
      $('rs-model').textContent = modelName() + ' · ' + version;
      if (modelId === 'k10' || modelId === 'unknown') {
        throw new Error(modelId === 'k10' ? 'K10 暂不支持频率编辑' : '无法识别机型');
      }
      chanModel = global.RailChannelFormat.getModel(modelId, edition);
      fillCountSelect();
      fillChannelSelects();
      const count = Math.min(selectedCount(), chanModel.count);
      const rs = chanModel.recordSize, nb = chanModel.nameBlock, as = chanModel.attrSize;

      let records = null;
      let names = null;
      let attrs = await host.readEepromRange(chanModel.attrBase, count * as);

      if (count <= 128) {
        records = await host.readEepromRange(chanModel.recordBase, count * rs);
        names = await host.readEepromRange(chanModel.nameBase, count * nb);
      }

      channels = [];
      for (let i = 0; i < count; i++) {
        const attrBytes = attrs.subarray(i * as, (i + 1) * as);
        let valid = false;
        if (cfgValidAttr(attrBytes)) valid = true;
        if (count > 128 && !valid) continue;
        let recBytes;
        let nameBytes;
        if (records) {
          recBytes = records.subarray(i * rs, (i + 1) * rs);
          nameBytes = names.subarray(i * nb, (i + 1) * nb);
        } else {
          recBytes = await host.readEepromRange(chanModel.recordBase + i * rs, rs);
          nameBytes = await host.readEepromRange(chanModel.nameBase + i * nb, nb);
        }
        const ch = chanModel.parseChannel(i, recBytes, nameBytes, attrBytes);
        channels.push(ch);
        if (count > 128 && !chanModel.isValid(ch)) channels.pop();
      }
      chanLoaded = true;
      chanDirty.clear();
      renderChannels();
      chanNote('已读取 ' + channels.length + ' 个已用信道。', 'ok');
    } catch (error) {
      chanLoaded = false;
      chanNote('读取失败：' + (error && error.message ? error.message : error), 'bad');
    } finally {
      chanBusy = false;
      setChanButtons();
    }
  }

  function cfgValidAttr(attrBytes) {
    if (chanModel.attrSize === 1) return (attrBytes[0] & 7) <= 6;
    const v = attrBytes[0] | (attrBytes[1] << 8);
    return (v & 7) <= 6;
  }

  function setChanButtons() {
    if ($('rs-ch-read')) $('rs-ch-read').disabled = chanBusy;
    if ($('rs-ch-write')) $('rs-ch-write').disabled = chanBusy || !chanLoaded || chanDirty.size === 0;
    if ($('rs-ch-add')) $('rs-ch-add').disabled = chanBusy || !chanLoaded;
  }

  function rowText(ch) {
    const valid = chanModel.isValid(ch);
    const off = ch.direction === 0 ? '-' :
      (ch.direction === 1 ? '+' : '-') + global.RailChannelFormat.formatFrequency(ch.txOffset);
    return {
      valid,
      off,
      tone: global.RailChannelFormat.toneLabel(ch.rxCodeType, ch.rxCode),
      mode: chanModel.modulationLabels[ch.modulation] || '?',
      power: chanModel.powerNames[ch.outputPower] || '?',
      step: chanModel.stepNames[ch.stepSetting] || '-'
    };
  }

  function renderChannels() {
    const body = $('rs-ch-rows');
    if (!body) return;
    body.innerHTML = '';
    const filter = String(($('rs-ch-filter') || {}).value || '').trim().toLowerCase();
    const showEmpty = $('rs-ch-empty') && $('rs-ch-empty').checked;
    const list = channels.filter((ch) => {
      if (!showEmpty && !chanModel.isValid(ch)) return false;
      if (!filter) return true;
      return String(ch.num + 1).includes(filter) ||
        String(ch.name || '').toLowerCase().includes(filter) ||
        global.RailChannelFormat.formatFrequency(ch.rxFreq).includes(filter);
    });
    for (const ch of list) {
      const info = rowText(ch);
      const tr = el('tr', {
        class: (ch._modified ? 'rs-ch-dirty' : '') + (info.valid ? '' : ' rs-ch-empty')
      });
      tr.appendChild(el('td', null, String(ch.num + 1)));
      tr.appendChild(el('td', null, info.valid ? (ch.name || '-') : '-'));
      tr.appendChild(el('td', null, info.valid ? global.RailChannelFormat.formatFrequency(ch.rxFreq) : '-'));
      tr.appendChild(el('td', null, info.valid ? info.mode : '-'));
      tr.appendChild(el('td', null, info.valid ? info.power : '-'));
      tr.appendChild(el('td', null, info.valid ? (ch.bandwidth ? '窄' : '宽') : '-'));
      tr.appendChild(el('td', null, info.valid ? info.step : '-'));
      tr.appendChild(el('td', null, info.valid ? info.off : '-'));
      tr.appendChild(el('td', null, info.valid ? info.tone : '-'));
      const td = el('td');
      const edit = el('button', { class: 'btn mini', type: 'button' }, '编辑');
      edit.addEventListener('click', () => openChannel(ch.num));
      td.appendChild(edit);
      tr.appendChild(td);
      body.appendChild(tr);
    }
    const empty = $('rs-ch-empty-msg');
    if (empty) empty.hidden = list.length !== 0;
  }

  function openChannel(index) {
    if (!chanLoaded || !chanModel) return;
    editIndex = index;
    let ch = channels.find((c) => c.num === index);
    if (!ch) {
      ch = emptyChannel(index);
      channels.push(ch);
    }
    const source = chanModel.isValid(ch) ? ch : emptyChannel(index);
    $('rs-ch-edit-title').textContent = '信道 #' + (index + 1);
    $('rs-ch-edit-name').value = source.name || '';
    $('rs-ch-edit-rx').value = chanModel.isValid(source) ? global.RailChannelFormat.formatFrequency(source.rxFreq) : '';
    $('rs-ch-edit-offset').value = source.txOffset ? global.RailChannelFormat.formatFrequency(source.txOffset) : '';
    $('rs-ch-edit-direction').value = String(source.direction || 0);
    $('rs-ch-edit-mod').value = String(source.modulation || 0);
    $('rs-ch-edit-bw').value = String(source.bandwidth || 0);
    $('rs-ch-edit-power').value = String(source.outputPower ?? 1);
    $('rs-ch-edit-step').value = String(source.stepSetting ?? 4);
    $('rs-ch-edit-tone-type').value = String(source.rxCodeType || 0);
    $('rs-ch-edit-tone-code').value = String(source.rxCode || 0);
    fillToneCodes();
    $('rs-ch-edit-bcl').checked = !!source.bcl;
    $('rs-ch-edit-txlock').checked = !!source.txLock;
    $('rs-ch-edit-reverse').checked = !!source.freqReverse;
    if ($('rs-ch-edit-scan')) $('rs-ch-edit-scan').value = String(source.scanlist ?? 0);
    $('rs-ch-edit-modal').classList.add('show');
  }

  function closeChannel() {
    editIndex = -1;
    $('rs-ch-edit-modal').classList.remove('show');
  }

  function fillToneCodes() {
    const type = Number($('rs-ch-edit-tone-type').value);
    const select = $('rs-ch-edit-tone-code');
    select.innerHTML = '';
    if (type === 0) {
      select.appendChild(new Option('关 / OFF', '0'));
    } else if (type === 1) {
      chanModel.ctcss.forEach((v, i) => select.appendChild(new Option((v / 10).toFixed(1) + 'Hz', String(i))));
    } else {
      chanModel.dcs.forEach((v, i) => select.appendChild(new Option('D' + v.toString(8).padStart(3, '0'), String(i))));
    }
  }

  function emptyChannel(num) {
    return {
      num, rxFreq: 0, txOffset: 0, rxCode: 0, txCode: 0, rxCodeType: 0, txCodeType: 0,
      modulation: 0, direction: 0, freqReverse: false, bandwidth: 0,
      outputPower: 1, bcl: false, txLock: false, stepSetting: 4, scrambling: 0,
      name: '', band: 7, compander: 0, scanlist: 0, _nameBytes: new Uint8Array(16),
      _modified: true
    };
  }

  function saveChannel() {
    if (editIndex < 0 || !chanLoaded) return;
    const ch = channels.find((c) => c.num === editIndex) || emptyChannel(editIndex);
    const name = String($('rs-ch-edit-name').value || '').trim();
    let nameBytes;
    try {
      nameBytes = chanModel.encodeName(name);
    } catch (error) {
      chanNote('信道名无效：' + (error.message || error), 'bad');
      return;
    }
    const rx = global.RailChannelFormat.parseFrequency($('rs-ch-edit-rx').value);
    if (rx === null) { chanNote('接收频率无效。', 'bad'); return; }
    const offText = String($('rs-ch-edit-offset').value || '').trim();
    const off = offText ? global.RailChannelFormat.parseFrequency(offText) : 0;
    if (off === null) { chanNote('频差无效。', 'bad'); return; }

    Object.assign(ch, {
      name, rxFreq: rx, txOffset: off,
      direction: Number($('rs-ch-edit-direction').value),
      modulation: Number($('rs-ch-edit-mod').value),
      bandwidth: Number($('rs-ch-edit-bw').value),
      outputPower: Number($('rs-ch-edit-power').value),
      stepSetting: Number($('rs-ch-edit-step').value),
      rxCodeType: Number($('rs-ch-edit-tone-type').value),
      rxCode: Number($('rs-ch-edit-tone-code').value),
      bcl: !!$('rs-ch-edit-bcl').checked,
      txLock: !!$('rs-ch-edit-txlock').checked,
      freqReverse: !!$('rs-ch-edit-reverse').checked,
      _nameBytes: nameBytes,
      _modified: true
    });
    if ($('rs-ch-edit-scan')) ch.scanlist = Number($('rs-ch-edit-scan').value);
    ch._deleted = false;
    if (!channels.includes(ch)) channels.push(ch);
    chanDirty.add(ch.num);
    closeChannel();
    renderChannels();
    setChanButtons();
  }

  async function writeChannels() {
    if (chanBusy || !chanLoaded) return;
    chanBusy = true;
    setChanButtons();
    chanNote('正在写入信道…');
    try {
      for (const ch of channels) {
        if (!ch._modified) continue;
        const deleted = !!ch._deleted;
        const rec = deleted ? new Uint8Array(chanModel.recordSize).fill(0xFF) : chanModel.buildRecord(ch);
        const name = deleted ? new Uint8Array(chanModel.nameBlock)
          : (ch._nameBytes && ch._nameBytes.length === chanModel.nameBlock
            ? ch._nameBytes : chanModel.encodeName(ch.name || ''));
        let attr;
        let attrBase;
        if (chanModel.attrSize === 1) {
          attrBase = chanModel.attrBase + (ch.num & ~7);
          const old = (await host.readEepromRange(attrBase, 8))[ch.num & 7];
          attr = new Uint8Array(8);
          attr.set(await host.readEepromRange(attrBase, 8));
          attr[ch.num & 7] = deleted ? 0x07 : chanModel.buildAttributeWord(ch, old);
        } else {
          const idx = ch.num & ~3;
          attrBase = chanModel.attrBase + idx * 2;
          const oldBuf = await host.readEepromRange(attrBase, 8);
          const oldWord = oldBuf[(ch.num - idx) * 2] | (oldBuf[(ch.num - idx) * 2 + 1] << 8);
          const word = deleted ? 0x0007 : chanModel.buildAttributeWord(ch, oldWord);
          attr = new Uint8Array(oldBuf);
          attr[(ch.num - idx) * 2] = word & 0xFF;
          attr[(ch.num - idx) * 2 + 1] = (word >> 8) & 0xFF;
        }
        await host.writeEepromRange(chanModel.recordBase + ch.num * chanModel.recordSize, rec);
        await host.writeEepromRange(chanModel.nameBase + ch.num * chanModel.nameBlock, name);
        await host.writeEepromRange(attrBase, attr);
        ch._modified = false;
      }
      chanDirty.clear();
      document.querySelectorAll('.rs-ch-dirty').forEach((n) => n.classList.remove('rs-ch-dirty'));
      chanNote('信道写入完成。请重启电台后生效。', 'ok');
    } catch (error) {
      chanNote('写入失败：' + (error && error.message ? error.message : error), 'bad');
    } finally {
      chanBusy = false;
      setChanButtons();
    }
  }

  function addChannel() {
    if (!chanLoaded) return;
    for (let i = 0; i < chanModel.count; i++) {
      if (!channels.some((c) => c.num === i) ||
          !chanModel.isValid(channels.find((c) => c.num === i))) {
        openChannel(i);
        return;
      }
    }
    chanNote('没有空信道。', 'bad');
  }

  /* ====================================================================== */
  /* page / events                                                           */
  /* ====================================================================== */

  function setTab(name) {
    tab = name;
    document.querySelectorAll('[data-rs-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.rsTab === name);
    });
    $('rs-settings-view').classList.toggle('hidden', name !== 'settings');
    $('rs-channels-view').classList.toggle('hidden', name !== 'channels');
  }

  function open() {
    if (!host || !host.state.connected) return;
    /* The K10's Bluetooth link speaks the vendor protocol only; 0x051B/0x0738
     * are not served there, so the editor could only sit on "没有回复". */
    if (host.state.proto === 'stock') {
      note('K10 蓝牙只走原厂协议，频道/设置请用 USB-C 连接后编辑', 'bad');
      return;
    }
    $('rs-page').classList.remove('hidden');
    host.state.radioPageOpen = true;
    host.stopPolling();
    version = host.state.fwVer || '';
    modelId = detectModel(version);
    edition = detectEdition(version);
    $('rs-model').textContent = version ? modelName() + ' · ' + version : '先点“从电台读取”识别机型';
    setTab('settings');
    setSettingsButtons();
    setChanButtons();
  }

  function close() {
    $('rs-page').classList.add('hidden');
    if (host) {
      host.state.radioPageOpen = false;
      if (host.state.connected && host.state.report) host.startPolling();
    }
  }

  function onDisconnect() {
    if ($('rs-page')) $('rs-page').classList.add('hidden');
    settingsLoaded = false;
    chanLoaded = false;
    posSector = null;
    if ($('rs-model')) $('rs-model').textContent = '';
  }

  function init(api) {
    host = api;
    const btn = $('btn-radio-settings');
    if (btn) btn.addEventListener('click', open);
    if ($('rs-back')) $('rs-back').addEventListener('click', close);
    if ($('rs-read')) $('rs-read').addEventListener('click', readSettings);
    if ($('rs-write')) $('rs-write').addEventListener('click', writeSettings);
    if ($('rs-reboot')) $('rs-reboot').addEventListener('click', async () => {
      try { await host.rebootRadio(); note('已发送重启命令，电台会重启。', 'ok'); }
      catch (e) { note('重启失败：' + e.message, 'bad'); }
    });
    if ($('rs-ch-read')) $('rs-ch-read').addEventListener('click', readChannels);
    if ($('rs-ch-write')) $('rs-ch-write').addEventListener('click', writeChannels);
    if ($('rs-ch-add')) $('rs-ch-add').addEventListener('click', addChannel);
    if ($('rs-ch-filter')) $('rs-ch-filter').addEventListener('input', renderChannels);
    if ($('rs-ch-empty')) $('rs-ch-empty').addEventListener('change', renderChannels);
    if ($('rs-ch-count')) $('rs-ch-count').addEventListener('change', () => {
      chanLoaded = false;
      setChanButtons();
    });
    document.querySelectorAll('[data-rs-tab]').forEach((b) => {
      b.addEventListener('click', () => setTab(b.dataset.rsTab));
    });
    if ($('rs-ch-edit-save')) $('rs-ch-edit-save').addEventListener('click', saveChannel);
    if ($('rs-ch-edit-cancel')) $('rs-ch-edit-cancel').addEventListener('click', closeChannel);
    if ($('rs-ch-edit-close')) $('rs-ch-edit-close').addEventListener('click', closeChannel);
    if ($('rs-ch-edit-tone-type')) $('rs-ch-edit-tone-type').addEventListener('change', fillToneCodes);
    if (global.RailChannelFormat) {
      chanModel = global.RailChannelFormat.getModel('k1', 'fusion');
      fillCountSelect();
      fillChannelSelects();
    }
    if ($('rs-ch-edit-delete')) $('rs-ch-edit-delete').addEventListener('click', () => {
      if (editIndex < 0) return;
      const ch = channels.find((c) => c.num === editIndex);
      if (ch) {
        Object.assign(ch, emptyChannel(editIndex));
        ch.rxFreq = 0;
        ch.band = 7;
        ch._nameBytes = new Uint8Array(16);
        ch._modified = true;
        ch._deleted = true;
        chanDirty.add(ch.num);
        renderChannels();
        setChanButtons();
      }
      closeChannel();
    });
    setSettingsButtons();
    setChanButtons();
  }

  global.RailRadioSettings = { init, open, close, onDisconnect };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      __test: {
        Mem, k1Items, k5Items, k1Actions, k5Actions, k1RxMode, k1SetRxMode,
        detectModel, detectEdition,
        selectEdition: (name) => { edition = name; }
      }
    };
  }
})(typeof window !== 'undefined' ? window : globalThis);
