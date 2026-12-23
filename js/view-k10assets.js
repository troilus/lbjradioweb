/* UV-K10 Pro RailRadio asset writer: Chinese fonts + train/model tables.
 *
 * RailRadio keeps external assets in the 0x160000..0x1FFFFF region and
 * exposes them through commands 0x0742..0x0749 (offsets relative to the
 * 0x160000 base):
 *   0x0742 -> 0x0743 info (base, size, sector, chunk)
 *   0x0744 -> 0x0745 erase one sector
 *   0x0746 -> 0x0747 write one chunk (<= 128 B)
 *   0x0748 -> 0x0749 read one chunk (verification)
 *
 * Targets:
 *   0x160000  16x16 GB2312 font   (261,696 B)
 *   0x1A0000  8x8 GB2312 font     (65,424 B)
 *   0x1B0000  train-type table    (4 KiB, magic "LBJT")
 *   0x1B1000  locomotive-model table (4 KiB, magic "LBJM")
 */
;(function () {
    "use strict";

    const ui = window.UVToolsUI;
    const serial = window.LBJSerial;
    const images = window.UVTOOLS_FONT_IMAGE;
    const radioTables = window.UVTOOLS_RADIO_TABLES;
    const format = window.UVTOOLS_RADIO_FORMAT;
    const t = ui.t;

    const view = document.getElementById("k10assets-content");
    if (!view) return;

    const loadBtn = document.getElementById("k10FontLoadBtn");
    const writeBtn = document.getElementById("k10FontWriteBtn");
    const fileInput = document.getElementById("k10FontFile");
    const fileName = document.getElementById("k10FontFileName");
    const fileLabel = document.getElementById("k10FontFileLabel");

    const tableLoadBtn = document.getElementById("k10TableLoadBtn");
    const tableWriteBtn = document.getElementById("k10TableWriteBtn");
    const tableFileInput = document.getElementById("k10TableFile");
    const tableFileName = document.getElementById("k10TableFileName");

    const metaEl = document.getElementById("k10AssetsMeta");

    const rows = {
        font16: document.getElementById("k10Font16Status"),
        font8: document.getElementById("k10Font8Status"),
        trainTypes: document.getElementById("k10TrainTypesStatus"),
        locoModels: document.getElementById("k10LocoModelsStatus")
    };

    const loadedFonts = new Map();
    const loadedTables = new Map();
    let loadSequence = 0;
    let tableLoadSequence = 0;

    const REGION_BASE = 0x160000;
    const REGION_SIZE = 0x0A0000;
    const MAX_CHUNK = 128;

    function setMeta(text) {
        if (metaEl) metaEl.textContent = text || "";
    }

    function setRowStatus(key, text, kind) {
        const el = rows[key];
        if (!el) return;
        el.textContent = text;
        el.dataset.state = kind || "";
    }

    function renderFontRow(key) {
        const entry = loadedFonts.get(key);
        if (!entry) {
            setRowStatus(key, "未加载", "empty");
            return;
        }
        setRowStatus(key, `${entry.source} · ${format.formatBytes(entry.bytes.length)}`, "ready");
    }

    function renderTableRow(key) {
        const entry = loadedTables.get(key);
        if (!entry) {
            setRowStatus(key, "未加载", "empty");
            return;
        }
        setRowStatus(key, `${entry.source} · ${format.formatBytes(entry.bytes.length)}`, "ready");
    }

    function updateButtons() {
        const busy = ui.isBusy();
        if (loadBtn) loadBtn.disabled = busy;
        if (writeBtn) writeBtn.disabled = busy || loadedFonts.size === 0;
        if (fileInput) fileInput.disabled = busy;
        if (tableLoadBtn) tableLoadBtn.disabled = busy;
        if (tableWriteBtn) tableWriteBtn.disabled = busy || loadedTables.size === 0;
        if (tableFileInput) tableFileInput.disabled = busy;
    }

    function updateFileSummary() {
        if (!fileName) return;
        const names = Array.from(loadedFonts.values()).map(entry => entry.source).filter(Boolean);
        fileName.textContent = names.length ? names.join(", ") : t("fileNoFile");
        fileName.classList.toggle("has-file", names.length > 0);
        if (fileLabel) fileLabel.classList.toggle("has-file", names.length > 0);
    }

    function updateTableFileSummary() {
        if (!tableFileName) return;
        const names = Array.from(loadedTables.values()).map(entry => entry.source).filter(Boolean);
        tableFileName.textContent = names.length ? names.join(", ") : "未选择文件";
        tableFileName.classList.toggle("has-file", names.length > 0);
    }

    ui.onBusyChange(updateButtons);

    // ---- Loading ------------------------------------------------------------

    function acceptFont(bytes, source) {
        let parsed;
        try {
            parsed = images.normalizeFont(bytes, images.K10_FONTS);
        } catch (error) {
            if (error && error.code === "FONT_SIZE") {
                ui.log(t("fontInvalidSize", format.formatBytes(error.size)), "error");
            } else {
                ui.log(t("error", error?.message ?? String(error)), "error");
            }
            return false;
        }
        loadedFonts.set(parsed.font.key, {
            font: parsed.font,
            bytes: parsed.bytes,
            source: source
        });
        renderFontRow(parsed.font.key);
        updateFileSummary();
        updateButtons();
        ui.log(t("fontLoaded", parsed.font.label, source,
            format.formatBytes(parsed.bytes.length)), "success");
        return true;
    }

    async function loadFontsNetwork() {
        const token = ui.beginOperation("load-font");
        if (!token) return;

        const sequence = ++loadSequence;
        ui.showLog();
        try {
            for (const font of images.K10_FONTS) {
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

    function loadFontFiles(fileList) {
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

    function acceptTable(bytes, source) {
        let parsed;
        try {
            parsed = radioTables.normalizeTable(bytes, radioTables.K10_TABLES);
        } catch (error) {
            ui.log(`数据表 ${source} 无效：${error?.message ?? String(error)}`, "error");
            return false;
        }
        loadedTables.set(parsed.table.key, {
            table: parsed.table,
            bytes: parsed.bytes,
            source: source
        });
        renderTableRow(parsed.table.key);
        updateTableFileSummary();
        updateButtons();
        ui.log(`已加载${parsed.table.label}：${source}（${format.formatBytes(parsed.bytes.length)}）`, "success");
        return true;
    }

    async function loadTablesNetwork() {
        const token = ui.beginOperation("load-tables");
        if (!token) return;

        const sequence = ++tableLoadSequence;
        ui.showLog();
        try {
            for (const table of radioTables.K10_TABLES) {
                if (sequence !== tableLoadSequence) return;
                ui.log(`正在下载${table.label}…`, "info");
                const response = await fetch(`${table.url}?v=${Date.now()}`, { cache: "no-store" });
                if (!response.ok) {
                    throw new Error(`下载 ${table.file} 失败：HTTP ${response.status}`);
                }
                const bytes = new Uint8Array(await response.arrayBuffer());
                acceptTable(bytes, table.file);
            }
        } catch (error) {
            ui.log(t("error", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
            updateButtons();
        }
    }

    function loadTableFiles(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return;

        const token = ui.beginOperation("load-tables");
        if (!token) return;
        ui.showLog();

        (async () => {
            for (const file of files) {
                try {
                    const bytes = new Uint8Array(await file.arrayBuffer());
                    acceptTable(bytes, file.name);
                } catch (error) {
                    ui.log(t("error", error?.message ?? String(error)), "error");
                }
            }
        })().finally(() => {
            if (tableFileInput) tableFileInput.value = "";
            ui.endOperation(token);
            updateButtons();
        });
    }

    // ---- Writing ------------------------------------------------------------

    async function connectAndGetRegion() {
        if (!serial.isSupported()) throw new Error(t("lbjBrowserUnsupported"));
        if (!serial.isConnected()) {
            ui.log(t("establishing"), "info");
            await serial.connect();
        }
        const device = await serial.requestDeviceInfo();
        ui.log(t("deviceDetected"), "success");
        const region = await serial.assetInfo();
        if (region.base !== REGION_BASE || region.size < REGION_SIZE ||
            !region.sector || region.sector < 0x1000 ||
            !region.chunk || region.chunk > MAX_CHUNK) {
            throw new Error("K10 资产区信息不匹配，请确认已刷入 RailRadio 固件。");
        }
        ui.log(`K10 资产区 0x${region.base.toString(16).toUpperCase()} + 0x${region.size.toString(16).toUpperCase()}，扇区 ${region.sector} B，块 ${region.chunk} B`, "info");
        setMeta(`已连接 ${device.name || "UV-K10"}，资产区 0x${region.base.toString(16).toUpperCase()}`);
        return { timestamp: device.timestamp, region };
    }

    async function writeSelected(entries, kindLabel, operationName) {
        if (!entries.length) return;
        const labels = entries.map(entry => entry.label).join(" + ");
        const writeLabel = kindLabel === "字库" ? t("fontWrite") : `写入${kindLabel}`;
        if (!(await ui.confirm({
            title: `写入${kindLabel}`,
            body: `将 ${labels} 写入电台外部 flash 的 K10 资产区。写入过程中不要断开连接。`,
            confirmLabel: writeLabel,
            danger: true
        }))) return;

        const token = ui.beginOperation(operationName, { critical: true });
        if (!token) return;

        ui.showLog();
        ui.setProgressVisible(true);
        ui.updateProgress(0);

        const total = entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
        let writeDone = 0;
        let verifyDone = 0;
        const progress = () => ui.updateProgress(total
            ? ((writeDone + verifyDone) / (2 * total)) * 100
            : 0);

        try {
            const { timestamp, region } = await connectAndGetRegion();
            const chunkSize = Math.min(region.chunk, MAX_CHUNK);

            for (const entry of entries) {
                const { target, bytes, label, source } = entry;
                const offset = target.base - region.base;
                if (offset < 0 || offset + bytes.length > region.size ||
                    offset % region.sector !== 0) {
                    throw new Error(`${label} 地址 0x${target.base.toString(16).toUpperCase()} 超出 K10 资产区或未按扇区对齐。`);
                }

                const sectors = Math.ceil(bytes.length / region.sector);
                ui.log(`擦除${label}（${sectors} 个扇区）…`, "info");
                for (let i = 0; i < sectors; i++) {
                    await serial.assetEraseSector(offset + i * region.sector, timestamp);
                }

                ui.log(`写入${label}：${source}`, "info");
                for (let off = 0; off < bytes.length; off += chunkSize) {
                    const part = bytes.subarray(off, Math.min(off + chunkSize, bytes.length));
                    await serial.assetWriteChunkRetry(
                        offset + off, part, timestamp,
                        () => ui.log(`${label} 重试 @ 0x${(target.base + off).toString(16).toUpperCase()}`, "info"));
                    writeDone += part.length;
                    progress();
                    if ((off / chunkSize) % 16 === 0) void ui.paint();
                }

                ui.log(`校验${label}（读回 ${format.formatBytes(bytes.length)}）…`, "info");
                for (let off = 0; off < bytes.length; off += chunkSize) {
                    const expected = bytes.subarray(off, Math.min(off + chunkSize, bytes.length));
                    const actual = await serial.assetReadChunk(offset + off, expected.length);
                    if (actual.length !== expected.length ||
                        !expected.every((value, index) => value === actual[index])) {
                        throw new Error(`${label} 校验失败：0x${(target.base + off).toString(16).toUpperCase()}`);
                    }
                    verifyDone += expected.length;
                    progress();
                    if ((off / chunkSize) % 16 === 0) void ui.paint();
                }

                ui.log(`${label} 写入并校验完成`, "success");
            }

            ui.updateProgress(100);
            ui.log(`${kindLabel}写入完成。`, "success");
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

    async function writeFonts() {
        const entries = Array.from(loadedFonts.values()).map(entry => ({
            target: entry.font,
            bytes: entry.bytes,
            source: entry.source,
            label: entry.font.label
        }));
        await writeSelected(entries, "字库", "write-font");
    }

    async function writeTables() {
        const entries = Array.from(loadedTables.values()).map(entry => ({
            target: entry.table,
            bytes: entry.bytes,
            source: entry.source,
            label: entry.table.label
        }));
        await writeSelected(entries, "数据表", "write-tables");
    }

    // ---- Wiring -------------------------------------------------------------

    if (loadBtn) loadBtn.addEventListener("click", () => { void loadFontsNetwork(); });
    if (writeBtn) writeBtn.addEventListener("click", () => { void writeFonts(); });
    if (fileInput) fileInput.addEventListener("change", () => loadFontFiles(fileInput.files));
    if (tableLoadBtn) tableLoadBtn.addEventListener("click", () => { void loadTablesNetwork(); });
    if (tableWriteBtn) tableWriteBtn.addEventListener("click", () => { void writeTables(); });
    if (tableFileInput) tableFileInput.addEventListener("change", () => loadTableFiles(tableFileInput.files));

    images.K10_FONTS.forEach(font => renderFontRow(font.key));
    radioTables.K10_TABLES.forEach(table => renderTableRow(table.key));
    updateFileSummary();
    updateTableFileSummary();
    updateButtons();
})();
