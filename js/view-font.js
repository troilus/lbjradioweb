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
    const radioTables = window.UVTOOLS_RADIO_TABLES;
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
        font8: document.getElementById("font8Status"),
        trainTypes: document.getElementById("trainTypesStatus"),
        locoModels: document.getElementById("locoModelsStatus"),
        railRoutes: document.getElementById("railRoutesStatus"),
        locoAlloc: document.getElementById("locoAllocStatus")
    };
    const dataVersionEl = document.getElementById("dataVersionBadge");

    const tableGroups = {
        basic: {
            keys: ["trainTypes", "locoModels"],
            loadBtn: document.getElementById("tableLoadBtn"),
            writeBtn: document.getElementById("tableWriteBtn"),
            fileInput: document.getElementById("tableFile"),
            fileName: document.getElementById("tableFileName"),
            fileLabel: document.getElementById("tableFileLabel"),
            pickLabel: document.getElementById("tablePickLabel")
        },
        routes: {
            keys: ["railRoutes"],
            loadBtn: document.getElementById("railRoutesLoadBtn"),
            writeBtn: document.getElementById("railRoutesWriteBtn"),
            fileInput: document.getElementById("railRoutesFile"),
            fileName: document.getElementById("railRoutesFileName"),
            fileLabel: document.getElementById("railRoutesFileLabel"),
            pickLabel: document.getElementById("railRoutesPickLabel")
        },
        alloc: {
            keys: ["locoAlloc"],
            loadBtn: document.getElementById("locoAllocLoadBtn"),
            writeBtn: document.getElementById("locoAllocWriteBtn"),
            fileInput: document.getElementById("locoAllocFile"),
            fileName: document.getElementById("locoAllocFileName"),
            fileLabel: document.getElementById("locoAllocFileLabel"),
            pickLabel: document.getElementById("locoAllocPickLabel")
        }
    };

    const loaded = new Map();    // font key -> { font, bytes, source }
    const loadedTables = new Map(); // table key -> { table, bytes, source, dataVersion }
    let loadSequence = 0;
    const tableLoadSequences = { basic: 0, routes: 0, alloc: 0 };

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
        for (const group of Object.values(tableGroups)) {
            if (group.loadBtn) group.loadBtn.disabled = busy;
            if (group.writeBtn) {
                group.writeBtn.disabled = busy ||
                    !group.keys.some(key => loadedTables.has(key));
            }
            if (group.fileInput) group.fileInput.disabled = busy;
        }
    }

    function renderTableRow(key) {
        const entry = loadedTables.get(key);
        const el = rows[key];
        if (!el) return;
        if (!entry) {
            el.textContent = "未加载";
            el.dataset.state = "empty";
            return;
        }
        const version = entry.dataVersion ? ` · 数据版本 ${entry.dataVersion}` : "";
        el.textContent = `${entry.source}（${format.formatBytes(entry.bytes.length)}）${version}`;
        el.dataset.state = "ready";
    }

    function updateDataVersions() {
        if (!dataVersionEl) return;
        const route = loadedTables.get("railRoutes");
        const alloc = loadedTables.get("locoAlloc");
        const parts = [];
        if (route && route.dataVersion) parts.push(`线路 ${route.dataVersion}`);
        if (alloc && alloc.dataVersion) parts.push(`配属 ${alloc.dataVersion}`);
        dataVersionEl.textContent = parts.length
            ? `数据版本：${parts.join(" / ")}`
            : "数据版本：--";
        dataVersionEl.dataset.state = parts.length ? "ready" : "empty";
    }

    function updateFileSummary() {
        if (!fileName) return;
        const names = Array.from(loaded.values()).map(entry => entry.source).filter(Boolean);
        fileName.textContent = names.length ? names.join(", ") : t("fileNoFile");
        fileName.classList.toggle("has-file", names.length > 0);
        if (fileLabel) fileLabel.classList.toggle("has-file", names.length > 0);
    }

    function updateTableFileSummary(groupKey) {
        const group = tableGroups[groupKey];
        if (!group || !group.fileName) return;
        const names = group.keys.map(key => loadedTables.get(key))
            .filter(Boolean).map(entry => entry.source).filter(Boolean);
        group.fileName.textContent = names.length ? names.join(", ") : "未选择文件";
        group.fileName.classList.toggle("has-file", names.length > 0);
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

    // ---- External-flash data tables -----------------------------------------

    function acceptTable(bytes, source, groupKey) {
        const group = tableGroups[groupKey];
        let parsed;
        try {
            parsed = radioTables.normalizeTable(bytes);
            if (group && !group.keys.includes(parsed.table.key)) {
                throw new Error(`不是本组数据表（${parsed.table.label}）`);
            }
        } catch (error) {
            ui.log(`数据表 ${source} 无效：${error?.message ?? String(error)}`, "error");
            return false;
        }
        loadedTables.set(parsed.table.key, {
            table: parsed.table,
            bytes: parsed.bytes,
            source: source,
            dataVersion: parsed.dataVersion || null
        });
        renderTableRow(parsed.table.key);
        updateTableFileSummary(groupKey);
        updateDataVersions();
        updateButtons();
        const version = parsed.dataVersion ? `，数据版本 ${parsed.dataVersion}` : "";
        ui.log(`已加载${parsed.table.label}：${source}（${format.formatBytes(parsed.bytes.length)}${version}）`, "success");
        return true;
    }

    async function loadTablesNetwork(groupKey) {
        const group = tableGroups[groupKey];
        if (!group) return;
        const token = ui.beginOperation("load-tables");
        if (!token) return;

        const sequence = ++tableLoadSequences[groupKey];
        ui.showLog();
        try {
            for (const table of radioTables.TABLES) {
                if (!group.keys.includes(table.key)) continue;
                if (sequence !== tableLoadSequences[groupKey]) return;
                ui.log(`正在下载${table.label}…`, "info");
                const response = await fetch(`${table.url}?v=${Date.now()}`, { cache: "no-store" });
                if (!response.ok) {
                    throw new Error(`下载 ${table.file} 失败（HTTP ${response.status}）`);
                }
                const bytes = new Uint8Array(await response.arrayBuffer());
                acceptTable(bytes, table.file, groupKey);
            }
        } catch (error) {
            ui.log(t("error", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
            updateButtons();
        }
    }

    function loadTableFiles(groupKey, fileList) {
        const group = tableGroups[groupKey];
        const files = Array.from(fileList || []);
        if (!group || !files.length) return;

        const token = ui.beginOperation("load-tables");
        if (!token) return;
        ui.showLog();

        (async () => {
            for (const file of files) {
                try {
                    const bytes = new Uint8Array(await file.arrayBuffer());
                    acceptTable(bytes, file.name, groupKey);
                } catch (error) {
                    ui.log(t("error", error?.message ?? String(error)), "error");
                }
            }
        })().finally(() => {
            if (group.fileInput) group.fileInput.value = "";
            ui.endOperation(token);
            updateButtons();
        });
    }

    async function writeTables(groupKey) {
        const group = tableGroups[groupKey];
        if (!group) return;
        const entries = group.keys.map(key => loadedTables.get(key)).filter(Boolean);
        if (!entries.length) return;

        const labels = entries.map(entry => entry.table.label).join(" + ");
        if (!(await ui.confirm({
            title: "写入数据表",
            body: `将把 ${labels} 写入电台外置 flash 的固定扇区，只覆盖该数据表，不会改字库、信道、设置或校准数据。线路时刻表会占用 0x015000/0x016000 和 0x1DE000 起的 Sonic 4K 预留区，机车配属表会占用 0x164000 起的原 pooled app 区。继续？`,
            confirmLabel: "写入数据表",
            danger: true
        }))) return;

        const token = ui.beginOperation("write-tables", { critical: true });
        if (!token) return;

        ui.showLog();
        ui.setProgressVisible(true);
        ui.updateProgress(0);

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

            async function writeSegment(base, data, label) {
                const sectors = images.sectorCount(data.length);
                ui.log(`擦除${label}（${sectors} 个扇区）…`, "info");
                for (let i = 0; i < sectors; i++) {
                    await serial.eraseExternalFlashSector(base + i * images.SECTOR_SIZE, timestamp);
                }

                ui.log(`写入${label}…`, "info");
                for (const chunk of images.writeChunks(data)) {
                    await serial.writeExternalFlashChunk(base + chunk.address, chunk.data, timestamp);
                    done += chunk.length;
                    ui.updateProgress((done / total) * 100);
                    if ((chunk.address / images.WRITE_CHUNK) % 16 === 0) void ui.paint();
                }

                ui.log(`校验${label}…`, "info");
                for (const sector of images.crcSectors(data)) {
                    const actual = await serial.readExternalFlashCrc32(
                        base + sector.address, sector.data.length, timestamp);
                    const expected = format.crc32(sector.data) >>> 0;
                    if (actual !== expected) {
                        throw new Error(`${label} 校验失败（0x${(base + sector.address).toString(16).toUpperCase()}）`);
                    }
                }

                const probes = [
                    0,
                    Math.max(0, Math.floor(data.length / 2 / images.WRITE_CHUNK) * images.WRITE_CHUNK),
                    Math.max(0, data.length - images.WRITE_CHUNK)
                ];
                for (const offset of probes) {
                    const expected = data.subarray(offset, Math.min(offset + images.WRITE_CHUNK, data.length));
                    const actual = await serial.readExternalFlashChunk(
                        base + offset, expected.length, timestamp);
                    if (expected.length !== actual.length ||
                        !expected.every((value, index) => value === actual[index])) {
                        throw new Error(`${label} 回读失败（0x${(base + offset).toString(16).toUpperCase()}）`);
                    }
                }
            }

            for (const entry of entries) {
                const { table, bytes } = entry;
                if (table.segments && table.segments.length) {
                    for (const seg of table.segments) {
                        const data = bytes.subarray(seg.offset, seg.offset + seg.size);
                        if (data.length !== seg.size) {
                            throw new Error(`${table.label} 分段长度不正确`);
                        }
                        await writeSegment(seg.base, data, `${table.label} ${seg.magic}`);
                    }
                } else {
                    await writeSegment(table.base, bytes, table.label);
                }
                ui.log(`${table.label}写入完成`, "success");
            }

            ui.updateProgress(100);
            ui.log("数据表写入完成", "success");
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
    for (const [groupKey, group] of Object.entries(tableGroups)) {
        if (group.loadBtn) {
            group.loadBtn.addEventListener("click", () => { void loadTablesNetwork(groupKey); });
        }
        if (group.writeBtn) {
            group.writeBtn.addEventListener("click", () => { void writeTables(groupKey); });
        }
        if (group.fileInput) {
            group.fileInput.addEventListener("change", () => loadTableFiles(groupKey, group.fileInput.files));
        }
    }

    images.FONTS.forEach(font => renderRow(font.key));
    radioTables.TABLES.forEach(table => renderTableRow(table.key));
    updateFileSummary();
    Object.keys(tableGroups).forEach(key => updateTableFileSummary(key));
    updateDataVersions();
    updateButtons();
})();
