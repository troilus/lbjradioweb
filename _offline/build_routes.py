#!/usr/bin/env python3
"""Build the external-flash LBJ timetable / route table.

Source data:
  https://cr.xanyi.eu.org/routes.js   (ROUTE_DATA)
  https://cr.xanyi.eu.org/meta.js     (ROUTE_META)

The generated archive/tables/rail-routes.bin is one logical table split over
four flash regions by the web writer:

  0x013000..0x014FFF   8 KiB  string pool, magic "LBJS"
  0x1DE000..0x1FFFFF 136 KiB  train records (main), magic "LBJR"
  0x016000..0x017FFF   8 KiB  train-number aliases, magic "LBJA"
  0x015000..0x015FFF   4 KiB  train records (overflow), magic "LBJX"

LBJS (little endian, 32-byte header):
  0  magic[4] "LBJS"
  4  version u8 = 1
  5  reserved u8
  6  station_count u16
  8  depot_count u16
  10 reserved u16
  12 station_off u32 (offset of the u16 station offset array)
  16 station_names u32 (offset of the station name pool)
  20 depot_off u32
  24 depot_names u32
  28 total_len u32 (used bytes, including header)
  station offsets: station_count+1 u16 values relative to station_names;
  depot offsets: depot_count+1 u16 values relative to depot_names.
  Names are GB2312 bytes, not NUL terminated.

LBJR (little endian, 32-byte header):
  0  magic[4] "LBJR"
  4  version u8 = 1
  5  prefix_count u8
  6  reserved u16
  8  train_count u16
  10 main_records u16 (records stored in the main segment; the rest in LBJX)
  12 rec_bits u16 = 77
  14 reserved u16
  16 prefix_off u32 = 32
  20 records_off u32 = 32 + prefix_count * 8
  24 total_len u32 (main segment used bytes)
  28 data_version u32 (meta.js "ver", e.g. 20270105)
  prefix group 8 B: prefix[2], count u16, start_index u32
  records: 77 bits little-endian, sorted by train number within each group:
    number 14, origin 10, dest 10, km 13, dep 11 (2047 = no times),
    arr 13 (minutes since departure-day 00:00), depot 6 (63 = unknown).
  LBJX holds records [main_records .. train_count) from a fresh byte boundary:
    0 magic[4] "LBJX", 4 version u8 = 1, 8 count u16,
    12 rec_bits u16 = 77, 16 total_len u32 (32 + record bytes).

LBJA (little endian, 32-byte header):
  0  magic[4] "LBJA"
  4  version u8 = 1
  5  group_count u8
  6  reserved u16
  8  alias_count u16
  10 reserved u16
  12 group_off u32 = 32
  16 total_len u32
  group entry 12 B: prefix[2], count u16, data_off u32, delta_len u16,
  reserved u16.  Each group's data block is delta_len bytes of LEB128 alias
  number deltas (sorted ascending, previous starts at 0), followed by
  ceil(count * 6 / 8) bytes of 6-bit target-delta codes (little-endian bit
  stream; target = alias + (code - 32), same prefix).

The packed data must fit the flash regions; the script fails instead of
overflowing.  Usage:
    python _offline/build_routes.py
    python _offline/build_routes.py --routes routes.js --meta meta.js
"""

import argparse
import json
import re
import struct
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
OUT_DIR = REPO / "archive" / "tables"
OUT_FILE = OUT_DIR / "rail-routes.bin"

STR_SIZE = 0x2000
DATA_SIZE = 0x22000
ALIAS_SIZE = 0x2000
EXT_SIZE = 0x1000
STR_BASE = 0x013000
EXT_BASE = 0x015000
ALIAS_BASE = 0x016000
DATA_BASE = 0x1DE000

ROUTES_URL = "https://cr.xanyi.eu.org/routes.js"
META_URL = "https://cr.xanyi.eu.org/meta.js"

KEY_RE = re.compile(r"^([A-Z]{1,2})(\d+)$")


def read_source(path, url):
    if path:
        return Path(path).read_text(encoding="utf-8")
    req = urllib.request.Request(url, headers={"User-Agent": "lbjradioweb-build/1"})
    with urllib.request.urlopen(req, timeout=180) as response:
        return response.read().decode("utf-8")


def parse_js_object(text):
    start = text.find("{")
    if start < 0:
        raise SystemExit("no JavaScript object found")
    body = text[start:].strip()
    if body.endswith(";"):
        body = body[:-1].strip()
    return json.loads(body)


def gb2312(text, what):
    try:
        return text.encode("gb2312")
    except UnicodeEncodeError as exc:
        raise SystemExit(f"{what} is not GB2312: {text!r} ({exc})")


def build_strings(station_names, depot_names):
    station_offsets = []
    station_pool = bytearray()
    for name in station_names:
        station_offsets.append(len(station_pool))
        station_pool.extend(gb2312(name, "station name"))
    station_offsets.append(len(station_pool))
    if station_pool and len(station_pool) > 0xFFFF:
        raise SystemExit("station name pool exceeds 16-bit offsets")

    depot_offsets = []
    depot_pool = bytearray()
    for name in depot_names:
        depot_offsets.append(len(depot_pool))
        depot_pool.extend(gb2312(name, "depot name"))
    depot_offsets.append(len(depot_pool))
    if depot_pool and len(depot_pool) > 0xFFFF:
        raise SystemExit("depot name pool exceeds 16-bit offsets")

    station_off = 32
    station_names_off = station_off + 2 * len(station_offsets)
    depot_off = station_names_off + len(station_pool)
    depot_names_off = depot_off + 2 * len(depot_offsets)
    total = depot_names_off + len(depot_pool)
    if total > STR_SIZE:
        raise SystemExit(f"LBJS strings do not fit {STR_SIZE} B: {total} B")

    out = bytearray(b"\xff" * STR_SIZE)
    struct.pack_into("<4sBBHHHIIIII", out, 0,
                     b"LBJS", 1, 0,
                     len(station_names), len(depot_names), 0,
                     station_off, station_names_off,
                     depot_off, depot_names_off, total)
    pos = station_off
    for off in station_offsets:
        struct.pack_into("<H", out, pos, off)
        pos += 2
    out[station_names_off:station_names_off + len(station_pool)] = station_pool
    pos = depot_off
    for off in depot_offsets:
        struct.pack_into("<H", out, pos, off)
        pos += 2
    out[depot_names_off:depot_names_off + len(depot_pool)] = depot_pool
    return bytes(out), total


def build_data(routes, meta):
    trains = routes.get("trains") or {}
    times = routes.get("times") or {}
    stations = routes.get("stations") or []
    meta_trains = (meta.get("trains") or {}) if meta else {}

    entries = []
    station_ids = set()
    depot_names = set()
    for key in trains:
        match = KEY_RE.match(key)
        if not match:
            continue
        prefix, number_s = match.groups()
        number = int(number_s, 10)
        if number > 0x3FFF:
            raise SystemExit(f"train number does not fit 14 bits: {key}")
        st = trains[key][0] if trains[key] else None
        if not st:
            continue
        origin_idx = int(st[0][0])
        dest_idx = int(st[-1][0])
        station_ids.add(origin_idx)
        station_ids.add(dest_idx)
        mt = meta_trains.get(key)
        depot = mt[3] if isinstance(mt, list) and len(mt) > 3 and mt[3] else ""
        if depot:
            depot_names.add(depot)
        entries.append((key, prefix, number, origin_idx, dest_idx, st, depot))

    station_index = sorted(station_ids)
    station_names = [str(stations[i]) for i in station_index]
    if len(station_names) > 1024:
        raise SystemExit(f"station count does not fit 10 bits: {len(station_names)}")
    station_id = {idx: n for n, idx in enumerate(station_index)}
    if len(depot_names) > 63:
        raise SystemExit(f"depot count does not fit 6 bits: {len(depot_names)}")
    depot_list = sorted(depot_names)
    depot_id = {name: i for i, name in enumerate(depot_list)}

    groups = {}
    for key, prefix, number, origin_idx, dest_idx, st, depot in entries:
        origin = station_id[origin_idx]
        dest = station_id[dest_idx]
        km = st[-1][2]
        km = int(km) if km is not None else 0
        if km < 0 or km > 0x1FFF:
            raise SystemExit(f"km does not fit 13 bits: {key} -> {km}")
        t = times.get(key) or []
        stops = t[0] if t else []
        dep = 2047
        arr = 0
        if stops:
            first = stops[0]
            last = stops[-1]
            if len(first) >= 3 and first[2] is not None and len(last) >= 2 and last[1] is not None:
                dep = int(first[2])
                arr = int(last[1])
                if dep < 0 or dep > 1439:
                    raise SystemExit(f"departure minute out of range: {key} -> {dep}")
                if arr < 0 or arr > 0x1FFF:
                    raise SystemExit(f"arrival minute does not fit 13 bits: {key} -> {arr}")
        did = depot_id[depot] if depot else 63
        groups.setdefault(prefix, []).append(
            (number, origin, dest, km, dep, arr, did))

    records = bytearray()
    bitpos = 0

    def put_bits(value, width):
        nonlocal bitpos
        for i in range(width):
            if (bitpos & 7) == 0:
                records.append(0)
            if (value >> i) & 1:
                records[-1] |= 1 << (bitpos & 7)
            bitpos += 1

    prefixes = sorted(groups)
    if len(prefixes) > 64:
        raise SystemExit(f"prefix count too large: {len(prefixes)}")
    group_table = []
    train_count = 0
    for prefix in prefixes:
        items = sorted(groups[prefix], key=lambda x: x[0])
        start = train_count
        for number, origin, dest, km, dep, arr, did in items:
            put_bits(number, 14)
            put_bits(origin, 10)
            put_bits(dest, 10)
            put_bits(km, 13)
            put_bits(dep, 11)
            put_bits(arr, 13)
            put_bits(did, 6)
            train_count += 1
        pb = prefix.encode("ascii")
        if len(pb) > 2:
            raise SystemExit(f"prefix too long: {prefix}")
        group_table.append((pb.ljust(2, b"\0"), len(items), start))
    if train_count > 0xFFFF:
        raise SystemExit(f"train count does not fit 16 bits: {train_count}")
    if train_count == 0:
        raise SystemExit("route table has no trains")

    prefix_off = 32
    records_off = prefix_off + len(group_table) * 8
    ver_s = re.sub(r"\D", "", str((meta or {}).get("ver", "")))
    data_version = int(ver_s[:8]) if ver_s else 0
    max_main = ((DATA_SIZE - records_off) * 8) // 77
    main_records = min(train_count, (max_main // 8) * 8)
    if main_records <= 0:
        raise SystemExit("LBJR main segment cannot hold any records")
    main_bytes = (main_records * 77 + 7) // 8
    main_total = records_off + main_bytes
    if main_total > DATA_SIZE:
        raise SystemExit(
            f"LBJR records do not fit {DATA_SIZE} B: {main_total} B")
    ext_count = train_count - main_records
    ext_records = bytes(records[main_bytes:])
    ext_total = 32 + len(ext_records)
    if ext_total > EXT_SIZE:
        raise SystemExit(
            f"LBJX overflow records do not fit {EXT_SIZE} B: {ext_total} B "
            f"({ext_count} trains)")
    out = bytearray(b"\xff" * DATA_SIZE)
    struct.pack_into("<4sBBHHHHHIIII", out, 0,
                     b"LBJR", 1, len(group_table), 0,
                     train_count, main_records, 77, 0,
                     prefix_off, records_off, main_total, data_version)
    pos = prefix_off
    for pfx, count, start in group_table:
        struct.pack_into("<2sHI", out, pos, pfx, count, start)
        pos += 8
    out[records_off:records_off + main_bytes] = records[:main_bytes]
    ext = bytearray(b"\xff" * EXT_SIZE)
    ext[0:4] = b"LBJX"
    ext[4] = 1
    struct.pack_into("<H", ext, 8, ext_count)
    struct.pack_into("<H", ext, 12, 77)
    struct.pack_into("<I", ext, 16, ext_total)
    ext[32:ext_total] = ext_records
    return (bytes(out), main_total, bytes(ext), ext_total, train_count,
            len(group_table), station_names, depot_list)


def build_aliases(routes):
    trains = routes.get("trains") or {}
    aliases = routes.get("aliases") or {}
    groups = {}
    for key, base in aliases.items():
        if key in trains or base not in trains:
            continue
        ma = KEY_RE.match(key)
        mb = KEY_RE.match(base)
        if not ma or not mb:
            continue
        prefix, number_s = ma.groups()
        base_prefix, base_s = mb.groups()
        if prefix != base_prefix:
            raise SystemExit(f"cross-prefix alias unsupported: {key} -> {base}")
        number = int(number_s, 10)
        base_no = int(base_s, 10)
        delta = base_no - number
        if number > 0x3FFF or not -32 <= delta <= 31:
            raise SystemExit(f"alias out of range: {key} -> {base}")
        groups.setdefault(prefix, []).append((number, delta))

    prefixes = sorted(groups)
    if len(prefixes) > 255:
        raise SystemExit(f"alias group count too large: {len(prefixes)}")
    alias_count = sum(len(v) for v in groups.values())
    if alias_count > 0xFFFF:
        raise SystemExit(f"alias count too large: {alias_count}")

    out = bytearray(b"\xff" * ALIAS_SIZE)
    out[0:4] = b"LBJA"
    out[4] = 1
    out[5] = len(prefixes)
    struct.pack_into("<H", out, 8, alias_count)
    struct.pack_into("<I", out, 12, 32)
    pos = 32 + len(prefixes) * 12
    entries = []
    for prefix in prefixes:
        items = sorted(groups[prefix], key=lambda x: x[0])
        deltas = bytearray()
        codes = bytearray()
        acc = 0
        nbits = 0
        prev = 0
        for number, delta in items:
            d = number - prev
            prev = number
            while d >= 0x80:
                deltas.append((d & 0x7F) | 0x80)
                d >>= 7
            deltas.append(d)
            acc |= (delta + 32) << nbits
            nbits += 6
            while nbits >= 8:
                codes.append(acc & 0xFF)
                acc >>= 8
                nbits -= 8
        if nbits:
            codes.append(acc & 0xFF)
        data_off = pos
        delta_len = len(deltas)
        block = bytes(deltas) + bytes(codes)
        if data_off + len(block) > ALIAS_SIZE:
            raise SystemExit(f"LBJA aliases do not fit {ALIAS_SIZE} B")
        out[data_off:data_off + len(block)] = block
        pos += len(block)
        entries.append((prefix.encode("ascii").ljust(2, b"\0"),
                        len(items), data_off, delta_len))
    if pos > ALIAS_SIZE:
        raise SystemExit(f"LBJA aliases do not fit {ALIAS_SIZE} B: {pos} B")
    struct.pack_into("<I", out, 16, pos)
    gpos = 32
    for pfx, count, data_off, delta_len in entries:
        struct.pack_into("<2sHIHH", out, gpos, pfx, count, data_off, delta_len, 0)
        gpos += 12
    return bytes(out), pos, alias_count, len(prefixes)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--routes", help="local routes.js (default: fetch)")
    parser.add_argument("--meta", help="local meta.js (default: fetch)")
    parser.add_argument("--out", default=str(OUT_FILE))
    args = parser.parse_args()

    routes = parse_js_object(read_source(args.routes, ROUTES_URL))
    meta = parse_js_object(read_source(args.meta, META_URL))
    (data, data_used, ext, ext_used, n_trains, n_groups,
     station_names, depot_list) = build_data(routes, meta)
    strings, str_used = build_strings(station_names, depot_list)
    aliases, alias_used, n_aliases, n_alias_groups = build_aliases(routes)
    image = strings + data + aliases + ext
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(image)
    print(f"wrote {out_path}: {len(image)} B "
          f"(LBJS {str_used}/{STR_SIZE} B at 0x{STR_BASE:06X}, "
          f"LBJR {data_used}/{DATA_SIZE} B at 0x{DATA_BASE:06X}, "
          f"LBJA {alias_used}/{ALIAS_SIZE} B at 0x{ALIAS_BASE:06X}, "
          f"LBJX {ext_used}/{EXT_SIZE} B at 0x{EXT_BASE:06X})")
    print(f"  {n_trains} trains, {n_groups} classes, "
          f"{len(station_names)} stations, {len(depot_list)} depots, "
          f"{n_aliases} aliases in {n_alias_groups} classes")


if __name__ == "__main__":
    main()
