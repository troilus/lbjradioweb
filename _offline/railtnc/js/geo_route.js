/* Train/route lookups over the timetable table.  No network fetch here, no
 * DOM, no line geometry: the map draws the reported fixes directly. */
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
    /* dmsToDeg() returns null when a coordinate field is corrupt.  Number(null)
     * is 0, which used to put a half-valid fix on the equator. */
    const rawLat = e.latDeg, rawLon = e.lonDeg;
    if (rawLat == null || rawLon == null || rawLat === '' || rawLon === '') {
      return null;
    }
    const lat = Number(rawLat), lon = Number(rawLon);
    if (!isFinite(lat) || !isFinite(lon)) return null;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
    if (Math.abs(lat) < 0.01 && Math.abs(lon) < 0.01) return null;
    return { lat, lon };
  }

  /* Every reported fix survives, grouped by train and ordered by time.  The
   * history table may merge two reports of one train, but the map uses the
   * raw store so each position is still drawn.  Only the newest fix carries
   * the visible label; older ones are drawn as small faded dots. */
  function fixTracks(entries) {
    const byNo = new Map();
    for (const e of (entries || [])) {
      const p = position(e);
      if (!p) continue;
      const no = String(e.trainNo || '--');
      const time = e.time || 0;
      if (!byNo.has(no)) byNo.set(no, []);
      byNo.get(no).push({
        no, lat: p.lat, lon: p.lon, time, e, latest: false,
      });
    }
    const out = [];
    for (const [no, fixes] of byNo) {
      fixes.sort((a, b) => a.time - b.time);
      const uniq = [];
      for (const f of fixes) {
        const last = uniq[uniq.length - 1];
        if (last && last.time === f.time &&
            Math.abs(last.lat - f.lat) < 1e-7 &&
            Math.abs(last.lon - f.lon) < 1e-7) continue;
        uniq.push(f);
      }
      if (!uniq.length) continue;
      uniq[uniq.length - 1].latest = true;
      out.push({ no, fixes: uniq, latest: uniq[uniq.length - 1] });
    }
    out.sort((a, b) => b.latest.time - a.latest.time);
    return out;
  }

  /* Match the train key as written: an optional series prefix plus the exact
   * number.  Never invent a letter in front of a bare number - "00886" is a
   * freight train, not G886.  Only leading zeros may be dropped, and only
   * while keeping the same prefix (or none). */
  function trainCandidates(no) {
    const raw = String(no == null ? '' : no).trim().toUpperCase();
    if (!raw) return [];
    const out = [raw];
    const m = /^([A-Z]*)(\d+)$/.exec(raw);
    if (m) {
      const short = m[2].replace(/^0+/, '');
      if (short && short !== m[2]) out.push(m[1] + short);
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
    const requested = String(no == null ? '' : no).trim().toUpperCase();
    let which = null;
    for (const k of trainCandidates(no)) {
      if (d.trains[k]) { which = k; break; }
    }
    /* Number-change pairs live in t.i (V996/V997) while routes.dat only has
     * one side; routes.js carries the alias map (V997 -> V996). */
    if (!which && d.aliases) {
      for (const k of trainCandidates(no)) {
        const base = d.aliases[k];
        if (base && d.trains[base]) { which = base; break; }
      }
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
      no: requested || which, base: which, received: String(no), variants: d.trains[which].length,
      from: stations[0] && stations[0].name,
      to: stations[stations.length - 1] && stations[stations.length - 1].name,
      km: st[st.length - 1][2],
      stations, lines, meta,
    };
  }

  const api = {
    ready, routeData, metaData, stName, lnName, position, fixTracks,
    trainCandidates, trainInfo, fmtMin,
  };
  global.RailGeo = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
