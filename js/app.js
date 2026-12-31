/* LBJ / TNC Log view wiring.
 *
 * Shell behaviour (console, progress, serial status pill, theme, routing) lives
 * in js/ui.js; the read flow follows UV Studio's js/flash.js (flash.js?v=84).
 */
;(function () {
    "use strict";

    const ui = window.UVToolsUI;
    const L = window.UVTOOLS_LBJ_LOG;
    const T = window.UVTOOLS_TNC_LOG;
    const serial = window.LBJSerial;
    const t = ui.t;

    const views = {
        lbj: {
            readBtn: document.getElementById("lbjReadBtn"),
            resultsEl: document.getElementById("lbjResults"),
            metaEl: document.getElementById("lbjMeta"),
            rowsEl: document.getElementById("lbjRows"),
            emptyEl: document.getElementById("lbjEmpty"),
            filterEl: document.getElementById("lbjFilter"),
            csvDownload: document.getElementById("lbjCsvDownload"),
            csvLink: document.getElementById("lbjCsvLink"),
            binDownload: document.getElementById("lbjBinDownload"),
            binLink: document.getElementById("lbjBinLink"),
            module: L,
            readFn: "readLog",
            op: "read-lbj-log",
            prefix: "lbj"
        },
        tnc: {
            readBtn: document.getElementById("tncReadBtn"),
            resultsEl: document.getElementById("tncResults"),
            metaEl: document.getElementById("tncMeta"),
            rowsEl: document.getElementById("tncRows"),
            emptyEl: document.getElementById("tncEmpty"),
            filterEl: document.getElementById("tncFilter"),
            csvDownload: document.getElementById("tncCsvDownload"),
            csvLink: document.getElementById("tncCsvLink"),
            binDownload: document.getElementById("tncBinDownload"),
            binLink: document.getElementById("tncBinLink"),
            module: T,
            readFn: "readTncLog",
            op: "read-tnc-log",
            prefix: "tnc"
        }
    };

    const state = {
        lbj: { rows: [], csvUrl: null, binUrl: null },
        tnc: { rows: [], csvUrl: null, binUrl: null }
    };

    // ---- Tables -------------------------------------------------------------

    function renderRows(kind) {
        const v = views[kind];
        const st = state[kind];
        if (!v || !v.rowsEl) return;
        const needle = (v.filterEl?.value ?? "").trim().toLowerCase();
        const rows = needle
            ? st.rows.filter(row =>
                String(row.train).toLowerCase().includes(needle) ||
                String(row.loco_number).toLowerCase().includes(needle))
            : st.rows;

        v.rowsEl.innerHTML = rows.map(row => "<tr>" + v.module.COLUMNS.map(column =>
            `<td>${ui.escapeHtml(row[column])}</td>`).join("") + "</tr>").join("");

        if (v.emptyEl) v.emptyEl.hidden = rows.length > 0;
    }

    for (const kind of Object.keys(views)) {
        const v = views[kind];
        if (v.filterEl) v.filterEl.addEventListener("input", () => renderRows(kind));
    }

    function updateReadButtons() {
        for (const v of Object.values(views)) {
            if (v.readBtn) v.readBtn.disabled = ui.isBusy();
        }
    }

    ui.onBusyChange(updateReadButtons);

    // ---- Read flow (UV Studio flash.js dump flow) ---------------------------

    async function readLog(kind) {
        const v = views[kind];
        const st = state[kind];
        if (!v || !v.module) return;
        const token = ui.beginOperation(v.op);
        if (!token) return;

        ui.showLog();
        ui.setProgressVisible(true);
        ui.updateProgress(0);
        if (v.resultsEl) v.resultsEl.hidden = true;
        if (v.csvDownload) v.csvDownload.style.display = "none";
        if (v.binDownload) v.binDownload.style.display = "none";

        try {
            if (!serial.isSupported()) {
                throw new Error(t("lbjBrowserUnsupported"));
            }

            if (!serial.isConnected()) await serial.connect();
            ui.log(t(`${v.prefix}Reading`), "info");

            const device = await serial.requestDeviceInfo();
            if (!(await serial.hasExternalFlashSupport(device.timestamp))) {
                throw new Error(t("lbjUnsupported"));
            }

            const image = await serial[v.readFn](device.timestamp, fraction => {
                ui.updateProgress(fraction * 100);
                void ui.paint();
            });

            const parsed = v.module.parseLog(image);
            st.rows = parsed.rows;

            if (st.csvUrl) { URL.revokeObjectURL(st.csvUrl); st.csvUrl = null; }
            if (st.binUrl) { URL.revokeObjectURL(st.binUrl); st.binUrl = null; }

            /* Reveal the download chips the way flash.js does (css/tools.css
               keeps .download-link at display:none until we show it). */
            if (v.csvLink && v.csvDownload) {
                st.csvUrl = URL.createObjectURL(new Blob(
                    [v.module.rowsToCsv(parsed.rows, { chinese: window.uvStudioI18n?.lang === "zh" })],
                    { type: "text/csv;charset=utf-8" }));
                v.csvLink.href = st.csvUrl;
                v.csvDownload.style.display = "flex";
            }
            if (v.binLink && v.binDownload) {
                st.binUrl = URL.createObjectURL(
                    new Blob([image], { type: "application/octet-stream" }));
                v.binLink.href = st.binUrl;
                v.binDownload.style.display = "flex";
            }

            if (v.metaEl) {
                const zone = `0x${v.module.LOG_BASE.toString(16).toUpperCase()}..0x${(v.module.LOG_BASE + v.module.LOG_SIZE - 1).toString(16).toUpperCase()}`;
                v.metaEl.textContent = t(`${v.prefix}Meta`, parsed.valid, parsed.unwritten, parsed.badCrc, zone);
            }
            if (v.resultsEl) v.resultsEl.hidden = false;
            if (v.filterEl) v.filterEl.value = "";
            renderRows(kind);

            ui.updateProgress(100);
            ui.log(t(`${v.prefix}ReadDone`, parsed.valid, device.name || "radio"), "success");
            setTimeout(() => ui.setProgressVisible(false), 800);
        } catch (error) {
            ui.setProgressVisible(false);
            ui.log(t("error", error?.message ?? String(error)), "error");
        } finally {
            ui.endOperation(token);
        }
    }

    for (const kind of Object.keys(views)) {
        const v = views[kind];
        if (v.readBtn) v.readBtn.addEventListener("click", () => { void readLog(kind); });
    }

    // ---- Boot ---------------------------------------------------------------

    if (!serial.isSupported()) {
        ui.log(t("lbjBrowserUnsupported"), "error");
    }
})();
