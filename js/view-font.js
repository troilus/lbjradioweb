/* Font writer - 16x16 / 8x8 Chinese glyph tables in the external SPI flash.
 *
 * 16x16 lives at 0x18E000 (261,696 B), 8x8 at 0x1CE000 (65,424 B). The two
 * regions are shared across config banks, so this page only touches the font
 * area and never calibration, channels or settings. The flow is the same as
 * tools/font_write.py: 4 KiB erase (0x073A), 128-byte program (0x073C), then a
 * per-sector CRC-32 check (0x073E) and a few 0x0738 read-backs.
 *
 * Normal boot over USB-C (Type-C) is enough; the radio does not need DFU.
 */
;(function () {
    "use strict";

    const ui = window.UVToolsUI;
    const serial = window.LBJSerial;
    const images = window.UVTOOLS_FONT_IMAGE;
    const format = window.UVTOOLS_RADIO_FORMAT;
    const t = ui.t;

    const view = document.getElementById("font-content");
    if (!view) return;

    const loadBtn = document.getElementById("fontLoadBtn");
    const writeBtn = document.getElementById("fontWriteBtn");
    const fileInput = document.getElementById("fontFile");
    const fileLabel = document.getElementById("fontFileLabel");
    const fileName = document.getElementById("fontFileName");

    const rows = {
        font16: document.getElementById("font16Status"),
        font8: document.getElementById("font8Status")
    };

    const loaded = new Map();    // font key -> { font, bytes, source }
    let loadSequence = 0;

    // ---- Status -------------------------------------------------------------

    function setRowStatus(key, text, kind) {
        const el = rows[key];
        if (!el) return;
        el.textContent = text;
        el.dataset.state = kind || "";
    }

    function renderRow(key) {
        const entry = loaded.get(key);
        if (!entry) {
            setRowStatus(key, t("fontNotLoaded"), "empty");
            return;
        }
        setRowStatus(
            key,
            t("fontLoaded", entry.font.label, entry.source, format.formatBytes(entry.bytes.length)),
            "ready"
        );
    }

    function updateButtons() {
        const busy = ui.isBusy();
        if (loadBtn) loadBtn.disabled = busy;
        if (writeBtn) writeBtn.disabled = busy || loaded.size === 0;
        if (fileInput) fileInput.disabled = busy;
    }

    function updateFileSummary() {
        if (!fileName) return;
        const names = Array.from(loaded.values()).map(entry => entry.source).filter(Boolean);
        fileName.textContent = names.length ? names.join(", ") : t("fileNoFile");
        fileName.classList.toggle("has-file", names.length > 0);
        if (fileLabel) fileLabel.classList.toggle("has-file", names.length > 0);
    }

    ui.onBusyChange(updateButtons);

    // ---- Loading ------------------------------------------------------------

    function acceptFont(bytes, source) {
        let parsed;
        try {
            parsed = images.normalizeFont(bytes);
        } catch (error) {
            if (error && error.code === "FONT_SIZE") {
                ui.log(t("fontInvalidSize", format.formatBytes(error.size)), "error");
            } else {
                ui.log(t("error", error?.message ?? String(error)), "error");
            }
            return false;
        }
        loaded.set(parsed.font.key, {
            font: parsed.font,
            bytes: parsed.bytes,
            source: source
        });
        renderRow(parsed.font.key);
        updateFileSummary();
        updateButtons();
        ui.log(t("fontLoaded", parsed.font.label, source,
            format.formatBytes(parsed.bytes.length)), "success");
        return true;
    }

    async function loadNetwork() {
        const token = ui.beginOperation("load-font");
        if (!token) return;

        const sequence = ++loadSequence;
        ui.showLog();
        try {
            for (const font of images.FONTS) {
                if (sequence !== loadSequence) return;
                ui.log(t("fontDownloading", font.file), "info");
                const response = await fetch(`${font.url}?v=${Date.now()}`, { cache: "no-store" });
                if (!response.ok) {
                    throw new Error(t("fontDownloadFailed", font.file, response.status));
                }
                const bytes = new Uint8Array(await response.arrayBuffer());
                acceptFont(bytes, font.file);
            }
        } catch (error) {
            ui.log(t("error", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
            updateButtons();
        }
    }

    function loadLocalFiles(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return;

        const token = ui.beginOperation("load-font");
        if (!token) return;
        ui.showLog();

        (async () => {
            for (const file of files) {
                try {
                    const bytes = new Uint8Array(await file.arrayBuffer());
                    acceptFont(bytes, file.name);
                } catch (error) {
                    ui.log(t("error", error?.message ?? String(error)), "error");
                }
            }
        })().finally(() => {
            if (fileInput) fileInput.value = "";
            ui.endOperation(token);
            updateButtons();
        });
    }

    // ---- Writing ------------------------------------------------------------

    function tooManyFonts(entry) {
        return entry.bytes.length > entry.font.size;
    }

    async function writeFonts() {
        if (!loaded.size) return;

        const labels = Array.from(loaded.values()).map(entry => entry.font.label).join(" + ");
        if (!(await ui.confirm({
            title: t("fontWriteConfirmTitle"),
            body: t("fontWriteConfirmBody", labels),
            confirmLabel: t("fontWrite"),
            danger: true
        }))) return;

        const token = ui.beginOperation("write-font", { critical: true });
        if (!token) return;

        ui.showLog();
        ui.setProgressVisible(true);
        ui.updateProgress(0);

        const entries = Array.from(loaded.values());
        let total = 0;
        for (const entry of entries) total += entry.bytes.length;
        let done = 0;

        try {
            if (!serial.isSupported()) throw new Error(t("lbjBrowserUnsupported"));
            if (!serial.isConnected()) {
                ui.log(t("establishing"), "info");
                await serial.connect();
            }

            const device = await serial.requestDeviceInfo();
            ui.log(t("deviceDetected"), "success");
            if (!(await serial.hasExternalFlashSupport(device.timestamp))) {
                throw new Error(t("lbjUnsupported"));
            }
            const timestamp = device.timestamp;

            for (const entry of entries) {
                const { font, bytes } = entry;
                if (tooManyFonts(entry)) throw new Error(t("fontInvalidSize",
                    format.formatBytes(bytes.length)));

                const sectors = images.sectorCount(bytes.length);
                ui.log(t("fontErasing", font.label, sectors), "info");
                for (let i = 0; i < sectors; i++) {
                    await serial.eraseExternalFlashSector(font.base + i * images.SECTOR_SIZE, timestamp);
                }

                ui.log(t("fontWriting", font.label), "info");
                for (const chunk of images.writeChunks(bytes)) {
                    await serial.writeExternalFlashChunk(font.base + chunk.address, chunk.data, timestamp);
                    done += chunk.length;
                    ui.updateProgress((done / total) * 100);
                    if ((chunk.address / images.WRITE_CHUNK) % 16 === 0) void ui.paint();
                }

                ui.log(t("fontVerifying", font.label), "info");
                for (const sector of images.crcSectors(bytes)) {
                    const actual = await serial.readExternalFlashCrc32(
                        font.base + sector.address, sector.data.length, timestamp);
                    const expected = format.crc32(sector.data) >>> 0;
                    if (actual !== expected) {
                        throw new Error(t("fontVerifyFailed", font.label,
                            `0x${(font.base + sector.address).toString(16).toUpperCase()}`));
                    }
                }

                const probes = [
                    0,
                    Math.max(0, Math.floor(bytes.length / 2 / images.WRITE_CHUNK) * images.WRITE_CHUNK),
                    Math.max(0, bytes.length - images.WRITE_CHUNK)
                ];
                for (const offset of probes) {
                    const expected = bytes.subarray(offset, Math.min(offset + images.WRITE_CHUNK, bytes.length));
                    const actual = await serial.readExternalFlashChunk(
                        font.base + offset, expected.length, timestamp);
                    if (expected.length !== actual.length ||
                        !expected.every((value, index) => value === actual[index])) {
                        throw new Error(t("fontReadBackFailed", font.label,
                            `0x${(font.base + offset).toString(16).toUpperCase()}`));
                    }
                }

                ui.log(t("fontWritten", font.label), "success");
            }

            ui.updateProgress(100);
            ui.log(t("fontWriteComplete"), "success");
            setTimeout(() => {
                ui.setProgressVisible(false);
                ui.updateProgress(0);
            }, 800);
        } catch (error) {
            ui.setProgressVisible(false);
            ui.log(t("error", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
            updateButtons();
        }
    }

    // ---- Wiring -------------------------------------------------------------

    if (loadBtn) loadBtn.addEventListener("click", () => { void loadNetwork(); });
    if (writeBtn) writeBtn.addEventListener("click", () => { void writeFonts(); });
    if (fileInput) {
        fileInput.addEventListener("change", () => loadLocalFiles(fileInput.files));
    }

    images.FONTS.forEach(font => renderRow(font.key));
    updateFileSummary();
    updateButtons();
})();
