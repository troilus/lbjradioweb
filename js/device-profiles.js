/* Radio-model profiles for the top-bar switch.
 *
 * Every sidebar entry carries data-devices listing the profiles it belongs to:
 *   k5v1 - classic UV-K5/K6 V1, only the four railway entries
 *   k1v3 - UV-K1 and UV-K5/K6 V3, every entry but the V1 decode tool
 *   k10  - UV-K10: calibration, firmware flashing, fonts/tables, channel
 *          editor, apps, train query and companion
 *
 * Kept as a pure module so the mapping can be tested without a browser.
 */
;(function () {
    "use strict";

    const DEVICES = ["k5v1", "k1v3", "k10"];
    const DEFAULT_DEVICE = "k1v3";

    function normalize(profile) {
        return DEVICES.includes(profile) ? profile : DEFAULT_DEVICE;
    }

    function visible(devices, profile) {
        const wanted = normalize(profile);
        return String(devices || "").split(/\s+/).includes(wanted);
    }

    /* items: [{ devices: "k5v1 k1v3 k10", route: "companion" }, ...]
     * Links without a route (train query) are skipped. */
    function firstRoute(items, profile) {
        const wanted = normalize(profile);
        const item = (items || []).find(entry =>
            entry.route && visible(entry.devices, wanted));
        return item ? item.route : null;
    }

    window.UVToolsDeviceProfiles = Object.freeze({
        DEVICES, DEFAULT_DEVICE, normalize, visible, firstRoute
    });
})();
