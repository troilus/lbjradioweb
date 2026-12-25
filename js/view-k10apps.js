/* K10 Apps — Broadcast, GPSInfo, LBJ RX and TDCS RX, installed through upstream
 * F4HWN 8.0.0's app pool (384 pages, 192 header slots). A paged app (LBJ RX
 * 8.0.0) lists its pages in the header map; its code area spans two pool
 * pages, which the installer reads from the image itself. */
;(function () {
    "use strict";

    const ui = window.UVToolsUI;
    const serial = window.LBJSerial;
    const catalog = window.UVTOOLS_CATALOG;
    const format = window.UVTOOLS_RADIO_FORMAT;
    const t = ui.t;

    const view = document.getElementById("k10apps-content");
    if (!view) return;

    const readBtn = document.getElementById("k10appsReadBtn");
    const installBtn = document.getElementById("k10appsInstallBtn");
    const installSelect = document.getElementById("k10appsInstallSelect");
    const metaEl = document.getElementById("k10appsMeta");
    const tableWrap = document.getElementById("k10appsTableWrap");
    const tableBody = document.getElementById("k10appsTableBody");

    const APPS = [
        { name: "Broadcast", file: "Broadcast.v0.5.app", version: "0.5", label: "Broadcast 0.5" },
        { name: "GPSInfo", file: "GPSInfo.v1.0.app", version: "1.0", label: "GPSInfo 1.0" },
        { name: "LBJ RX 8.0.0", file: "LBJRX-for-f4hwn-8.0.0.v0.5.0.app", version: "0.5.0", label: "LBJ RX 8.0.0 (LBJ/POCSAG)" },
        { name: "TDCS RX 8.0.0", file: "TDCSRX-for-f4hwn-8.0.0.v0.4.0.app", version: "0.4.0", label: "TDCS RX 8.0.0 (TDCS)" }
    ];

    // uv-k10pro-firmware-custom App/apps/app_overlay.h
    const POOL = {
        sector: 0x1000,
        slots: 192,
        pages: 384,
        lowBase: 0x2EC000,
        lowPages: 256,
        highTop: 0x160000,
        mapOffset: 0x64,
        mapMax: 64,
        codeOffset: 0x1000,
        assetOffset: 0x100,
        hdrPooled: 2
    };

    const statuses = new Map();   // slot -> APP_ERR_* code
    const headers = new Map();    // slot -> parsed header
    const slotPages = new Map();  // slot -> [pages]
    const appListEl = installSelect || null;

    function pageBase(page) {
        return page < POOL.lowPages
            ? POOL.lowBase + page * POOL.sector
            : POOL.highTop - (page - POOL.lowPages + 1) * POOL.sector;
    }

    function statusOf(data) {
        return data && data.length >= 2 ? data[1] : 0xFF;
    }

    function setMeta(text) {
        if (metaEl) metaEl.textContent = text || "";
    }

    function updateButtons() {
        const busy = ui.isBusy();
        if (readBtn) readBtn.disabled = busy;
        if (installBtn) installBtn.disabled = busy;
        if (appListEl) appListEl.disabled = busy;
    }

    ui.onBusyChange(updateButtons);

    function initAppSelect() {
        if (!appListEl) return;
        appListEl.innerHTML = "";
        APPS.forEach(app => {
            appListEl.appendChild(new Option(app.label, app.name));
        });
    }

    function render() {
        if (!tableBody) return;
        tableBody.innerHTML = "";
        const rows = Array.from(statuses.entries())
            .filter(([, code]) => code === 0)
            .sort((a, b) => a[0] - b[0]);
        rows.forEach(([slot]) => {
            const header = headers.get(slot) || {};
            const pages = slotPages.get(slot) || [];
            const tr = document.createElement("tr");
            tr.innerHTML =
                `<td class="slot-idx">${slot + 1}</td>` +
                `<td class="slot-name">${ui.escapeHtml(header.name || "?")}</td>` +
                `<td>${ui.escapeHtml(header.version || "?")}</td>` +
                `<td>${format.formatBytes(header.codeSize || 0)}</td>` +
                `<td>${pages.length ? pages.join(", ") : "?"}</td>` +
                `<td><button type="button" class="btn danger k10apps-erase-one" ` +
                `data-slot="${slot}" data-name="${ui.escapeHtml(header.name || "")}">删除</button></td>`;
            tableBody.appendChild(tr);
        });
        if (tableWrap) tableWrap.hidden = rows.length === 0;
    }

    async function readMap(slot, timestamp) {
        const head = await serial.appReadChunk(slot, POOL.mapOffset, 4, timestamp);
        const count = head[2];
        if (!count || count > POOL.mapMax) return null;
        const rest = await serial.appReadChunk(slot, POOL.mapOffset + 4, 2 * count, timestamp);
        return Array.from({ length: count }, (_, i) => rest[i * 2] | (rest[i * 2 + 1] << 8));
    }

    async function connectIfNeeded() {
        if (!serial.isSupported()) throw new Error(t("lbjBrowserUnsupported"));
        if (!serial.isConnected()) await serial.connect();
    }

    async function scan(timestamp) {
        statuses.clear();
        headers.clear();
        slotPages.clear();
        for (let slot = 0; slot < POOL.slots; slot++) {
            let info = null;
            try {
                info = format.parseAppInfo(await serial.appInfo(slot));
            } catch (error) {
                if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED" || !serial.isConnected()) throw error;
                statuses.set(slot, 0xFF);
                continue;
            }
            if (!info) continue;
            statuses.set(slot, info.status);
            if (info.status === 0) {
                headers.set(slot, info.header);
                if (info.header && info.header.hdrVersion === POOL.hdrPooled) {
                    try {
                        const pages = await readMap(slot, timestamp);
                        if (pages) slotPages.set(slot, pages);
                    } catch (error) {
                        if (error?.code === "UVSTUDIO_SERIAL_SESSION_CHANGED" || !serial.isConnected()) throw error;
                    }
                }
            }
        }
    }

    async function readInstalled() {
        const token = ui.beginOperation("apps-refresh");
        if (!token) return;
        ui.showLog();
        try {
            await connectIfNeeded();
            const device = await serial.requestDeviceInfo();
            setMeta("正在读取 K10 应用池…");
            await scan(device.timestamp);
            render();
            const n = Array.from(statuses.values()).filter(code => code === 0).length;
            setMeta(`已读取：${n} 个应用（共 ${POOL.slots} 个槽）。`);
            ui.log(`K10 应用：${n} 个已安装`, "success");
        } catch (error) {
            ui.log(t("appsError", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
            updateButtons();
        }
    }

    async function writeLogical(slot, offset, bytes, timestamp, onChunk) {
        for (let off = 0; off < bytes.length; off += format.APP_WRITE_CHUNK) {
            const chunk = bytes.subarray(off, Math.min(off + format.APP_WRITE_CHUNK, bytes.length));
            const status = statusOf(await serial.appWriteChunkRetry(
                slot, offset + off, timestamp, chunk,
                () => ui.log(t("slotRetry", offset + off), "info")));
            if (status !== 0) throw new Error(t(format.statusKey(format.APP_STATUS_KEYS, status)));
            if (onChunk) onChunk(chunk.length);
        }
    }

    async function installSelected() {
        const name = appListEl ? appListEl.value : APPS[0].name;
        const appDef = APPS.find(app => app.name === name);
        if (!appDef) return;
        const token = ui.beginOperation("apps-install", { critical: true });
        if (!token) return;
        ui.showLog();
        ui.setProgressVisible(true);
        ui.updateProgress(0);
        try {
            await connectIfNeeded();
            const device = await serial.requestDeviceInfo();
            const timestamp = device.timestamp;
            setMeta("正在读取 K10 应用池…");
            await scan(timestamp);
            render();

            ui.log(`正在下载 ${appDef.file}…`, "info");
            const url = catalog.downloadUrl("apps/" + appDef.file);
            const bytes = await catalog.fetchBinary(url);
            const parts = format.splitAppImage(bytes);
            if (parts.error) throw new Error(t(parts.error));
            const header = format.parseAppHeader(parts.header);
            /* The map lists C code pages + A asset pages + L log pages. The app
             * log is declared in APP_FLAG_LOG (bits 4-7); Broadcast v0.5 uses
             * two log sectors for its resume record. */
            const codeSectors = Math.ceil(parts.code.length / POOL.sector);
            const logSectors = (header.flags >> 4) & 0x0F;
            const need = codeSectors + logSectors;

            const usedPages = new Set();
            for (const [, pages] of slotPages) {
                pages.forEach(p => usedPages.add(p));
            }
            const slot = Array.from({ length: POOL.slots }, (_, i) => i)
                .find(i => statuses.get(i) === 2 && !usedPages.has(i));
            if (slot === undefined) throw new Error("没有空闲的应用槽");
            const free = [];
            for (let p = POOL.slots; p < POOL.pages; p++) if (!usedPages.has(p)) free.push(p);
            for (let p = 0; p < POOL.slots; p++) {
                if (statuses.get(p) === 2 && !usedPages.has(p)) free.push(p);
            }
            if (free.length < need) throw new Error("应用池空间不足");
            const pages = free.slice(0, need);

            ui.log(`安装 ${appDef.name} ${header.version || appDef.version} 到槽 ${slot + 1}…`, "info");
            let status = statusOf(await serial.appEraseMode(slot, timestamp, 0));
            if (status !== 0) throw new Error(t(format.statusKey(format.APP_STATUS_KEYS, status)));
            await writeLogical(slot, POOL.mapOffset, format.appPoolMapBytes(pages), timestamp);
            status = statusOf(await serial.appEraseMode(slot, timestamp, 2));
            if (status !== 0) throw new Error(t(format.statusKey(format.APP_STATUS_KEYS, status)));

            const total = parts.code.length + parts.assets.length || 1;
            let done = 0;
            const step = n => {
                done += n;
                ui.updateProgress((done / total) * 95);
            };
            if (parts.assets.length) await writeLogical(slot, POOL.assetOffset, parts.assets, timestamp, step);
            await writeLogical(slot, POOL.codeOffset, parts.code, timestamp, step);
            await writeLogical(slot, 0, parts.header, timestamp);

            ui.updateProgress(97);
            await ui.paint();
            const verdict = format.parseAppValidate(await serial.appValidate(slot));
            const vs = verdict ? verdict.status : 0xFF;
            if (vs !== 0 && !format.APP_STATUS_INCOMPATIBLE.has(vs)) {
                throw new Error(t(format.statusKey(format.APP_STATUS_KEYS, vs)));
            }
            ui.updateProgress(100);
            ui.log(`已安装 ${appDef.name} ${header.version || appDef.version} 到槽 ${slot + 1}`, "success");
            setMeta(`已安装 ${appDef.name} ${header.version || appDef.version}（槽 ${slot + 1}，${need} 页）。`);
            await scan(timestamp);
            render();
            setTimeout(() => ui.setProgressVisible(false), 1200);
        } catch (error) {
            ui.setProgressVisible(false);
            ui.log(t("appsError", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
            updateButtons();
        }
    }

    async function eraseApp(slot, name) {
        const proceed = await ui.confirm({
            title: "删除应用",
            body: `删除槽 ${slot + 1} 的 ${name || "应用"}？`,
            confirmLabel: "删除",
            danger: true
        });
        if (!proceed) return;
        const token = ui.beginOperation("apps-delete", { critical: true });
        if (!token) return;
        ui.showLog();
        try {
            await connectIfNeeded();
            const device = await serial.requestDeviceInfo();
            const status = statusOf(await serial.appEraseMode(slot, device.timestamp, 0));
            if (status !== 0) throw new Error(t(format.statusKey(format.APP_STATUS_KEYS, status)));
            ui.log(`已删除槽 ${slot + 1} 的 ${name || "应用"}`, "success");
            await scan(device.timestamp);
            render();
            setMeta(`已删除 ${name || "应用"}`);
        } catch (error) {
            ui.log(t("appsError", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
            updateButtons();
        }
    }

    if (readBtn) readBtn.addEventListener("click", () => { void readInstalled(); });
    if (installBtn) installBtn.addEventListener("click", () => { void installSelected(); });
    if (tableBody) {
        tableBody.addEventListener("click", event => {
            const button = event.target.closest(".k10apps-erase-one");
            if (!button) return;
            void eraseApp(Number(button.dataset.slot), button.dataset.name || "");
        });
    }

    initAppSelect();
    updateButtons();
})();
