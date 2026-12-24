// Unit tests for the calibration helpers. Run: node --test js/calibration.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadSerial() {
  const sandbox = {
    window: { addEventListener() {}, dispatchEvent() {}, UVStudioSerial: null },
    console,
    Uint8Array,
    DataView,
    CustomEvent: class {},
    navigator: {},
    performance: { now: () => 0 },
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, 'k5-firmware.js'), 'utf8'), sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(__dirname, 'serial.js'), 'utf8'), sandbox);
  return sandbox.window.LBJSerial;
}

const serial = loadSerial();

test('calibration constants match UV Studio', () => {
  assert.equal(serial.CALIB_SIZE, 512);
  assert.equal(serial.CALIB_CHUNK, 16);
  assert.equal(serial.MSG_READ_EEPROM, 0x051B);
  assert.equal(serial.MSG_READ_EEPROM_RESP, 0x051C);
  assert.equal(serial.MSG_WRITE_EEPROM, 0x051D);
  assert.equal(serial.MSG_WRITE_EEPROM_RESP, 0x051E);
});

test('calibrationOffset uses 0xB000 from firmware v5 on', () => {
  assert.equal(serial.calibrationOffset('F4HWN v5.5.0'), 0xB000);
  assert.equal(serial.calibrationOffset('LBJRADIO v50'), 0xB000);
  assert.equal(serial.calibrationOffset('Radio v5'), 0xB000);
});

test('calibrationOffset keeps 0x1E00 for older or unknown firmware', () => {
  assert.equal(serial.calibrationOffset('F4HWN v4.3.0'), 0x1E00);
  assert.equal(serial.calibrationOffset('v1.2'), 0x1E00);
  assert.equal(serial.calibrationOffset('LBJRADIO'), 0x1E00);
  assert.equal(serial.calibrationOffset(''), 0x1E00);
  assert.equal(serial.calibrationOffset(undefined), 0x1E00);
});

test('K10 calibration protocol constants match the firmware', () => {
  assert.equal(serial.K10_CAL_BASE, 0x20000);
  assert.equal(serial.K10_CAL_SIZE, 0x1000);
  assert.equal(serial.K10_CAL_CHUNK, 0x80);
  assert.equal(serial.MSG_K10_CAL_INFO, 0x0770);
  assert.equal(serial.MSG_K10_CAL_READ, 0x0772);
  assert.equal(serial.MSG_K10_CAL_BEGIN, 0x0774);
  assert.equal(serial.MSG_K10_CAL_WRITE, 0x0776);
  assert.equal(serial.MSG_K10_CAL_COMMIT, 0x0778);
  assert.equal(serial.crc32(Uint8Array.of(0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39)), 0xCBF43926);
});

test('K10 bootloader packets use CRC16/X25 and the 120 KiB padded region', () => {
  assert.equal(serial.crc16X25(Uint8Array.of(0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39)), 0x906E);
  const packet = serial.encodeK10Packet(serial.createMessage(0x02D8, 4));
  assert.equal(packet[0], 0xAB);
  assert.equal(packet[1], 0xCD);
  assert.equal(packet[packet.length - 2], 0xDC);
  assert.equal(packet[packet.length - 1], 0xBA);

  const fs = require('node:fs');
  const path = require('node:path');
  const rawPath = path.join(__dirname, '..', 'archive', 'k10.railradio.v0.0.2.bin');
  const packedPath = path.join(__dirname, '..', 'archive', 'k10.railradio.v0.0.3.bin');
  const raw = new Uint8Array(fs.readFileSync(rawPath));
  const preparedRaw = serial.prepareK10Firmware(raw);
  assert.equal(preparedRaw.image.length, serial.K10_APP_SIZE);
  assert.equal(preparedRaw.totalBlocks, 480);
  assert.equal(preparedRaw.originalLength, raw.length);
  assert.equal(preparedRaw.image[preparedRaw.originalLength], 0xFF);

  const packed = new Uint8Array(fs.readFileSync(packedPath));
  const preparedPacked = serial.prepareK10Firmware(packed);
  assert.equal(preparedPacked.image.length, serial.K10_APP_SIZE);
  assert.equal(preparedPacked.totalBlocks, 480);
  assert.ok(preparedPacked.originalLength < packed.length);
  assert.equal(preparedPacked.image[preparedPacked.originalLength], 0xFF);
  // The packed archive and a freshly packed raw image decode identically.
  const codec = require('./k5-firmware.js');
  const unpacked = codec.unpack(packed);
  assert.equal(unpacked.version, '*RAILRADIO 0.0.3');
  assert.deepEqual(Array.from(preparedPacked.image.slice(0, unpacked.image.length)),
    Array.from(unpacked.image));
  assert.equal(codec.pack(unpacked.image, unpacked.versionBlock).length, packed.length);

  const k1 = new Uint8Array(fs.readFileSync(
    path.join(__dirname, '..', 'archive', 'LBJRADIO-cn.v5.6.21.bin')));
  assert.throws(() => serial.prepareK10Firmware(k1), /not linked for the UV-K10 Pro/);
});
