/* LBJ固件伴侣 APP 下载页.
 *
 * 安卓安装包放在 archive 根目录（与 .bin 固件同一个目录，文件名
 * LBJCompanion-v<版本>.apk），列表复用 catalog.js 的 archive listing 缓存，
 * 不会额外消耗 GitHub API 配额；iOS 版未上线，按钮保持置灰。
 */
;(function () {
    "use strict";

    const ui = window.UVToolsUI;
    const catalog = window.UVTOOLS_CATALOG;

    const view = document.getElementById("companion-content");
    if (!view || !ui || !catalog) return;

    const link = document.getElementById("companionApkLink");
    const meta = document.getElementById("companionApkMeta");
    const refreshBtn = document.getElementById("companionApkRefresh");

    let loaded = false;
    let loading = false;

    function formatSize(bytes) {
        const value = Number(bytes) || 0;
        if (value <= 0) return "";
        if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
        if (value >= 1024) return `${Math.round(value / 1024)} KB`;
        return `${value} B`;
    }

    function versionLabel(entry) {
        if (!entry) return "";
        if (entry.version) return `v${entry.version}${entry.suffix || ""}`;
        return entry.name;
    }

    function showDisabled(text, note) {
        if (!link) return;
        link.removeAttribute("href");
        link.removeAttribute("download");
        link.setAttribute("aria-disabled", "true");
        link.textContent = text;
        if (meta) meta.textContent = note;
    }

    function showEntry(entry) {
        if (!link) return;
        link.href = entry.url;
        link.setAttribute("download", entry.name);
        link.removeAttribute("aria-disabled");
        link.textContent = "下载 APK";
        link.title = entry.name;
        if (meta) {
            const size = formatSize(entry.size);
            meta.textContent = [versionLabel(entry), size].filter(Boolean).join(" · ");
        }
    }

    function render(result) {
        const entries = Array.isArray(result?.entries) ? result.entries : [];
        if (entries.length) {
            showEntry(entries[0]);
            return;
        }
        if (result?.error) {
            showDisabled("APK 暂不可用", "读取归档失败，请点「刷新」重试");
            return;
        }
        showDisabled("APK 暂未上传", "等待上传 archive/LBJCompanion-v*.apk");
    }

    async function load(force) {
        if (loading) return;
        loading = true;
        if (refreshBtn) {
            refreshBtn.disabled = true;
            refreshBtn.textContent = "刷新中…";
        }
        try {
            render(await catalog.loadApks({ force: Boolean(force) }));
            loaded = true;
        } catch (error) {
            console.warn("Companion APK listing failed:", error);
            showDisabled("APK 暂不可用", "读取归档失败，请点「刷新」重试");
        } finally {
            loading = false;
            if (refreshBtn) {
                refreshBtn.disabled = false;
                refreshBtn.textContent = "刷新";
            }
        }
    }

    ui.onViewChange(detail => {
        if (detail.view === "companion" && !loaded) load(false);
    });

    if (refreshBtn) {
        refreshBtn.addEventListener("click", () => load(true));
    }

    if (link) {
        link.addEventListener("click", event => {
            if (link.getAttribute("aria-disabled") === "true") event.preventDefault();
        });
    }
})();
