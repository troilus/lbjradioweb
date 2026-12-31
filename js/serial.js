/* LBJ Log serial layer — the UV Studio protocol stack, verbatim where possible.
 *
 * Framing, obfuscation, CRC16, the 0x0514 device-info handshake and the
 * 0x0738/0x0739 raw physical-flash read are adapted from UV Studio's
 * js/flash.js (armel/armel.github.io @ v2.0.0, flash.js?v=84) so this page talks
 * to the radio exactly the way UV Studio does. Only the LBJ zone walk is new.
 * The V1 (2.00.06 / 3.x bootloader) flasher follows sq5bpf/k5prog's 0x0519
 * page layout; see the "Legacy (V1) bootloader flashing" section below.
 *
 * Wire format: AB CD | size(u16 LE) | payload | CRC16/XMODEM(u16 LE) | DC BA,
 * XOR-obfuscated with OBFUS_TBL from byte 4 on. Replies carry no CRC; the two
 * trailing bytes are a fixed obfuscated tail.
 */
;(function () {
    "use strict";

    const BAUDRATE = 38400;
    const BUFFER_SIZE = 65536;

    function sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    // Message types (App/app/uart.c, ENABLE_FEAT_F4HWN_EXT_FLASH_RW).
    const MSG_DEV_INFO_REQ = 0x0514;
    const MSG_DEV_INFO_RESP = 0x0515;
    const MSG_READ_FLASH = 0x0738;
    const MSG_READ_FLASH_RESP = 0x0739;
    const MSG_ERASE_FLASH = 0x073A;
    const MSG_ERASE_FLASH_RESP = 0x073B;
    const MSG_WRITE_FLASH = 0x073C;
    const MSG_WRITE_FLASH_RESP = 0x073D;
    const MSG_CRC_FLASH = 0x073E;
    const MSG_CRC_FLASH_RESP = 0x073F;
    const MSG_REBOOT = 0x05DD;

    // Calibration EEPROM (App/app/uart.c) — UV Studio's 0x051B/0x051D pair.
    const MSG_READ_EEPROM = 0x051B;
    const MSG_READ_EEPROM_RESP = 0x051C;
    const MSG_WRITE_EEPROM = 0x051D;
    const MSG_WRITE_EEPROM_RESP = 0x051E;

    // DFU (bootloader) flashing — UV Studio's 0x0518/0x0530/0x0519 handshake.
    const MSG_NOTIFY_DEV_INFO = 0x0518;
    const MSG_NOTIFY_BL_VER = 0x0530;
    const MSG_PROG_FW = 0x0519;
    const MSG_PROG_FW_RESP = 0x051A;
    const FW_PAGE_SIZE = 256;
    const FW_MIN_BOOTLOADER = "7.00.07";

    // Firmware slots ("multiboot", App/app/multiboot.c).
    const MSG_SLOT_INFO = 0x0720, MSG_SLOT_INFO_RESP = 0x0721;
    const MSG_SLOT_ERASE = 0x0722, MSG_SLOT_ERASE_RESP = 0x0723;
    const MSG_SLOT_WRITE = 0x0724, MSG_SLOT_WRITE_RESP = 0x0725;
    const MSG_SLOT_VALIDATE = 0x0726, MSG_SLOT_VALIDATE_RESP = 0x0727;
    const MSG_PROFILE_ERASE = 0x0728, MSG_PROFILE_ERASE_RESP = 0x0729;

    // Overlay apps (App/app/overlay*.c).
    const MSG_APP_INFO = 0x0730, MSG_APP_INFO_RESP = 0x0731;
    const MSG_APP_ERASE = 0x0732, MSG_APP_ERASE_RESP = 0x0733;
    const MSG_APP_WRITE = 0x0734, MSG_APP_WRITE_RESP = 0x0735;
    const MSG_APP_VALIDATE = 0x0736, MSG_APP_VALIDATE_RESP = 0x0737;
    // Upstream v8 pool (F4HWN 8.0.0 / UV-K10): logical read through the map and
    // the persistent logical App Index order.
    const MSG_APP_READ = 0x0760, MSG_APP_READ_RESP = 0x0761;
    const MSG_APP_ORDER = 0x076A, MSG_APP_ORDER_RESP = 0x076B;

    // RailRadio K10 external assets (fonts / train & model tables).
    const MSG_ASSET_INFO = 0x0742, MSG_ASSET_INFO_RESP = 0x0743;
    const MSG_ASSET_ERASE = 0x0744, MSG_ASSET_ERASE_RESP = 0x0745;
    const MSG_ASSET_WRITE = 0x0746, MSG_ASSET_WRITE_RESP = 0x0747;
    const MSG_ASSET_READ = 0x0748, MSG_ASSET_READ_RESP = 0x0749;

    // UV-K10 Pro factory calibration (RFPARA, dedicated 0x0770..0x0779).
    const MSG_K10_CAL_INFO = 0x0770, MSG_K10_CAL_INFO_RESP = 0x0771;
    const MSG_K10_CAL_READ = 0x0772, MSG_K10_CAL_READ_RESP = 0x0773;
    const MSG_K10_CAL_BEGIN = 0x0774, MSG_K10_CAL_BEGIN_RESP = 0x0775;
    const MSG_K10_CAL_WRITE = 0x0776, MSG_K10_CAL_WRITE_RESP = 0x0777;
    const MSG_K10_CAL_COMMIT = 0x0778, MSG_K10_CAL_COMMIT_RESP = 0x0779;
    const K10_CAL_MAGIC = 0x31434B55; // "UKC1"
    const K10_CAL_PROTOCOL = 1;
    const K10_CAL_MODEL = 2;
    const K10_CAL_FORMAT = 2;
    const K10_CAL_BASE = 0x20000;
    const K10_CAL_SIZE = 0x1000;
    const K10_CAL_CHUNK = 0x80;

    // UV-K10 Pro factory bootloader (hold PTT while powering on).
    const K10_BL_BEACON = 0x02C0;
    const K10_BL_UNLOCK = 0x02D8;
    const K10_BL_WRITE = 0x02C1;
    const K10_BL_WRITE_ACK = 0x02C2;
    const K10_APP_BASE = 0x08002000;
    const K10_FLASH_END = 0x08020000;
    const K10_APP_SIZE = K10_FLASH_END - K10_APP_BASE;
    const K10_BLOCK_SIZE = 0x100;
    const K10_FULL_FLASH_SIZE = 0x20000;

    const OBFUS_TBL = new Uint8Array([
        0x16, 0x6c, 0x14, 0xe6, 0x2e, 0x91, 0x0d, 0x40,
        0x21, 0x35, 0xd5, 0x40, 0x13, 0x03, 0xe9, 0x80
    ]);

    // LBJ log zone: 4 × 4 KiB at 0x018000; TNC log zone: 4 × 4 KiB at 0x01C000.
    const LOG_BASE = 0x018000;
    const LOG_SIZE = 0x4000;
    const TNC_LOG_BASE = 0x01C000;
    const TNC_LOG_SIZE = 0x4000;
    // The firmware 0x0739 reply payload is capped at 128 bytes (PY25Q16_RAW_CHUNK_SIZE).
    const READ_CHUNK = 128;
    const COMMAND_TIMEOUT_MS = 2000;
    const COMMAND_RETRIES = 3;
    // 0x073A/0x073C run the erase/program inside the command handler, so the
    // reply only arrives after the flash has finished (tens of ms per sector).
    const FLASH_OP_TIMEOUT_MS = 5000;
    const FLASH_SECTOR = 0x1000;
    const FLASH_CHUNK = 128;
    const DEVICE_INFO_TIMEOUT_MS = 5000;
    const READ_BUFFER_LIMIT = 1 << 20;

    // Calibration layout (UV Studio flash.js): 512 bytes at 0x1E00 for
    // firmware < v5, 0xB000 from v5 on. The radio moves it so a firmware
    // update never overwrites the per-device calibration.
    const CALIB_SIZE = 512;
    const CALIB_CHUNK = 16;
    const CALIB_OFFSET_LEGACY = 0x1E00;
    const CALIB_OFFSET_V5 = 0xB000;
    const EEPROM_TIMEOUT_MS = 3000;

    // Channel-editor access to the same 0x051B/0x051D pair. Reads can take the
    // full 64-byte reply; writes stay on the 16-byte calibration chunk so the
    // firmware's 8-byte programming loop is never asked for a partial block.
    const EEPROM_READ_CHUNK = 64;
    const EEPROM_WRITE_CHUNK = 16;

    const controller = window.UVStudioSerial;
    /* UV Studio's ownership controller hands the page a client handle; every
       acquire / release / operation call goes through it (see js/flash.js). */
    const client = controller
        ? controller.register("tools", { disconnect: disconnectPort })
        : null;

    let port = null;
    let reader = null;
    let writer = null;
    let readBuffer = [];
    let isReading = false;
    let serialReadRevision = 0;
    let session = 0;
    const serialReadWaiters = new Set();

    function emitLog(message, type) {
        window.dispatchEvent(new CustomEvent("lbj:serial-log", {
            detail: { message, type: type || "" }
        }));
    }

    function isSupported() {
        return typeof navigator !== "undefined" && Boolean(navigator.serial);
    }

    // ---- Serial read bookkeeping (so commands can await new bytes) ----------

    function notifySerialRead() {
        serialReadRevision++;
        const waiters = Array.from(serialReadWaiters);
        serialReadWaiters.clear();
        for (const wake of waiters) wake();
    }

    function waitForSerialRead(afterRevision, timeoutMs) {
        if (serialReadRevision !== afterRevision) return Promise.resolve(true);
        return new Promise(resolve => {
            let timer = null;
            const wake = () => {
                clearTimeout(timer);
                resolve(true);
            };
            serialReadWaiters.add(wake);
            timer = setTimeout(() => {
                serialReadWaiters.delete(wake);
                resolve(false);
            }, timeoutMs);
        });
    }

    // ---- Framing -----------------------------------------------------------

    function createMessage(msgType, dataLen) {
        const msg = new Uint8Array(4 + dataLen);
        const view = new DataView(msg.buffer);
        view.setUint16(0, msgType, true);
        view.setUint16(2, dataLen, true);
        return msg;
    }

    function obfuscate(buf, off, size) {
        for (let i = 0; i < size; i++) buf[off + i] ^= OBFUS_TBL[i % OBFUS_TBL.length];
    }

    function calcCRC(buf, off, size) {
        let crc = 0;
        for (let i = 0; i < size; i++) {
            crc ^= (buf[off + i] & 0xff) << 8;
            for (let bit = 0; bit < 8; bit++) {
                crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
            }
        }
        return crc;
    }

    function makePacket(msg) {
        let msgLen = msg.length;
        if (msgLen % 2 !== 0) msgLen++;
        const buf = new Uint8Array(8 + msgLen);
        const view = new DataView(buf.buffer);

        view.setUint16(0, 0xCDAB, true);            // wire: AB CD
        view.setUint16(2, msgLen, true);
        view.setUint16(6 + msgLen, 0xBADC, true);   // wire: DC BA

        for (let i = 0; i < msg.length; i++) buf[4 + i] = msg[i];
        view.setUint16(4 + msgLen, calcCRC(buf, 4, msgLen), true);

        obfuscate(buf, 4, 2 + msgLen);
        return buf;
    }

    function fetchMessage(buf) {
        if (buf.length < 8) return null;

        let packBegin = -1;
        for (let i = 0; i < buf.length - 1; i++) {
            if (buf[i] === 0xab && buf[i + 1] === 0xcd) {
                packBegin = i;
                break;
            }
        }
        if (packBegin === -1) {
            if (buf.length > 0 && buf[buf.length - 1] === 0xab) buf.splice(0, buf.length - 1);
            else buf.length = 0;
            return null;
        }
        if (buf.length - packBegin < 8) return null;

        const msgLen = (buf[packBegin + 3] << 8) | buf[packBegin + 2];
        const packEnd = packBegin + 6 + msgLen;
        if (buf.length < packEnd + 2) return null;

        if (buf[packEnd] !== 0xdc || buf[packEnd + 1] !== 0xba) {
            buf.splice(0, packBegin + 2);
            return null;
        }

        const msgBuf = new Uint8Array(msgLen + 2);
        for (let i = 0; i < msgLen + 2; i++) msgBuf[i] = buf[packBegin + 4 + i];
        obfuscate(msgBuf, 0, msgLen + 2);

        const view = new DataView(msgBuf.buffer);
        const msgType = view.getUint16(0, true);
        const data = msgBuf.slice(4);

        buf.splice(0, packEnd + 2);
        return { msgType, data, rawData: msgBuf };
    }

    async function sendMessage(msg) {
        if (!writer) throw new Error("Not connected.");
        const packet = makePacket(msg);
        await writer.write(packet);
    }

    // ---- Port lifecycle ----------------------------------------------------

    function startReading() {
        if (!reader || isReading) return;
        isReading = true;
        readLoop().catch(error => {
            if (isReading) emitLog(error?.message ?? String(error), "error");
        });
    }

    async function readLoop() {
        let unexpectedlyClosed = false;
        try {
            while (isReading && reader) {
                const { value, done } = await reader.read();
                if (done) {
                    unexpectedlyClosed = isReading;
                    break;
                }
                if (value?.length) {
                    readBuffer.push(...value);
                    if (readBuffer.length > READ_BUFFER_LIMIT) {
                        readBuffer.splice(0, readBuffer.length - READ_BUFFER_LIMIT);
                    }
                    notifySerialRead();
                }
            }
        } catch (error) {
            if (isReading) unexpectedlyClosed = true;
            emitLog(error?.message ?? String(error), "error");
        }
        if (unexpectedlyClosed) void disconnectPort({ reason: "hardware-disconnect" });
    }

    async function connect() {
        if (port) {
            if (writer && reader) return;
            await disconnectPort({ reason: "stale-port" });
        }
        if (!client) {
            throw new Error("The UV Studio serial controller is not loaded.");
        }
        if (!isSupported()) {
            throw new Error("This browser has no Web Serial API — use Chrome or Edge.");
        }

        let acquired = false;
        try {
            await client.acquire({ source: "tools" });
            acquired = true;
            if (!client.isOwner()) {
                throw new Error("The serial port is busy.");
            }

            emitLog("Requesting serial port…", "info");
            const selected = await navigator.serial.requestPort();
            if (!selected) throw new Error("No serial port selected.");
            port = selected;
            emitLog("Opening port…", "info");
            await port.open({ baudRate: BAUDRATE, bufferSize: BUFFER_SIZE });
            if (!port.readable || !port.writable) {
                throw new Error("The selected serial port has no readable/writable stream.");
            }

            reader = port.readable.getReader();
            writer = port.writable.getWriter();
            session++;
            readBuffer = [];

            startReading();
            await new Promise(resolve => setTimeout(resolve, 500));
            client.setState("connected", { reason: "connection-established" });
            emitLog("Connected.", "success");
        } catch (error) {
            const badReader = reader;
            const badWriter = writer;
            const badPort = port;
            isReading = false;
            reader = null;
            writer = null;
            port = null;
            if (badReader || badWriter || badPort) session++;
            notifySerialRead();
            try {
                await controller.closeResources({
                    reader: badReader, writer: badWriter, port: badPort
                });
            } catch (_) { /* best effort */ }
            if (acquired) {
                try { await client.release("connect-failed"); } catch (_) { /* best effort */ }
            }
            const detail = error?.message ? `（${error.message}）` : "";
            const hint = error?.name === "NotFoundError"
                ? "没有选择串口。"
                : "请关闭 UV Studio / K5Viewer 或其他占用串口的页面，确认使用数据线、电台正常开机（不是刷机模式），拔插 USB-C 后再试。";
            const wrapped = new Error(`无法打开串口${detail}。${hint}`);
            wrapped.cause = error;
            throw wrapped;
        }
    }

    async function disconnectPort(context) {
        const hardwareDisconnect = context?.reason === "hardware-disconnect";
        const quiet = hardwareDisconnect ||
            context?.reason === "connect-failed" ||
            context?.reason === "stale-port";
        isReading = false;
        const activeReader = reader;
        const activeWriter = writer;
        const activePort = port;
        reader = null;
        writer = null;
        port = null;
        if (activeReader || activeWriter || activePort) session++;
        notifySerialRead();

        await controller.closeResources({
            reader: activeReader,
            writer: activeWriter,
            port: activePort
        });
        if (!quiet) emitLog("Disconnected.", "info");
    }

    function disconnect() {
        return client.release("operation-complete");
    }

    function assertSession(expected) {
        if (expected !== session) {
            throw Object.assign(new Error("The serial connection changed."), {
                code: "UVSTUDIO_SERIAL_SESSION_CHANGED"
            });
        }
    }

    // ---- Commands ----------------------------------------------------------

    // 0x0514: hand the firmware a session timestamp; it is echoed by every
    // external-flash command. Also yields the firmware name for the UI.
    async function requestDeviceInfo() {
        if (!port || !writer) throw new Error("Not connected.");
        const timestamp = Math.floor(Date.now() / 1000) >>> 0;

        for (let attempt = 0; attempt <= COMMAND_RETRIES; attempt++) {
            assertSession(session);
            readBuffer = [];
            const msg = createMessage(MSG_DEV_INFO_REQ, 4);
            new DataView(msg.buffer).setUint32(4, timestamp, true);
            emitLog(`TX 0x0514 timestamp=${timestamp}`, "info");
            await sendMessage(msg);

            const deadline = performance.now() + DEVICE_INFO_TIMEOUT_MS;
            let revision = serialReadRevision;
            for (;;) {
                const response = fetchMessage(readBuffer);
                if (response && response.msgType === MSG_DEV_INFO_RESP) {
                    let name = "";
                    for (let i = 0; i < response.data.length; i++) {
                        const c = response.data[i];
                        if (c === 0x00 || c === 0xFF) break;
                        if (c >= 32 && c < 127) name += String.fromCharCode(c);
                    }
                    const hardwareModel = response.data.length >= 20 ? response.data[18] : 0;
                    const calibrationFormat = response.data.length >= 20 ? response.data[19] : 0;
                    const isK10 = hardwareModel === K10_CAL_MODEL &&
                        calibrationFormat === K10_CAL_FORMAT;
                    emitLog(`Connected to ${name || "radio"}`, "success");
                    emitLog("时间已推送", "success");
                    return { timestamp, name, hardwareModel, calibrationFormat, isK10 };
                }
                const remaining = deadline - performance.now();
                if (remaining <= 0) break;
                const received = await waitForSerialRead(revision, remaining);
                revision = serialReadRevision;
                if (!received) break;
            }
        }
        throw new Error("The radio did not answer 0x0514 (external flash access unavailable?).");
    }

    async function waitForExternalFlashResponse(responseType, address, timeoutMs, activeSession) {
        let revision = serialReadRevision;
        const deadline = performance.now() + timeoutMs;

        for (;;) {
            assertSession(activeSession);

            for (;;) {
                const buffered = readBuffer.length;
                const response = fetchMessage(readBuffer);
                if (response && response.msgType === responseType && response.data.length >= 4) {
                    const view = new DataView(
                        response.data.buffer, response.data.byteOffset, response.data.byteLength);
                    if (view.getUint32(0, true) === address) return response;
                }
                if (response === null && readBuffer.length === buffered) break;
            }

            const remaining = deadline - performance.now();
            if (remaining <= 0) return null;
            const received = await waitForSerialRead(revision, remaining);
            revision = serialReadRevision;
            if (!received) return null;
        }
    }

    async function exchangeExternalFlashMessage(
        msg, responseType, address, timeoutMs, retries = COMMAND_RETRIES
    ) {
        const activeSession = session;
        for (let attempt = 0; attempt <= retries; attempt++) {
            assertSession(activeSession);
            readBuffer = [];
            await sendMessage(msg);
            const response = await waitForExternalFlashResponse(
                responseType, address, timeoutMs, activeSession);
            if (response) return response;
            if (attempt < retries) {
                emitLog(`Retry ${attempt + 1} @ 0x${address.toString(16).toUpperCase()}`, "info");
            }
        }
        return null;
    }

    // 0x0738: read `length` bytes of external flash at a true physical address.
    async function readExternalFlashChunk(address, length, timestamp) {
        const msg = createMessage(MSG_READ_FLASH, 10);
        const view = new DataView(msg.buffer);
        view.setUint32(4, address, true);
        view.setUint16(8, length, true);
        view.setUint32(10, timestamp, true);

        const response = await exchangeExternalFlashMessage(
            msg, MSG_READ_FLASH_RESP, address, COMMAND_TIMEOUT_MS
        );
        if (!response || response.data.length < 7) {
            throw new Error(`Read failed at 0x${address.toString(16).toUpperCase()}`);
        }
        const dataView = new DataView(
            response.data.buffer, response.data.byteOffset, response.data.byteLength);
        const responseSize = dataView.getUint16(4, true);
        if (response.data[6] !== 0 || responseSize !== length ||
            response.data.length < 7 + length) {
            throw new Error(`Read failed at 0x${address.toString(16).toUpperCase()}`);
        }
        return response.data.slice(7, 7 + length);
    }

    // A firmware without external-flash access never answers 0x0738.
    async function hasExternalFlashSupport(timestamp) {
        try {
            await readExternalFlashChunk(LOG_BASE, 1, timestamp);
            return true;
        } catch (error) {
            if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED" || !port) throw error;
            return false;
        }
    }

    // ---- External-flash erase / program / CRC (0x073A..0x073F) -------------
    // Used by the font writer. The firmware refuses 0x010000 (calibration) and
    // any unaligned erase; lengths above PY25Q16_RAW_CHUNK_SIZE are rejected.

    function flashAddress(address) {
        return `0x${address.toString(16).toUpperCase()}`;
    }

    async function eraseExternalFlashSector(address, timestamp) {
        const msg = createMessage(MSG_ERASE_FLASH, 8);
        const view = new DataView(msg.buffer);
        view.setUint32(4, address, true);
        view.setUint32(8, timestamp, true);

        const response = await exchangeExternalFlashMessage(
            msg, MSG_ERASE_FLASH_RESP, address, FLASH_OP_TIMEOUT_MS
        );
        if (!response || response.data.length < 5 || response.data[4] !== 0) {
            throw new Error(`Erase failed at ${flashAddress(address)}`);
        }
    }

    async function writeExternalFlashChunk(address, data, timestamp) {
        const length = data.length;
        if (length === 0 || length > FLASH_CHUNK || length % 2 !== 0) {
            throw new Error(`Invalid write length ${length} at ${flashAddress(address)}`);
        }

        const msg = createMessage(MSG_WRITE_FLASH, 10 + length);
        const view = new DataView(msg.buffer);
        view.setUint32(4, address, true);
        view.setUint16(8, length, true);
        view.setUint32(10, timestamp, true);
        msg.set(data, 14);

        const response = await exchangeExternalFlashMessage(
            msg, MSG_WRITE_FLASH_RESP, address, FLASH_OP_TIMEOUT_MS
        );
        if (!response || response.data.length < 7) {
            throw new Error(`Write failed at ${flashAddress(address)}`);
        }
        const reply = new DataView(
            response.data.buffer, response.data.byteOffset, response.data.byteLength);
        if (reply.getUint16(4, true) !== length || response.data[6] !== 0) {
            throw new Error(`Write failed at ${flashAddress(address)}`);
        }
    }

    async function readExternalFlashCrc32(address, length, timestamp) {
        if (length === 0 || length > FLASH_SECTOR) {
            throw new Error(`Invalid CRC length ${length} at ${flashAddress(address)}`);
        }

        const msg = createMessage(MSG_CRC_FLASH, 12);
        const view = new DataView(msg.buffer);
        view.setUint32(4, address, true);
        view.setUint32(8, length, true);
        view.setUint32(12, timestamp, true);

        const response = await exchangeExternalFlashMessage(
            msg, MSG_CRC_FLASH_RESP, address, FLASH_OP_TIMEOUT_MS
        );
        if (!response || response.data.length < 13) {
            throw new Error(`CRC failed at ${flashAddress(address)}`);
        }
        const reply = new DataView(
            response.data.buffer, response.data.byteOffset, response.data.byteLength);
        if (reply.getUint32(4, true) !== length || response.data[12] !== 0) {
            throw new Error(`CRC failed at ${flashAddress(address)}`);
        }
        return reply.getUint32(8, true) >>> 0;
    }

    // ---- The LBJ / TNC zone walks -----------------------------------------

    async function readRegionImage(base, size, timestamp, onProgress) {
        const image = new Uint8Array(size);
        for (let offset = 0; offset < size; offset += READ_CHUNK) {
            const length = Math.min(READ_CHUNK, size - offset);
            image.set(await readExternalFlashChunk(base + offset, length, timestamp), offset);
            if (onProgress) onProgress((offset + length) / size);
        }
        return image;
    }

    async function readLog(timestamp, onProgress) {
        return readRegionImage(LOG_BASE, LOG_SIZE, timestamp, onProgress);
    }

    async function readTncLog(timestamp, onProgress) {
        return readRegionImage(TNC_LOG_BASE, TNC_LOG_SIZE, timestamp, onProgress);
    }

    // ---- Calibration (EEPROM) ----------------------------------------------

    // Firmware name from 0x0514, e.g. "F4HWN v5.5.0" → 0xB000. Names without
    // a version fall back to the legacy offset, exactly like UV Studio.
    function calibrationOffset(deviceName) {
        const match = /v(\d+(?:\.\d+)*)/i.exec(String(deviceName || ""));
        if (!match) return CALIB_OFFSET_LEGACY;
        const major = Number.parseInt(match[1].split(".")[0], 10);
        return major >= 5 ? CALIB_OFFSET_V5 : CALIB_OFFSET_LEGACY;
    }

    function calibrationError(offset) {
        const error = new Error(`EEPROM error at 0x${offset.toString(16).toUpperCase()}.`);
        error.code = "EEPROM_ERROR";
        error.offset = offset;
        return error;
    }

    // Request payload: offset u16 @0, length u16 @2, timestamp u32 @4.
    function calibrationRequest(offset, length, timestamp) {
        const data = new Uint8Array(8);
        const view = new DataView(data.buffer);
        view.setUint16(0, offset, true);
        view.setUint16(2, length, true);
        view.setUint32(4, timestamp, true);
        return data;
    }

    // 0x051B → 0x051C: reply is offset u16 @0, size u8 @2, data @4.
    async function readCalibrationChunk(offset, length, timestamp) {
        const response = await exchange(
            MSG_READ_EEPROM, calibrationRequest(offset, length, timestamp),
            MSG_READ_EEPROM_RESP, EEPROM_TIMEOUT_MS);
        if (!response || response.length < 4 + length) throw calibrationError(offset);
        const view = new DataView(
            response.buffer, response.byteOffset, response.byteLength);
        if (view.getUint16(0, true) !== offset || response[2] !== length) {
            throw calibrationError(offset);
        }
        return response.slice(4, 4 + length);
    }

    async function readCalibration(timestamp, offset, onProgress) {
        const image = new Uint8Array(CALIB_SIZE);
        for (let position = 0; position < CALIB_SIZE; position += CALIB_CHUNK) {
            const chunk = await readCalibrationChunk(offset + position, CALIB_CHUNK, timestamp);
            image.set(chunk, position);
            if (onProgress) onProgress((position + CALIB_CHUNK) / CALIB_SIZE);
        }
        return image;
    }

    // 0x051D → 0x051E: offset u16 @0, length u16 @2, commit flag @3,
    // timestamp u32 @4, 16 data bytes @8 (24-byte payload).
    async function writeCalibrationChunk(offset, timestamp, chunk) {
        const data = new Uint8Array(24);
        const view = new DataView(data.buffer);
        view.setUint16(0, offset, true);
        view.setUint16(2, CALIB_CHUNK, true);
        data[3] = 1;
        view.setUint32(4, timestamp, true);
        data.set(chunk, 8);

        const response = await exchange(
            MSG_WRITE_EEPROM, data, MSG_WRITE_EEPROM_RESP, EEPROM_TIMEOUT_MS);
        if (!response || response.length < 2) throw calibrationError(offset);
        const viewResponse = new DataView(
            response.buffer, response.byteOffset, response.byteLength);
        if (viewResponse.getUint16(0, true) !== offset) throw calibrationError(offset);
    }

    async function writeCalibration(image, timestamp, offset, onProgress) {
        if (image.length !== CALIB_SIZE) {
            throw new Error(`Calibration image must be ${CALIB_SIZE} bytes.`);
        }
        for (let position = 0; position < CALIB_SIZE; position += CALIB_CHUNK) {
            await writeCalibrationChunk(
                offset + position, timestamp, image.subarray(position, position + CALIB_CHUNK));
            if (onProgress) onProgress((position + CALIB_CHUNK) / CALIB_SIZE);
        }
    }

    // ---- UV-K10 Pro calibration (RFPARA, 0x0770..0x0779) -------------------

    function crc32(bytes) {
        let crc = 0xFFFFFFFF;
        for (let i = 0; i < bytes.length; i++) {
            crc ^= bytes[i];
            for (let k = 0; k < 8; k++) {
                crc = (crc & 1) ? (0xEDB88320 ^ (crc >>> 1)) : (crc >>> 1);
            }
        }
        return (crc ^ 0xFFFFFFFF) >>> 0;
    }

    async function k10CalibrationExchange(msgType, data, responseType, timeoutMs) {
        let lastError = null;
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                return await exchange(msgType, data, responseType, timeoutMs);
            } catch (error) {
                lastError = error;
                if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED") throw error;
            }
        }
        throw lastError || new Error(`No reply to 0x${msgType.toString(16).toUpperCase()}.`);
    }

    function k10CalibrationStatus(reply, statusOffset, operation) {
        if (!reply || reply.length <= statusOffset) {
            throw new Error(`Invalid UV-K10 Pro calibration ${operation} reply.`);
        }
        if (reply[statusOffset] !== 0) {
            throw new Error(`UV-K10 Pro calibration ${operation} failed (status ${reply[statusOffset]}).`);
        }
    }

    async function k10CalibrationInfo(timestamp, timeoutMs = 2500) {
        const payload = new Uint8Array(4);
        new DataView(payload.buffer).setUint32(0, timestamp >>> 0, true);
        const reply = await k10CalibrationExchange(
            MSG_K10_CAL_INFO, payload, MSG_K10_CAL_INFO_RESP, timeoutMs);
        k10CalibrationStatus(reply, 24, "info");
        const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        const info = {
            magic: view.getUint32(0, true) >>> 0,
            protocol: reply[4],
            modelId: reply[5],
            formatId: reply[6],
            physicalBase: view.getUint32(8, true) >>> 0,
            size: view.getUint32(12, true) >>> 0,
            sectorSpan: view.getUint32(16, true) >>> 0,
            crc32: view.getUint32(20, true) >>> 0
        };
        if (info.magic !== K10_CAL_MAGIC || info.protocol !== K10_CAL_PROTOCOL ||
            info.modelId !== K10_CAL_MODEL || info.formatId !== K10_CAL_FORMAT ||
            info.physicalBase !== K10_CAL_BASE || info.size !== K10_CAL_SIZE ||
            info.sectorSpan !== K10_CAL_SIZE) {
            throw new Error("The connected radio returned an incompatible K10 calibration map.");
        }
        return info;
    }

    async function readK10Calibration(timestamp, onProgress) {
        const info = await k10CalibrationInfo(timestamp);
        const image = new Uint8Array(K10_CAL_SIZE);
        for (let offset = 0; offset < K10_CAL_SIZE; offset += K10_CAL_CHUNK) {
            const len = Math.min(K10_CAL_CHUNK, K10_CAL_SIZE - offset);
            const payload = new Uint8Array(10);
            const pv = new DataView(payload.buffer);
            pv.setUint32(0, offset, true);
            pv.setUint16(4, len, true);
            pv.setUint32(6, timestamp >>> 0, true);
            const reply = await k10CalibrationExchange(
                MSG_K10_CAL_READ, payload, MSG_K10_CAL_READ_RESP, 2500);
            k10CalibrationStatus(reply, 6, "read");
            const rv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
            if ((rv.getUint32(0, true) >>> 0) !== offset ||
                rv.getUint16(4, true) !== len || reply.length < 7 + len) {
                throw new Error(`Invalid UV-K10 Pro calibration chunk at 0x${offset.toString(16).toUpperCase()}.`);
            }
            image.set(reply.slice(7, 7 + len), offset);
            if (onProgress) onProgress((offset + len) / K10_CAL_SIZE);
        }
        if (crc32(image) !== info.crc32) {
            throw new Error("UV-K10 Pro calibration CRC mismatch after backup.");
        }
        return image;
    }

    async function writeK10Calibration(image, timestamp, onProgress) {
        if (!(image instanceof Uint8Array) || image.length !== K10_CAL_SIZE) {
            throw new Error(`UV-K10 Pro calibration image must be ${K10_CAL_SIZE} bytes.`);
        }
        const expectedCrc = crc32(image);

        const begin = new Uint8Array(12);
        const bv = new DataView(begin.buffer);
        bv.setUint32(0, image.length, true);
        bv.setUint32(4, expectedCrc, true);
        bv.setUint32(8, timestamp >>> 0, true);
        const beginReply = await k10CalibrationExchange(
            MSG_K10_CAL_BEGIN, begin, MSG_K10_CAL_BEGIN_RESP, 15000);
        k10CalibrationStatus(beginReply, 4, "stage erase");

        for (let offset = 0; offset < image.length; offset += K10_CAL_CHUNK) {
            const len = Math.min(K10_CAL_CHUNK, image.length - offset);
            const payload = new Uint8Array(10 + len);
            const pv = new DataView(payload.buffer);
            pv.setUint32(0, offset, true);
            pv.setUint16(4, len, true);
            pv.setUint32(6, timestamp >>> 0, true);
            payload.set(image.subarray(offset, offset + len), 10);
            const reply = await k10CalibrationExchange(
                MSG_K10_CAL_WRITE, payload, MSG_K10_CAL_WRITE_RESP, 2500);
            k10CalibrationStatus(reply, 6, "stage write");
            const rv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
            if ((rv.getUint32(0, true) >>> 0) !== offset ||
                rv.getUint16(4, true) !== len) {
                throw new Error(`Incomplete UV-K10 Pro calibration write at 0x${offset.toString(16).toUpperCase()}.`);
            }
            if (onProgress) onProgress((offset + len) / image.length);
        }

        const commit = new Uint8Array(8);
        const cv = new DataView(commit.buffer);
        cv.setUint32(0, expectedCrc, true);
        cv.setUint32(4, timestamp >>> 0, true);
        const commitReply = await k10CalibrationExchange(
            MSG_K10_CAL_COMMIT, commit, MSG_K10_CAL_COMMIT_RESP, 15000);
        k10CalibrationStatus(commitReply, 4, "commit");
        const actualCrc = new DataView(
            commitReply.buffer, commitReply.byteOffset, commitReply.byteLength
        ).getUint32(0, true) >>> 0;
        if (actualCrc !== expectedCrc) {
            throw new Error("UV-K10 Pro calibration verification failed after restore.");
        }
    }

    // ---- Generic EEPROM ranges (channel editor) -----------------------------

    async function readEepromRange(offset, length, timestamp, onProgress) {
        const image = new Uint8Array(length);
        for (let position = 0; position < length; position += EEPROM_READ_CHUNK) {
            const chunkLength = Math.min(EEPROM_READ_CHUNK, length - position);
            let chunk = null;
            for (let attempt = 0; attempt < 4; attempt++) {
                try {
                    chunk = await readCalibrationChunk(
                        offset + position, chunkLength, timestamp);
                    break;
                } catch (error) {
                    if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED" || attempt === 3) {
                        throw error;
                    }
                    await new Promise(resolve => setTimeout(resolve, 40));
                }
            }
            image.set(chunk, position);
            if (onProgress) onProgress((position + chunkLength) / length);
        }
        return image;
    }

    async function writeEepromChunk(offset, timestamp, chunk) {
        const data = new Uint8Array(8 + chunk.length);
        const view = new DataView(data.buffer);
        view.setUint16(0, offset, true);
        view.setUint16(2, chunk.length, true);
        data[3] = 1;
        view.setUint32(4, timestamp, true);
        data.set(chunk, 8);

        const response = await exchange(
            MSG_WRITE_EEPROM, data, MSG_WRITE_EEPROM_RESP, EEPROM_TIMEOUT_MS);
        if (!response || response.length < 2) throw calibrationError(offset);
        const viewResponse = new DataView(
            response.buffer, response.byteOffset, response.byteLength);
        if (viewResponse.getUint16(0, true) !== offset) throw calibrationError(offset);
    }

    async function writeEepromRange(offset, timestamp, bytes, onProgress) {
        for (let position = 0; position < bytes.length; position += EEPROM_WRITE_CHUNK) {
            const chunk = bytes.subarray(
                position, Math.min(position + EEPROM_WRITE_CHUNK, bytes.length));
            await writeEepromChunk(offset + position, timestamp, chunk);
            if (onProgress) onProgress((position + chunk.length) / bytes.length);
        }
    }

    // ---- Generic request/response -------------------------------------------

    /* Send one command and wait for its reply type. `data` is the payload after
       the 4-byte message header; `readBuffer` is cleared first, exactly like
       UV Studio's slotCommand/appCommand helpers. */
    async function exchange(msgType, data, responseType, timeoutMs) {
        if (!port) throw new Error("Not connected.");
        const activeSession = session;
        readBuffer = [];

        const message = createMessage(msgType, data ? data.length : 0);
        if (data && data.length) message.set(data, 4);
        await sendMessage(message);

        let revision = serialReadRevision;
        const deadline = performance.now() + timeoutMs;
        for (;;) {
            assertSession(activeSession);
            for (;;) {
                const buffered = readBuffer.length;
                const response = fetchMessage(readBuffer);
                if (response && response.msgType === responseType) return response.data;
                if (response === null && readBuffer.length === buffered) break;
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0) break;
            const received = await waitForSerialRead(revision, remaining);
            revision = serialReadRevision;
            if (!received) break;
        }
        throw new Error(`No reply to 0x${msgType.toString(16).toUpperCase()}.`);
    }

    // ---- Firmware slots ------------------------------------------------------

    function slotInfo(slot) {
        return exchange(MSG_SLOT_INFO, Uint8Array.of(slot), MSG_SLOT_INFO_RESP, 3000);
    }

    function slotErase(slot, timestamp) {
        const data = new Uint8Array(6);
        data[0] = slot;
        new DataView(data.buffer).setUint32(2, timestamp, true);
        return exchange(MSG_SLOT_ERASE, data, MSG_SLOT_ERASE_RESP, 30000);
    }

    function slotResetConfig(slot, timestamp) {
        const data = new Uint8Array(6);
        data[0] = slot;
        new DataView(data.buffer).setUint32(2, timestamp, true);
        return exchange(MSG_PROFILE_ERASE, data, MSG_PROFILE_ERASE_RESP, 30000);
    }

    function slotWriteChunk(slot, offset, timestamp, chunk) {
        const data = new Uint8Array(12 + chunk.length);
        const view = new DataView(data.buffer);
        data[0] = slot;
        view.setUint32(2, offset, true);
        view.setUint16(6, chunk.length, true);
        view.setUint32(8, timestamp, true);
        data.set(chunk, 12);
        return exchange(MSG_SLOT_WRITE, data, MSG_SLOT_WRITE_RESP, 1500);
    }

    /* Programming the same bytes onto already-erased NOR flash is idempotent, so
       a lost or garbled reply is recovered by re-sending the chunk. */
    async function slotWriteChunkRetry(slot, offset, timestamp, chunk, onRetry) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await slotWriteChunk(slot, offset, timestamp, chunk);
            } catch (error) {
                if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED" || attempt >= 4) throw error;
                if (onRetry) onRetry(attempt + 1);
                await new Promise(resolve => setTimeout(resolve, 60));
            }
        }
    }

    function slotValidate(slot) {
        return exchange(MSG_SLOT_VALIDATE, Uint8Array.of(slot), MSG_SLOT_VALIDATE_RESP, 20000);
    }

    // ---- Overlay apps --------------------------------------------------------

    function appInfo(slot) {
        return exchange(MSG_APP_INFO, Uint8Array.of(slot), MSG_APP_INFO_RESP, 3000);
    }

    function appErase(slot, timestamp) {
        const data = new Uint8Array(6);
        data[0] = slot;
        new DataView(data.buffer).setUint32(2, timestamp, true);
        return exchange(MSG_APP_ERASE, data, MSG_APP_ERASE_RESP, 30000);
    }

    function appWriteChunk(slot, offset, timestamp, chunk) {
        const data = new Uint8Array(12 + chunk.length);
        const view = new DataView(data.buffer);
        data[0] = slot;
        view.setUint32(2, offset, true);
        view.setUint16(6, chunk.length, true);
        view.setUint32(8, timestamp, true);
        data.set(chunk, 12);
        return exchange(MSG_APP_WRITE, data, MSG_APP_WRITE_RESP, 1500);
    }

    async function appWriteChunkRetry(slot, offset, timestamp, chunk, onRetry) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await appWriteChunk(slot, offset, timestamp, chunk);
            } catch (error) {
                if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED" || attempt >= 4) throw error;
                if (onRetry) onRetry(attempt + 1);
                await new Promise(resolve => setTimeout(resolve, 60));
            }
        }
    }

    function appValidate(slot) {
        return exchange(MSG_APP_VALIDATE, Uint8Array.of(slot), MSG_APP_VALIDATE_RESP, 20000);
    }

    // Upstream v8 0x0732: Data[1] selects what is erased: 0 = the header page
    // (settings kept), 1 = the exact slot, 2 = the pages the map lists.
    function appEraseMode(slot, timestamp, mode) {
        const data = new Uint8Array(6);
        data[0] = slot;
        data[1] = mode;
        new DataView(data.buffer).setUint32(2, timestamp, true);
        return exchange(MSG_APP_ERASE, data, MSG_APP_ERASE_RESP, 30000);
    }

    // Upstream v8 0x0760: read at a logical slot offset through the page map.
    // Reply: slot, status, length (u16), offset (u32), data.
    async function appReadChunk(slot, offset, length, timestamp) {
        const data = new Uint8Array(12);
        const view = new DataView(data.buffer);
        data[0] = slot;
        view.setUint32(2, offset, true);
        view.setUint16(6, length, true);
        view.setUint32(8, timestamp, true);
        const reply = await exchange(MSG_APP_READ, data, MSG_APP_READ_RESP, 3000);
        if (!reply || reply.length < 8 || reply[1] !== 0) {
            throw new Error(`Read failed at slot ${slot} offset 0x${offset.toString(16)}`);
        }
        const rv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        return reply.slice(8, 8 + Math.min(rv.getUint16(2, true), length));
    }

    function appSetOrder(slot, order, timestamp) {
        const data = new Uint8Array(6);
        data[0] = slot;
        data[1] = order;
        new DataView(data.buffer).setUint32(2, timestamp, true);
        return exchange(MSG_APP_ORDER, data, MSG_APP_ORDER_RESP, 10000);
    }

    // ---- RailRadio K10 external assets (0x0742..0x0749) --------------------
    // Offsets used by erase/write/read are relative to the asset region base
    // returned by 0x0743 (0x160000 on RailRadio), not absolute flash addresses.

    async function assetInfo() {
        const reply = await exchange(MSG_ASSET_INFO, null, MSG_ASSET_INFO_RESP, 3000);
        if (!reply || reply.length < 12) {
            throw new Error("K10 firmware does not answer 0x0742 (RailRadio asset access).");
        }
        const view = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        return {
            base: view.getUint32(0, true) >>> 0,
            size: view.getUint32(4, true) >>> 0,
            sector: view.getUint16(8, true),
            chunk: view.getUint16(10, true)
        };
    }

    async function assetEraseSector(offset, timestamp) {
        const data = new Uint8Array(8);
        const view = new DataView(data.buffer);
        view.setUint32(0, offset, true);
        view.setUint32(4, timestamp, true);
        const reply = await exchange(MSG_ASSET_ERASE, data, MSG_ASSET_ERASE_RESP, 5000);
        if (!reply || reply.length < 5) {
            throw new Error(`K10 asset erase failed at offset 0x${offset.toString(16).toUpperCase()}.`);
        }
        const rv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        if ((rv.getUint32(0, true) >>> 0) !== (offset >>> 0) || reply[4] !== 0) {
            throw new Error(`K10 asset erase failed at offset 0x${offset.toString(16).toUpperCase()} (status ${reply[4]}).`);
        }
    }

    async function assetWriteChunk(offset, data, timestamp) {
        if (!data || data.length === 0 || data.length > 128) {
            throw new Error(`Invalid K10 asset write length ${data ? data.length : 0}.`);
        }
        const payload = new Uint8Array(10 + data.length);
        const view = new DataView(payload.buffer);
        view.setUint32(0, offset, true);
        view.setUint16(4, data.length, true);
        view.setUint32(6, timestamp, true);
        payload.set(data, 10);
        const reply = await exchange(MSG_ASSET_WRITE, payload, MSG_ASSET_WRITE_RESP, 5000);
        if (!reply || reply.length < 7) {
            throw new Error(`K10 asset write failed at offset 0x${offset.toString(16).toUpperCase()}.`);
        }
        const rv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        if ((rv.getUint32(0, true) >>> 0) !== (offset >>> 0) ||
            rv.getUint16(4, true) !== data.length || reply[6] !== 0) {
            throw new Error(`K10 asset write failed at offset 0x${offset.toString(16).toUpperCase()} (status ${reply[6]}).`);
        }
    }

    async function assetWriteChunkRetry(offset, data, timestamp, onRetry) {
        for (let attempt = 0; ; attempt++) {
            try {
                return await assetWriteChunk(offset, data, timestamp);
            } catch (error) {
                if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED" || attempt >= 4) throw error;
                if (onRetry) onRetry(attempt + 1);
                await new Promise(resolve => setTimeout(resolve, 60));
            }
        }
    }

    async function assetReadChunk(offset, length) {
        if (!length || length > 128) {
            throw new Error(`Invalid K10 asset read length ${length}.`);
        }
        const data = new Uint8Array(6);
        const view = new DataView(data.buffer);
        view.setUint32(0, offset, true);
        view.setUint16(4, length, true);
        const reply = await exchange(MSG_ASSET_READ, data, MSG_ASSET_READ_RESP, 5000);
        if (!reply || reply.length < 7) {
            throw new Error(`K10 asset read failed at offset 0x${offset.toString(16).toUpperCase()}.`);
        }
        const rv = new DataView(reply.buffer, reply.byteOffset, reply.byteLength);
        if ((rv.getUint32(0, true) >>> 0) !== (offset >>> 0) ||
            rv.getUint16(4, true) !== length || reply[6] !== 0 || reply.length < 7 + length) {
            throw new Error(`K10 asset read failed at offset 0x${offset.toString(16).toUpperCase()} (status ${reply[6]}).`);
        }
        return reply.slice(7, 7 + length);
    }

    // ---- UV-K10 Pro factory bootloader --------------------------------------
    // The K10 bootloader uses the same AB CD/XOR framing, but CRC16/X25 and
    // its own command set: 0x02c0 beacon, 0x02d8 unlock, 0x02c1 write,
    // 0x02c2 ack.  The application always receives the full 120 KiB region
    // padded with 0xFF (480 x 256-byte blocks).

    function crc16X25(bytes) {
        let crc = 0xFFFF;
        for (let i = 0; i < bytes.length; i++) {
            crc ^= bytes[i];
            for (let bit = 0; bit < 8; bit++) {
                crc = (crc & 1) ? ((crc >>> 1) ^ 0x8408) : (crc >>> 1);
            }
        }
        return (~crc) & 0xFFFF;
    }

    function encodeK10Packet(msg) {
        const payloadLength = msg.length + (msg.length & 1);
        const clearBody = new Uint8Array(payloadLength + 2);
        clearBody.set(msg, 0);
        const crc = crc16X25(clearBody.subarray(0, payloadLength));
        clearBody[payloadLength] = crc & 0xFF;
        clearBody[payloadLength + 1] = (crc >> 8) & 0xFF;
        for (let i = 0; i < clearBody.length; i++) {
            clearBody[i] ^= OBFUS_TBL[i % OBFUS_TBL.length];
        }
        const packet = new Uint8Array(payloadLength + 8);
        packet[0] = 0xAB;
        packet[1] = 0xCD;
        packet[2] = payloadLength & 0xFF;
        packet[3] = (payloadLength >> 8) & 0xFF;
        packet.set(clearBody, 4);
        packet[packet.length - 2] = 0xDC;
        packet[packet.length - 1] = 0xBA;
        return packet;
    }

    function decodeK10Packet() {
        if (readBuffer.length < 8) return null;
        let start = -1;
        for (let i = 0; i < readBuffer.length - 1; i++) {
            if (readBuffer[i] === 0xAB && readBuffer[i + 1] === 0xCD) {
                start = i;
                break;
            }
        }
        if (start < 0) {
            if (readBuffer.length && readBuffer[readBuffer.length - 1] === 0xAB) {
                readBuffer.splice(0, readBuffer.length - 1);
            } else {
                readBuffer.length = 0;
            }
            return null;
        }
        if (start > 0) readBuffer.splice(0, start);
        if (readBuffer.length < 4) return null;

        const payloadLength = readBuffer[2] | (readBuffer[3] << 8);
        if (payloadLength < 4 || payloadLength > 0x7F8) {
            readBuffer.splice(0, 1);
            return { invalid: true };
        }
        const total = payloadLength + 8;
        if (readBuffer.length < total) return null;
        if (readBuffer[total - 2] !== 0xDC || readBuffer[total - 1] !== 0xBA) {
            readBuffer.splice(0, 1);
            return { invalid: true };
        }

        const clearBody = new Uint8Array(payloadLength + 2);
        for (let i = 0; i < clearBody.length; i++) {
            clearBody[i] = readBuffer[4 + i] ^ OBFUS_TBL[i % OBFUS_TBL.length];
        }
        const payload = clearBody.slice(0, payloadLength);
        const receivedCrc = clearBody[payloadLength] | (clearBody[payloadLength + 1] << 8);
        const calculatedCrc = crc16X25(payload);
        const placeholderCrc = receivedCrc === 0xFFFF ||
            (readBuffer[total - 4] === 0xFF && readBuffer[total - 3] === 0xFF);
        readBuffer.splice(0, total);
        if (!placeholderCrc && receivedCrc !== calculatedCrc) return { invalid: true };

        const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        const msgType = view.getUint16(0, true);
        const dataLength = view.getUint16(2, true);
        if (dataLength > payloadLength - 4) return { invalid: true };
        return {
            msgType,
            data: payload.slice(4, 4 + dataLength),
            payload
        };
    }

    function takeBootloaderType() {
        if (readBuffer.length < 8) return null;
        let start = -1;
        for (let i = 0; i < readBuffer.length - 1; i++) {
            if (readBuffer[i] === 0xAB && readBuffer[i + 1] === 0xCD) {
                start = i;
                break;
            }
        }
        if (start < 0) {
            if (readBuffer.length && readBuffer[readBuffer.length - 1] === 0xAB) {
                readBuffer.splice(0, readBuffer.length - 1);
            } else {
                readBuffer.length = 0;
            }
            return null;
        }
        if (start > 0) readBuffer.splice(0, start);
        if (readBuffer.length < 4) return null;
        const payloadLength = readBuffer[2] | (readBuffer[3] << 8);
        if (payloadLength < 4 || payloadLength > 0x7F8) {
            readBuffer.splice(0, 1);
            return { invalid: true };
        }
        const total = payloadLength + 8;
        if (readBuffer.length < total) return null;
        if (readBuffer[total - 2] !== 0xDC || readBuffer[total - 1] !== 0xBA) {
            readBuffer.splice(0, 1);
            return { invalid: true };
        }
        const body0 = readBuffer[4] ^ OBFUS_TBL[0];
        const body1 = readBuffer[5] ^ OBFUS_TBL[1];
        readBuffer.splice(0, total);
        return { msgType: body0 | (body1 << 8) };
    }

    /* Wait for either bootloader's first beacon.  Returns "k10" or "k1". */
    async function detectBootloader(onLog) {
        const log = onLog || (() => {});
        const deadline = performance.now() + 7000;
        while (performance.now() < deadline) {
            for (;;) {
                const info = takeBootloaderType();
                if (!info) break;
                if (info.invalid) continue;
                if (info.msgType === K10_BL_BEACON) return "k10";
                if (info.msgType === MSG_NOTIFY_DEV_INFO) return "k1";
            }
            await sleep(10);
        }
        log("Bootloader not detected.", "error");
        throw new Error("The radio did not announce itself. Is it in DFU mode (hold PTT while powering on)?");
    }

    async function sendK10Message(msg) {
        if (!writer) throw new Error("Not connected.");
        await writer.write(encodeK10Packet(msg));
    }

    async function waitForK10Message(predicate, timeoutMs) {
        const deadline = performance.now() + timeoutMs;
        for (;;) {
            for (;;) {
                const message = decodeK10Packet();
                if (!message) break;
                if (!message.invalid && predicate(message)) return message;
            }
            const remaining = deadline - performance.now();
            if (remaining <= 0) throw new Error("K10 bootloader timeout.");
            await sleep(Math.min(10, remaining));
        }
    }

    async function waitForK10Bootloader(onLog) {
        const log = onLog || (() => {});
        let last = null;
        for (let count = 0; count < 5; count++) {
            last = await waitForK10Message(
                message => message.msgType === K10_BL_BEACON && message.data.length >= 32,
                6000).catch(() => {
                    log("Bootloader not detected.", "error");
                    throw new Error("The radio did not announce itself. Is it in K10 bootloader mode (hold PTT while powering on)?");
                });
        }
        const uid = last.data.slice(0, 16);
        const versionBytes = last.data.slice(16, 32);
        let end = versionBytes.length;
        const zero = versionBytes.indexOf(0);
        if (zero >= 0) end = zero;
        const blVersion = new TextDecoder().decode(versionBytes.slice(0, end));
        if (!/^\d+/.test(blVersion) || Number.parseInt(blVersion, 10) < 8) {
            throw new Error(`Unsupported UV-K10 Pro bootloader version ${blVersion}.`);
        }
        return { uid, blVersion };
    }

    async function performK10Handshake(blVersion, onLog) {
        const log = onLog || (() => {});
        const prefix = String(blVersion || "").slice(0, 4) || "*";
        for (let attempt = 0; attempt < 3; attempt++) {
            await waitForK10Message(message => message.msgType === K10_BL_BEACON, 1500);
            const unlock = createMessage(K10_BL_UNLOCK, 4);
            const bytes = new TextEncoder().encode(prefix);
            for (let i = 0; i < Math.min(bytes.length, 4); i++) unlock[4 + i] = bytes[i];
            await sendK10Message(unlock);
            await sleep(50);
        }
        await sleep(200);
        log("Handshake complete.", "success");
    }

    function prepareK10Firmware(input) {
        const data = input instanceof Uint8Array ? input : new Uint8Array(input);
        let app = data;
        // Official CPS images wrap the raw app in Quansheng's packed container
        // (version block at 0x2000, XOR, trailing CRC16/XMODEM). Unpack it with
        // the shared codec before the vector/link validation below; raw images
        // still work for local files.
        const codec = window.UVTOOLS_K5_FIRMWARE ||
            (typeof globalThis !== "undefined" ? globalThis.UVTOOLS_K5_FIRMWARE : null);
        if (codec && typeof codec.isPacked === "function" && codec.isPacked(app)) {
            const unpacked = codec.unpack(app);
            if (/^\*[\x20-\x7e]+$/.test(unpacked.version || "")) app = unpacked.image;
        }
        if (app.length === K10_FULL_FLASH_SIZE) {
            app = app.slice(K10_APP_BASE - 0x08000000);
        }
        if (app.length < 8 || app.length > K10_APP_SIZE) {
            throw new Error(`UV-K10 Pro firmware must be 8..${K10_APP_SIZE} bytes.`);
        }
        const view = new DataView(app.buffer, app.byteOffset, app.byteLength);
        const initialMsp = view.getUint32(0, true);
        const resetVector = view.getUint32(4, true);
        const resetAddress = resetVector & ~1;
        const mspValid = (initialMsp & 0x2FFC0000) === 0x20000000;
        const resetValid = (resetVector & 1) === 1 &&
            resetAddress >= K10_APP_BASE && resetAddress < K10_FLASH_END;
        if (!mspValid || !resetValid) {
            throw new Error("Incompatible image: invalid UV-K10 Pro stack pointer or reset vector.");
        }
        // Refuse an image linked for the K1/K5 V3 base (0x08002800): its most
        // frequent vector handler does not point at the Default_Handler ("b .")
        // when measured from the K10 base.
        const vectorWords = 48;
        if (app.length >= vectorWords * 4) {
            const counts = new Map();
            for (let n = 2; n < vectorWords; n++) {
                const address = view.getUint32(n * 4, true);
                if ((address & 1) && address !== 0xFFFFFFFF) {
                    counts.set(address, (counts.get(address) || 0) + 1);
                }
            }
            let handler = 0;
            let uses = 0;
            counts.forEach((count, address) => {
                if (count > uses) { handler = address; uses = count; }
            });
            const offset = (handler & ~1) - K10_APP_BASE;
            const linked = uses >= 4 && offset >= vectorWords * 4 &&
                offset + 2 <= app.length && view.getUint16(offset, true) === 0xE7FE;
            if (!linked) {
                throw new Error("This image is not linked for the UV-K10 Pro (shown as a K1/K5 V3 firmware?).");
            }
        }
        const image = new Uint8Array(K10_APP_SIZE);
        image.fill(0xFF);
        image.set(app);
        return {
            image,
            originalLength: app.length,
            totalBlocks: K10_APP_SIZE / K10_BLOCK_SIZE
        };
    }

    async function programK10Firmware(image, options) {
        const settings = options || {};
        const onProgress = settings.onProgress || (() => {});
        const onLog = settings.onLog || (() => {});
        const blockSize = K10_BLOCK_SIZE;
        const totalBlocks = Math.ceil(image.length / blockSize);
        const transferId = (typeof crypto !== "undefined" &&
            typeof crypto.getRandomValues === "function")
            ? crypto.getRandomValues(new Uint32Array(1))[0]
            : ((Date.now() ^ (Math.random() * 0xFFFFFFFF)) >>> 0);

        for (let blockIndex = 0; blockIndex < totalBlocks; blockIndex++) {
            onProgress((blockIndex / totalBlocks) * 100);
            const offset = blockIndex * blockSize;
            const block = image.slice(offset, offset + blockSize);
            const message = createMessage(K10_BL_WRITE, 12 + block.length);
            const view = new DataView(message.buffer);
            view.setUint32(4, transferId, true);
            view.setUint16(8, blockIndex, true);
            view.setUint16(10, totalBlocks, true);
            message.set(block, 16);

            let ok = false;
            let lastError = null;
            for (let attempt = 0; attempt < 4 && !ok; attempt++) {
                await sendK10Message(message);
                try {
                    const response = await waitForK10Message(candidate => {
                        if (candidate.msgType !== K10_BL_WRITE_ACK || candidate.data.length < 8) return false;
                        const dv = new DataView(
                            candidate.data.buffer, candidate.data.byteOffset, candidate.data.byteLength);
                        return dv.getUint32(0, true) === transferId &&
                            dv.getUint16(4, true) === blockIndex;
                    }, blockIndex === 0 ? 30000 : 5000);
                    const dv = new DataView(
                        response.data.buffer, response.data.byteOffset, response.data.byteLength);
                    const status = dv.getUint16(6, true);
                    if (status === 0) {
                        ok = true;
                    } else {
                        lastError = new Error(`K10 block ${blockIndex + 1}/${totalBlocks}: error ${status}.`);
                    }
                } catch (error) {
                    lastError = error;
                }
                if (!ok && attempt < 3) {
                    onLog(`Block ${blockIndex + 1}/${totalBlocks}: retry ${attempt + 1}.`, "info");
                }
            }
            if (!ok) throw lastError || new Error(`Block ${blockIndex} failed.`);
            if ((blockIndex + 1) % 10 === 0 || blockIndex === totalBlocks - 1) {
                onLog(`Block ${blockIndex + 1}/${totalBlocks} OK.`, "success");
            }
        }
        onProgress(100);
    }

    // ---- DFU flashing --------------------------------------------------------

    /* The bootloader announces itself with 0x0518 every ~100 ms. Five messages
       spaced 5..1000 ms apart mean the stream is stable enough to trust. */
    async function waitForBootloader(onLog) {
        let lastTimestamp = 0;
        let accepted = 0;
        const deadline = performance.now() + 5000;
        const log = onLog || (() => {});

        while (performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
            const message = fetchMessage(readBuffer);
            if (!message) continue;
            if (message.msgType !== MSG_NOTIFY_DEV_INFO) continue;

            const now = Date.now();
            const delta = now - lastTimestamp;
            lastTimestamp = now;
            if (delta >= 5 && delta <= 1000) {
                accepted++;
                if (accepted >= 5) {
                    const uid = message.data.slice(0, 16);
                    let end = 32;
                    for (let i = 16; i < 32; i++) {
                        if (message.data[i] === 0) { end = i; break; }
                    }
                    return {
                        uid,
                        blVersion: new TextDecoder().decode(message.data.slice(16, end))
                    };
                }
            } else {
                accepted = 0;
            }
        }
        log("Bootloader not detected.", "error");
        throw new Error("The radio did not announce itself. Is it in DFU mode?");
    }

    // 0x0530: echo the bootloader version three times, then drain the stream.
    async function performHandshake(blVersion, onLog) {
        const log = onLog || (() => {});
        const deadline = performance.now() + 5000;
        let sent = 0;
        while (sent < 3) {
            if (performance.now() > deadline) {
                log("Handshake timed out.", "error");
                throw new Error("The bootloader stopped answering during the handshake.");
            }
            await new Promise(resolve => setTimeout(resolve, 50));
            const message = fetchMessage(readBuffer);
            if (!message || message.msgType !== MSG_NOTIFY_DEV_INFO) continue;
            const handshake = createMessage(MSG_NOTIFY_BL_VER, 4);
            const bytes = new TextEncoder().encode(String(blVersion).substring(0, 4));
            for (let i = 0; i < Math.min(bytes.length, 4); i++) handshake[4 + i] = bytes[i];
            await sendMessage(handshake);
            sent++;
            await new Promise(resolve => setTimeout(resolve, 50));
        }

        await new Promise(resolve => setTimeout(resolve, 200));
        while (readBuffer.length > 0) {
            if (!fetchMessage(readBuffer)) break;
        }
        log("Handshake complete.", "success");
    }

    /* 0x0519: page-by-page programming. Each reply carries the page index and an
       error code; a page is retried up to MAX_RETRIES times. */
    async function programFirmware(firmware, options) {
        const settings = options || {};
        const onProgress = settings.onProgress || (() => {});
        const onLog = settings.onLog || (() => {});
        const isCancelled = settings.isCancelled || (() => false);

        const pageCount = Math.ceil(firmware.length / FW_PAGE_SIZE);
        const timestamp = Date.now() >>> 0;
        const MAX_RETRIES = 3;
        let pageIndex = 0;
        let retryCount = 0;

        while (pageIndex < pageCount) {
            if (isCancelled()) throw new Error("Cancelled.");
            onProgress((pageIndex / pageCount) * 100);

            const message = createMessage(MSG_PROG_FW, 268);
            const view = new DataView(message.buffer);
            view.setUint32(4, timestamp, true);
            view.setUint16(8, pageIndex, true);
            view.setUint16(10, pageCount, true);

            const offset = pageIndex * FW_PAGE_SIZE;
            const length = Math.min(FW_PAGE_SIZE, firmware.length - offset);
            for (let i = 0; i < length; i++) message[16 + i] = firmware[offset + i];

            await sendMessage(message);

            let gotResponse = false;
            let replyError = null;
            for (let attempt = 0; attempt < 300 && !gotResponse; attempt++) {
                await new Promise(resolve => setTimeout(resolve, 10));
                const response = fetchMessage(readBuffer);
                if (!response) continue;
                if (response.msgType === MSG_NOTIFY_DEV_INFO) continue;
                if (response.msgType !== MSG_PROG_FW_RESP) continue;

                const reply = new DataView(
                    response.data.buffer, response.data.byteOffset, response.data.byteLength);
                const replyPage = reply.getUint16(4, true);
                const errorCode = reply.getUint16(6, true);

                if (replyPage !== pageIndex) {
                    onLog(`Page ${pageIndex + 1}/${pageCount}: reply for page ${replyPage + 1} ignored.`, "info");
                    continue;
                }
                if (errorCode !== 0) {
                    replyError = errorCode;
                    break;
                }

                gotResponse = true;
                retryCount = 0;
                if ((pageIndex + 1) % 10 === 0 || pageIndex === pageCount - 1) {
                    onLog(`Page ${pageIndex + 1}/${pageCount} OK.`, "success");
                }
            }

            if (gotResponse) {
                pageIndex++;
                continue;
            }

            // A page that replied with an error or timed out counts once, not twice.
            retryCount++;
            if (replyError !== null) {
                onLog(`Page ${pageIndex + 1}/${pageCount}: error ${replyError}.`, "error");
                if (retryCount > MAX_RETRIES) throw new Error(`Too many errors at page ${pageIndex}.`);
            } else {
                onLog(`Page ${pageIndex + 1}/${pageCount}: timeout.`, "error");
                if (retryCount > MAX_RETRIES) throw new Error(`Too many timeouts at page ${pageIndex}.`);
            }
        }
        onProgress(100);
    }

    // ---- Legacy (V1) bootloader flashing -------------------------------------
    //
    // UV-K5/K6 V1 radios ship with the old 2.00.06 / 3.x bootloader, which uses
    // the k5prog/uvmod 0x0518/0x0530/0x0519/0x051A exchange instead of the
    // 7.00.07 page protocol above. The 0x0519 payload below is the layout
    // sq5bpf/k5prog sends: magic, address high/low, final address high/low,
    // length low/high, two zero bytes, then the 256-byte page.

    const LEGACY_PAGE_SIZE = 0x100;
    const LEGACY_MAX_IMAGE = 0xF000; // 60 KiB; 0xF000..0xFFFF is the bootloader
    const LEGACY_VERSION_WILDCARD = "*.01.23";

    /* 268-byte 0x0519 payload. `pageCount` is the rounded-up total page count,
       which the bootloader receives as the final-address high byte. */
    function buildLegacyFlashPage(image, pageIndex, pageCount) {
        const offset = pageIndex * LEGACY_PAGE_SIZE;
        const length = Math.min(LEGACY_PAGE_SIZE, image.length - offset);
        const payload = new Uint8Array(268);

        payload[0] = 0x8a;
        payload[1] = 0x8d;
        payload[2] = 0x9f;
        payload[3] = 0x1d;
        payload[4] = (offset >> 8) & 0xff;
        payload[5] = offset & 0xff;
        payload[6] = (pageCount * LEGACY_PAGE_SIZE >> 8) & 0xff;
        payload[7] = 0;
        payload[8] = length & 0xff;
        payload[9] = (length >> 8) & 0xff;
        payload[10] = 0;
        payload[11] = 0;
        payload.set(image.subarray(offset, offset + length), 12);
        return payload;
    }

    /* The V1 bootloader spams 0x0518; accept the first well-formed one instead
       of the five-interval check used for the 7.00.07 stream. */
    async function waitForLegacyBootloader(onLog) {
        const log = onLog || (() => {});
        readBuffer = [];
        const deadline = performance.now() + 10000;

        while (performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 20));
            const message = fetchMessage(readBuffer);
            if (!message) continue;
            if (message.msgType !== MSG_NOTIFY_DEV_INFO) continue;
            // 0x0518 payload: 16-byte UID, then a NUL-terminated version string.
            // k5prog accepts message lengths 18..50, i.e. 16..48 data bytes
            // here (the 2 trailing bytes are included), because clones differ.
            if (message.data.length < 16 || message.data.length > 48) continue;

            const uid = message.data.slice(0, 16);
            let end = Math.min(message.data.length, 32);
            for (let i = 16; i < end; i++) {
                if (message.data[i] === 0) { end = i; break; }
            }
            return {
                uid,
                blVersion: new TextDecoder().decode(message.data.slice(16, end))
            };
        }

        log("Bootloader not detected.", "error");
        throw Object.assign(
            new Error("The radio did not announce itself. Is it in flash mode?"),
            { code: "NO_BOOTLOADER" });
    }

    /* 0x0530: present a 16-byte firmware version. A leading "*" is accepted by
       every known V1 bootloader; packed images carry their own version block. */
    async function legacyHandshake(versionBlock, onLog) {
        const log = onLog || (() => {});
        const data = new Uint8Array(16);
        if (versionBlock && versionBlock.length >= 16) {
            data.set(versionBlock.subarray(0, 16), 0);
        } else {
            const wildcard = new TextEncoder().encode(LEGACY_VERSION_WILDCARD);
            data.set(wildcard.subarray(0, 8), 0);
        }

        const message = createMessage(MSG_NOTIFY_BL_VER, 16);
        message.set(data, 4);
        readBuffer = [];
        await sendMessage(message);

        // The bootloader answers the version message with more 0x0518 spam.
        // Wait for one fresh packet (up to 1 s) so the version is processed
        // before the first 0x0519 page; clones that stay silent still proceed.
        const deadline = performance.now() + 1000;
        while (performance.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 10));
            const reply = fetchMessage(readBuffer);
            if (!reply) continue;
            if (reply.msgType === MSG_NOTIFY_DEV_INFO) break;
        }
        log("Handshake complete.", "success");
    }

    /* 0x0519 page programming. The reply is 0x051A with the address at
       payload[4..5]; a page is retried a few times before giving up. */
    async function programFirmwareLegacy(image, options) {
        const settings = options || {};
        const onProgress = settings.onProgress || (() => {});
        const onLog = settings.onLog || (() => {});
        const isCancelled = settings.isCancelled || (() => false);

        if (image.length > LEGACY_MAX_IMAGE) {
            throw new Error(`Firmware is larger than ${LEGACY_MAX_IMAGE} bytes.`);
        }

        const pageCount = Math.ceil(image.length / LEGACY_PAGE_SIZE);
        const MAX_RETRIES = 3;
        const REPLY_TIMEOUT_MS = 2000;

        for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) {
            if (isCancelled()) throw new Error("Cancelled.");
            onProgress((pageIndex / pageCount) * 100);

            const payload = buildLegacyFlashPage(image, pageIndex, pageCount);
            const addressHigh = payload[4];
            let acked = false;

            for (let attempt = 0; attempt <= MAX_RETRIES && !acked; attempt++) {
                readBuffer = [];
                const message = createMessage(MSG_PROG_FW, payload.length);
                message.set(payload, 4);
                await sendMessage(message);

                const deadline = performance.now() + REPLY_TIMEOUT_MS;
                while (performance.now() < deadline) {
                    await new Promise(resolve => setTimeout(resolve, 10));
                    const reply = fetchMessage(readBuffer);
                    if (!reply) continue;
                    if (reply.msgType === MSG_NOTIFY_DEV_INFO) continue;
                    if (reply.msgType !== MSG_PROG_FW_RESP) continue;
                    // 0x051A payload: magic(4), address high/low, 0, 0.
                    if (reply.data.length >= 6 && reply.data[4] !== addressHigh) {
                        onLog(`Page ${pageIndex + 1}/${pageCount}: reply for 0x${(reply.data[4] << 8).toString(16)} ignored.`, "info");
                        continue;
                    }
                    acked = true;
                    break;
                }

                if (!acked && attempt < MAX_RETRIES) {
                    onLog(`Page ${pageIndex + 1}/${pageCount}: retry ${attempt + 1}.`, "info");
                }
            }

            if (!acked) {
                throw Object.assign(
                    new Error(`No confirmation for page ${pageIndex + 1}/${pageCount}.`),
                    { code: "FLASH_FAILED", page: pageIndex });
            }

            if ((pageIndex + 1) % 10 === 0 || pageIndex === pageCount - 1) {
                onLog(`Page ${pageIndex + 1}/${pageCount} OK.`, "success");
            }
        }
        onProgress(100);
    }

    // 0x05DD: leave serial mode (reboots into the bootloader under ENABLE_OVERLAY).
    async function reboot() {
        if (!port) return;
        await sendMessage(createMessage(MSG_REBOOT, 0));
    }

    window.LBJSerial = {
        BAUDRATE,
        LOG_BASE,
        LOG_SIZE,
        TNC_LOG_BASE,
        TNC_LOG_SIZE,
        READ_CHUNK,
        FW_PAGE_SIZE,
        FW_MIN_BOOTLOADER,
        LEGACY_PAGE_SIZE,
        LEGACY_MAX_IMAGE,
        LEGACY_VERSION_WILDCARD,
        MSG_DEV_INFO_REQ,
        MSG_DEV_INFO_RESP,
        MSG_READ_FLASH,
        MSG_READ_FLASH_RESP,
        MSG_ERASE_FLASH,
        MSG_ERASE_FLASH_RESP,
        MSG_WRITE_FLASH,
        MSG_WRITE_FLASH_RESP,
        MSG_CRC_FLASH,
        MSG_CRC_FLASH_RESP,
        FLASH_SECTOR,
        FLASH_CHUNK,
        MSG_REBOOT,
        MSG_READ_EEPROM,
        MSG_READ_EEPROM_RESP,
        MSG_WRITE_EEPROM,
        MSG_WRITE_EEPROM_RESP,
        CALIB_SIZE,
        CALIB_CHUNK,
        CALIB_OFFSET_LEGACY,
        CALIB_OFFSET_V5,
        EEPROM_READ_CHUNK,
        EEPROM_WRITE_CHUNK,
        readEepromRange,
        writeEepromRange,
        MSG_NOTIFY_DEV_INFO,
        MSG_NOTIFY_BL_VER,
        MSG_PROG_FW,
        MSG_PROG_FW_RESP,
        MSG_SLOT_INFO,
        MSG_SLOT_INFO_RESP,
        MSG_SLOT_ERASE,
        MSG_SLOT_ERASE_RESP,
        MSG_SLOT_WRITE,
        MSG_SLOT_WRITE_RESP,
        MSG_SLOT_VALIDATE,
        MSG_SLOT_VALIDATE_RESP,
        MSG_PROFILE_ERASE,
        MSG_PROFILE_ERASE_RESP,
        MSG_APP_INFO,
        MSG_APP_INFO_RESP,
        MSG_APP_ERASE,
        MSG_APP_ERASE_RESP,
        MSG_APP_WRITE,
        MSG_APP_WRITE_RESP,
        MSG_APP_VALIDATE,
        MSG_APP_VALIDATE_RESP,
        isSupported,
        connect,
        disconnect,
        isConnected: () => Boolean(port && reader && writer),
        requestDeviceInfo,
        hasExternalFlashSupport,
        readExternalFlashChunk,
        eraseExternalFlashSector,
        writeExternalFlashChunk,
        readExternalFlashCrc32,
        readLog,
        readTncLog,
        calibrationOffset,
        readCalibration,
        writeCalibration,
        exchange,
        slotInfo,
        slotErase,
        slotResetConfig,
        slotWriteChunkRetry,
        slotValidate,
        appInfo,
        appErase,
        appEraseMode,
        appWriteChunkRetry,
        appValidate,
        appReadChunk,
        appSetOrder,
        MSG_ASSET_INFO,
        MSG_ASSET_INFO_RESP,
        MSG_ASSET_ERASE,
        MSG_ASSET_ERASE_RESP,
        MSG_ASSET_WRITE,
        MSG_ASSET_WRITE_RESP,
        MSG_ASSET_READ,
        MSG_ASSET_READ_RESP,
        assetInfo,
        assetEraseSector,
        assetWriteChunk,
        assetWriteChunkRetry,
        assetReadChunk,
        waitForBootloader,
        performHandshake,
        programFirmware,
        buildLegacyFlashPage,
        waitForLegacyBootloader,
        legacyHandshake,
        programFirmwareLegacy,
        // UV-K10 Pro RFPARA calibration.
        MSG_K10_CAL_INFO,
        MSG_K10_CAL_INFO_RESP,
        MSG_K10_CAL_READ,
        MSG_K10_CAL_READ_RESP,
        MSG_K10_CAL_BEGIN,
        MSG_K10_CAL_BEGIN_RESP,
        MSG_K10_CAL_WRITE,
        MSG_K10_CAL_WRITE_RESP,
        MSG_K10_CAL_COMMIT,
        MSG_K10_CAL_COMMIT_RESP,
        K10_CAL_SIZE,
        K10_CAL_CHUNK,
        K10_CAL_BASE,
        k10CalibrationInfo,
        readK10Calibration,
        writeK10Calibration,
        crc32,
        // UV-K10 Pro factory bootloader.
        K10_BL_BEACON,
        K10_BL_UNLOCK,
        K10_BL_WRITE,
        K10_BL_WRITE_ACK,
        K10_APP_BASE,
        K10_APP_SIZE,
        K10_BLOCK_SIZE,
        crc16X25,
        encodeK10Packet,
        detectBootloader,
        waitForK10Bootloader,
        performK10Handshake,
        prepareK10Firmware,
        programK10Firmware,
        reboot,
        // Operation guard from the UV Studio serial controller, so the status
        // pill can show "Reading LBJ Log…" and block re-entry.
        beginOperation: (name, options) => client.beginOperation(name, options),
        endOperation: token => client.endOperation(token),
        getSnapshot: () => controller.getSnapshot(),
        // Exposed for tests/debugging.
        createMessage,
        makePacket,
        fetchMessage,
        calcCRC,
        obfuscate
    };
})();
