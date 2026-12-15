/* APRS 1.0 info-field codec: the common packet types an APRS client needs
 * on the air (uncompressed and compressed positions, status, messages,
 * objects, weather, telemetry). Unknown types are kept as raw text.
 */
(function (global) {
  'use strict';

  function pad(n, width) {
    let s = String(n);
    while (s.length < width) s = '0' + s;
    return s;
  }

  function num(s) {
    return /^\d+$/.test(s) ? parseInt(s, 10) : NaN;
  }

  function formatLatLon(lat, lon) {
    return Math.abs(lat).toFixed(4) + (lat >= 0 ? 'N' : 'S') + ', ' +
      Math.abs(lon).toFixed(4) + (lon >= 0 ? 'E' : 'W');
  }

  /* Parse a position body that starts with the latitude (no APRS data type
   * char). Returns null when neither format matches. */
  function parsePosition(rest) {
    if (!rest || rest.length < 12) return null;

    /* Uncompressed: ddmm.mmN + table + dddmm.mmW + symbol + comment */
    if (rest.length >= 19) {
      const latStr = rest.slice(0, 8);
      const table = rest[8];
      const lonStr = rest.slice(9, 18);
      const symbol = rest[18];
      const mLat = /^(\d{2})(\d{2}\.\d{2})([NS])$/.exec(latStr);
      const mLon = /^(\d{3})(\d{2}\.\d{2})([EW])$/.exec(lonStr);
      if (mLat && mLon && table >= ' ' && symbol >= ' ') {
        const latDeg = parseInt(mLat[1], 10);
        const latMin = parseFloat(mLat[2]);
        const lonDeg = parseInt(mLon[1], 10);
        const lonMin = parseFloat(mLon[2]);
        if (latMin < 60 && lonMin < 60) {
          let lat = latDeg + latMin / 60;
          let lon = lonDeg + lonMin / 60;
          if (mLat[3] === 'S') lat = -lat;
          if (mLon[3] === 'W') lon = -lon;
          if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
            return {
              lat, lon, symbolTable: table, symbol,
              comment: rest.slice(19), compressed: false,
            };
          }
        }
      }
    }

    /* Compressed: table + 4 base-91 lat + 4 base-91 lon + symbol + 2 cs/alt */
    if (rest.length >= 12) {
      const table = rest[0];
      const latChars = rest.slice(1, 5);
      const lonChars = rest.slice(5, 9);
      const symbol = rest[9];
      const ok = (s) => {
        for (let i = 0; i < s.length; i++) {
          const c = s.charCodeAt(i);
          if (c < 33 || c > 124) return false;
        }
        return true;
      };
      if (table >= ' ' && symbol >= ' ' && ok(latChars) && ok(lonChars)) {
        let vlat = 0;
        let vlon = 0;
        for (let i = 0; i < 4; i++) {
          vlat = vlat * 91 + (latChars.charCodeAt(i) - 33);
          vlon = vlon * 91 + (lonChars.charCodeAt(i) - 33);
        }
        const lat = 90 - vlat / 380926;
        const lon = -180 + vlon / 190463;
        if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
          return {
            lat, lon, symbolTable: table, symbol,
            comment: rest.slice(12), compressed: true,
            csBytes: [rest.charCodeAt(10), rest.charCodeAt(11)],
          };
        }
      }
    }
    return null;
  }

  function positionResult(result, pos) {
    result.type = 'position';
    result.lat = pos.lat;
    result.lon = pos.lon;
    result.symbol = pos.symbol;
    result.symbolTable = pos.symbolTable;
    result.comment = pos.comment;
    result.compressed = !!pos.compressed;
    result.summary = formatLatLon(pos.lat, pos.lon) +
      (pos.comment ? ' ' + pos.comment.trim() : '');
    return result;
  }

  /* Decode an APRS info field (the bytes after the AX.25 PID). */
  function decodeInfo(info) {
    const s = String(info || '');
    const result = { raw: s, type: 'unknown', summary: s };
    if (!s.length) {
      result.type = 'empty';
      result.summary = '(empty)';
      return result;
    }
    const t = s[0];
    result.typeCode = t;

    if (t === '!' || t === '=' || t === '/' || t === '@') {
      let rest = s.slice(1);
      let timestamp = null;
      if (t === '/' || t === '@') {
        if (rest.length < 7) {
          result.type = 'position';
          result.summary = 'Position (truncated): ' + s;
          return result;
        }
        timestamp = rest.slice(0, 7);
        rest = rest.slice(7);
      }
      const pos = parsePosition(rest);
      if (pos) {
        positionResult(result, pos);
        result.timestamp = timestamp;
        result.messaging = (t === '=' || t === '@');
        return result;
      }
      result.type = 'position';
      result.summary = 'Position (unparsed): ' + s;
      return result;
    }

    if (t === '>') {
      result.type = 'status';
      result.status = s.slice(1);
      result.summary = result.status;
      return result;
    }

    if (t === ':') {
      if (s.length < 11 || s[10] !== ':') {
        result.type = 'message';
        result.summary = 'Message (truncated): ' + s;
        return result;
      }
      const to = s.slice(1, 10).trim();
      let body = s.slice(11);
      let messageId = null;
      const m = /^(.*?)\{([0-9A-Za-z]+)$/.exec(body);
      if (m) {
        body = m[1];
        messageId = m[2];
      }
      result.type = 'message';
      result.to = to;
      result.text = body;
      result.messageId = messageId;
      result.summary = to + ': ' + body;
      return result;
    }

    if (t === ';' && s.length >= 18) {
      const name = s.slice(1, 10).trim();
      const live = s[10] === '*';
      const timestamp = s.slice(11, 18);
      const rest = s.slice(18);
      result.type = 'object';
      result.name = name;
      result.live = live;
      result.timestamp = timestamp;
      const pos = parsePosition(rest);
      if (pos) {
        result.lat = pos.lat;
        result.lon = pos.lon;
        result.symbol = pos.symbol;
        result.symbolTable = pos.symbolTable;
        result.comment = pos.comment;
        result.compressed = !!pos.compressed;
        result.summary = 'Object ' + name + ' ' + formatLatLon(pos.lat, pos.lon) +
          (pos.comment ? ' ' + pos.comment.trim() : '');
      } else {
        result.comment = rest;
        result.summary = 'Object ' + name + ': ' + rest;
      }
      return result;
    }

    if (t === '_') {
      result.type = 'weather';
      result.text = s.slice(1);
      result.summary = 'Weather: ' + result.text;
      return result;
    }

    if (t === 'T' && s[1] === '#') {
      result.type = 'telemetry';
      result.text = s.slice(2);
      result.summary = 'Telemetry: ' + result.text;
      return result;
    }

    if (t === ')') {
      result.type = 'item';
      result.summary = 'Item: ' + s.slice(1);
      return result;
    }

    if (t === '?') {
      result.type = 'query';
      result.summary = 'Query: ' + s.slice(1);
      return result;
    }

    if (t === "'" || t === '`') {
      result.type = 'mic-e';
      result.summary = 'Mic-E: ' + s.slice(1);
      return result;
    }

    return result;
  }

  /* ddmm.mm / dddmm.mm with carry from 59.999 min into the degree. */
  function coordPart(value, degWidth) {
    const abs = Math.abs(value);
    let deg = Math.floor(abs);
    let hundredths = Math.round((abs - deg) * 60 * 100);
    if (hundredths >= 6000) {
      hundredths -= 6000;
      deg += 1;
    }
    return pad(deg, degWidth) + pad(Math.floor(hundredths / 100), 2) +
      '.' + pad(hundredths % 100, 2);
  }

  function encodeLat(lat) {
    return coordPart(lat, 2) + (lat < 0 ? 'S' : 'N');
  }

  function encodeLon(lon) {
    return coordPart(lon, 3) + (lon < 0 ? 'W' : 'E');
  }

  /* opts: { lat, lon, comment, messaging=true, table='/', symbol='>' } */
  function encodePosition(opts) {
    const o = opts || {};
    const lat = Number(o.lat);
    const lon = Number(o.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) ||
        lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      throw new Error('Invalid coordinates');
    }
    const table = o.table || '/';
    const symbol = o.symbol || '>';
    const comment = o.comment === undefined ? '' : String(o.comment);
    return (o.messaging === false ? '!' : '=') + encodeLat(lat) + table +
      encodeLon(lon) + symbol + comment;
  }

  function encodeStatus(text) {
    return '>' + String(text || '');
  }

  /* opts: { to, text, id } — addressee padded to 9 characters. */
  function encodeMessage(opts) {
    const o = opts || {};
    const to = String(o.to || '').trim().toUpperCase();
    if (!to || to.length > 9) throw new Error('Invalid message addressee');
    const text = String(o.text || '');
    if (!text) throw new Error('Message text is empty');
    const id = o.id ? '{' + String(o.id) : '';
    return ':' + to + ' '.repeat(9 - to.length) + ':' + text + id;
  }

  const api = {
    parsePosition, decodeInfo, encodePosition, encodeStatus, encodeMessage,
    encodeLat, encodeLon, formatLatLon,
  };
  global.Aprs = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
