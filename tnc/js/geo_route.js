/* Train/route lookups over the local timetable table in data/.  No network,
 * no DOM, no line geometry: the map draws each reported fix directly. */
(function (global) {
  'use strict';

  /* The remote tables set ROUTE_DATA / ROUTE_META; tests use the neutral
   * names.  Accept either. */
  const routeData = () => global.RailRouteData || global.ROUTE_DATA || null;
  const metaData = () => global.RailTrainMeta || global.ROUTE_META || null;

  const ready = () => !!routeData();

  function stName(i) {
    const d = routeData();
    return d && d.stations ? d.stations[i] : null;
  }

  function lnName(i) {
    const d = routeData();
    return d && d.lines ? d.lines[i] : null;
  }

  function position(e) {
    if (!e) return null;
    const lat = Number(e.latDeg), lon = Number(e.lonDeg);
    if (!isFinite(lat) || !isFinite(lon)) return null;
    if (Math.abs(lat) < 0.01 && Math.abs(lon) < 0.01) return null;
    return { lat, lon };
  }

  /* One marker per train number, at its newest reported fix.  Older fixes
   * are deliberately not drawn: no arrows, no line joining them. */
  function latestFixes(entries) {
    const byNo = new Map();
    for (const e of (entries || [])) {
      const p = position(e);
      if (!p) continue;
      const no = String(e.trainNo || '--');
      const time = e.time || 0;
      const old = byNo.get(no);
      if (old && old.time > time) continue;
      byNo.set(no, {
        no, time, lat: p.lat, lon: p.lon, e,
        pts: [{ lat: p.lat, lon: p.lon, time, e }],
      });
    }
    const out = Array.from(byNo.values());
    for (const t of out) {
      t.last = { lat: t.lat, lon: t.lon, time: t.time, e: t.e };
    }
    out.sort((a, b) => b.time - a.time);
    return out;
  }

  /* The LBJ train field is often bare digits ("503"), while the timetable
   * keys carry a series letter ("G503", "C503", ...). */
  function trainCandidates(no) {
    const raw = String(no == null ? '' : no).trim().toUpperCase();
    if (!raw) return [];
    const out = [raw];
    const digits = raw.replace(/[^0-9]/g, '');
    if (digits) {
      for (const p of ['G', 'D', 'C', 'Z', 'T', 'K', 'S', 'V', 'L']) out.push(p + digits);
      const short = digits.replace(/^0+/, '') || digits;
      if (short !== digits) {
        out.push(short);
        for (const p of ['G', 'D', 'C', 'Z', 'T', 'K']) out.push(p + short);
      }
    }
    return out.filter((v, i) => v && out.indexOf(v) === i);
  }

  function fmtMin(v) {
    if (v == null || !isFinite(v)) return '--:--';
    const n = Math.max(0, Math.floor(v));
    const day = Math.floor(n / 1440);
    const hh = String(Math.floor((n % 1440) / 60)).padStart(2, '0');
    const mm = String(n % 60).padStart(2, '0');
    return hh + ':' + mm + (day ? '+' + day : '');
  }

  /* All info the right column needs for one train. */
  function trainInfo(no) {
    const d = routeData();
    if (!d || !d.trains) return null;
    let which = null;
    for (const k of trainCandidates(no)) {
      if (d.trains[k]) { which = k; break; }
    }
    if (!which) return null;
    const st = d.trains[which][0];
    if (!st || !st.length) return null;
    const times = (d.times && d.times[which] && d.times[which][0]) || [];
    const stations = st.map((s, i) => {
      const t = times.find((x) => x[0] === i);
      return {
        name: stName(s[0]), line: lnName(s[1]) || String(s[1]),
        km: s[2], arr: t ? t[1] : null, dep: t ? t[2] : null,
      };
    });
    const lines = [];
    for (const s of stations) {
      for (const part of String(s.line).split('/')) {
        if (part && lines.indexOf(part) < 0) lines.push(part);
      }
    }
    const meta = metaData() && metaData().trains && metaData().trains[which];
    return {
      no: which, received: String(no), variants: d.trains[which].length,
      from: stations[0] && stations[0].name,
      to: stations[stations.length - 1] && stations[stations.length - 1].name,
      km: st[st.length - 1][2],
      stations, lines, meta,
    };
  }

  const api = {
    ready, routeData, metaData, stName, lnName, position, latestFixes,
    trainCandidates, trainInfo, fmtMin,
  };
  global.RailGeo = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
