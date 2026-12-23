const test = require("node:test");
const assert = require("node:assert/strict");

global.window = {};
require("./device-profiles.js");
const profiles = global.window.UVToolsDeviceProfiles;

/* Mirrors the data-devices attributes of the 11 sidebar entries in index.html. */
const NAV = [
    { route: "guide", devices: "k1v3" },
    { route: "calibration", devices: "k1v3 k10" },
    { route: "flash", devices: "k1v3 k10" },
    { route: "font", devices: "k1v3" },
    { route: "slots", devices: "k1v3" },
    { route: "apps", devices: "k1v3" },
    { route: "channels", devices: "k1v3 k10" },
    { route: "lbj-log", devices: "k1v3" },
    { route: "k5tdcs", devices: "k5v1" },
    { route: "k10apps", devices: "k10" },
    { route: "k10assets", devices: "k10" },
    { route: "", devices: "k5v1 k1v3 k10" },   // 运行列车查询
    { route: "companion", devices: "k5v1 k1v3 k10" }
];

const shown = profile => NAV.filter(item => profiles.visible(item.devices, profile));

test("default profile is UV-K1 / K5 V3", () => {
    assert.equal(profiles.DEFAULT_DEVICE, "k1v3");
    assert.equal(profiles.normalize("nonsense"), "k1v3");
});

test("K5 V1 sees only the three railway entries", () => {
    assert.deepEqual(shown("k5v1").map(item => item.route),
        ["k5tdcs", "", "companion"]);
});

test("K1 / K5 V3 sees everything but the V1 decode entry", () => {
    const routes = shown("k1v3").map(item => item.route);
    assert.equal(routes.length, 10);
    assert.equal(routes.includes("k5tdcs"), false);
    assert.equal(routes.includes("guide"), true);
});

test("K10 sees calibration, flash, fonts, channels, apps, train query and companion", () => {
    assert.deepEqual(shown("k10").map(item => item.route),
        ["calibration", "flash", "channels", "k10apps", "k10assets", "", "companion"]);
});

test("first visible route lands on a page that exists for that model", () => {
    assert.equal(profiles.firstRoute(NAV, "k5v1"), "k5tdcs");
    assert.equal(profiles.firstRoute(NAV, "k1v3"), "guide");
    assert.equal(profiles.firstRoute(NAV, "k10"), "calibration");
    assert.equal(profiles.firstRoute(NAV, "bogus"), "guide");
});
