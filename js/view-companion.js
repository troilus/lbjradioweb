/* LBJ固件伴侣 APP 下载页.
 *
 * 安卓安装包和离线网页版 ZIP 都放在 archive 根目录（与 .bin 固件同一个目录）：
 * LBJCompanion-v<版本>.apk 和 RAILTNC-offline-v<版本>.zip。两个列表复用
 * catalog.js 的 archive listing 缓存，只花一次 GitHub API 请求；iOS 版未上线，
 * 按钮保持置灰。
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
    const zipLink = document.getElementById("companionZipLink");
    const zipMeta = document.getElementById("companionZipMeta");
    const zipRefreshBtn = document.getElementById("companionZipRefresh");
    const apkCard = link ? link.closest(".companion-card") : null;
    const changelogBody = apkCard ? apkCard.querySelector(".companion-changelog-body") : null;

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

    function showDisabled(target, text, note) {
        if (!target.link) return;
        target.link.removeAttribute("href");
        target.link.removeAttribute("download");
        target.link.setAttribute("aria-disabled", "true");
        target.link.textContent = text;
        if (target.meta) target.meta.textContent = note;
    }

    function showEntry(target, entry, text) {
        if (!target.link || !entry) return;
        target.link.href = entry.url;
        target.link.setAttribute("download", entry.name);
        target.link.removeAttribute("aria-disabled");
        target.link.textContent = text;
        target.link.title = entry.name;
        if (target.meta) {
            const size = formatSize(entry.size);
            target.meta.textContent = [versionLabel(entry), size].filter(Boolean).join(" · ");
        }
    }

    const apkTarget = { link, meta };
    const zipTarget = { link: zipLink, meta: zipMeta };

    function renderApk(result) {
        const entries = Array.isArray(result?.entries) ? result.entries : [];
        if (entries.length) {
            showEntry(apkTarget, entries[0], "下载 APK");
            return;
        }
        if (result?.error) {
            showDisabled(apkTarget, "APK 暂不可用", "读取归档失败，请点「刷新」重试");
            return;
        }
        showDisabled(apkTarget, "APK 暂未上传", "等待上传 archive/LBJCompanion-v*.apk");
    }

    function renderZip(result) {
        const entries = Array.isArray(result?.entries) ? result.entries : [];
        if (entries.length) {
            showEntry(zipTarget, entries[0], "下载 ZIP");
            return;
        }
        if (result?.error) {
            showDisabled(zipTarget, "ZIP 暂不可用", "读取归档失败，请点「刷新」重试");
            return;
        }
        showDisabled(zipTarget, "ZIP 暂未上传", "等待上传 archive/RAILTNC-offline-v*.zip");
    }

    function setBusy(busy) {
        for (const btn of [refreshBtn, zipRefreshBtn]) {
            if (!btn) continue;
            btn.disabled = busy;
            btn.textContent = busy ? "刷新中…" : "刷新";
        }
    }

    /* The static changelog is historical; the current release notes come from
     * archive/LBJCompanion-latest.json so a new APK publish always shows up. */
    async function loadLatestNotes() {
        if (!changelogBody) return;
        try {
            const res = await fetch("archive/LBJCompanion-latest.json?t=" + Date.now(), {
                cache: "no-store"
            });
            if (!res.ok) return;
            const info = await res.json();
            const version = String(info.version || "").replace(/^v/i, "").trim();
            if (!version) return;
            if (changelogBody.querySelector(`[data-version="${version}"]`)) return;
            const notes = Array.isArray(info.notes) ? info.notes : [];
            const item = document.createElement("div");
            item.className = "companion-release-item";
            item.dataset.version = version;
            const head = document.createElement("div");
            head.className = "companion-release-head";
            const title = document.createElement("strong");
            title.textContent = "v" + version;
            const date = document.createElement("span");
            date.textContent = info.published || "";
            head.append(title, date);
            item.append(head);
            if (notes.length) {
                const list = document.createElement("ul");
                list.className = "companion-release-list";
                for (const note of notes) {
                    const li = document.createElement("li");
                    li.textContent = String(note);
                    list.append(li);
                }
                item.append(list);
            }
            changelogBody.prepend(item);
        } catch (error) {
            console.warn("Companion latest notes failed:", error);
        }
    }

    async function load(force) {
        if (loading) return;
        loading = true;
        setBusy(true);
        try {
            /* loadOfflineZips() reuses the listing loadApks() just cached, so this
             * stays a single GitHub API request. */
            renderApk(await catalog.loadApks({ force: Boolean(force) }));
            renderZip(await catalog.loadOfflineZips({ force: Boolean(force) }));
            loaded = true;
        } catch (error) {
            console.warn("Companion archive listing failed:", error);
            showDisabled(apkTarget, "APK 暂不可用", "读取归档失败，请点「刷新」重试");
            showDisabled(zipTarget, "ZIP 暂不可用", "读取归档失败，请点「刷新」重试");
        } finally {
            loading = false;
            setBusy(false);
        }
    }

    ui.onViewChange(detail => {
        if (detail.view === "companion" && !loaded) load(false);
    });

    loadLatestNotes();

    for (const btn of [refreshBtn, zipRefreshBtn]) {
        if (btn) btn.addEventListener("click", () => load(true));
    }

    for (const target of [apkTarget, zipTarget]) {
        if (!target.link) continue;
        target.link.addEventListener("click", event => {
            if (target.link.getAttribute("aria-disabled") === "true") event.preventDefault();
        });
    }
})();
