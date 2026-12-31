#!/usr/bin/env python3
"""Build the external-flash locomotive allocation table (magic "LBJL").

Source data: https://github.com/leaf2006/CR-Locomotive-Allocation
    data/raw_result.json   model -> [{id: "MODEL-NUMBER", allocation: "..."}]

Only models present in the radio's locomotive-model table
(archive/tables/loco-models.bin, built by build_tables.py) are included; the
model name is mapped to its LBJM 16-bit code so the firmware can look it up
from the TDCS loco_type byte or the LBJ model code.

Output: archive/tables/loco-alloc.bin, 80 KiB (0x14000), written at 0x164000.

Binary layout (little endian, 32-byte header):
  0  magic[4] "LBJL"
  4  version u8 = 1
  5  group_count u8
  6  reserved u16
  8  entry_count u16
  10 alloc_count u16
  12 group_off u32 = 32
  16 offsets_off u32 (allocation string offsets, alloc_count+1 u16)
  20 strings_off u32 (allocation string pool, GB2312, no NUL)
  24 total_len u32 (used bytes)
  28 data_version u32 (source data/version.txt or build date YYYYMMDD)

  group entry 12 B (sorted by model_code):
    model_code u16, count u16, data_off u32, delta_len u16, reserved u16
  group data block:
    delta_len bytes of LEB128 number deltas (sorted numbers, previous 0)
    ceil(count * 10 / 8) bytes of 10-bit allocation ids (little-endian bits)

Usage:
    git clone https://github.com/leaf2006/CR-Locomotive-Allocation /tmp/CR-Locomotive-Allocation
    python _offline/build_loco_alloc.py --raw /tmp/CR-Locomotive-Allocation/data/raw_result.json
"""

import argparse
import datetime
import json
import re
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
OUT_DIR = REPO / "archive" / "tables"
OUT_FILE = OUT_DIR / "loco-alloc.bin"
MODELS_FILE = OUT_DIR / "loco-models.bin"
RAW_DEFAULT = ROOT / "CR-Locomotive-Allocation" / "data" / "raw_result.json"

SIZE = 0x14000
BASE = 0x164000


def load_model_names(path):
    b = Path(path).read_bytes()
    if len(b) < 16 or b[0:4] != b"LBJM" or b[4] != 1:
        raise SystemExit(f"invalid LBJM model table: {path}")
    count = struct.unpack_from("<H", b, 6)[0]
    names = {}
    for i in range(count):
        code, nlen, _, off = struct.unpack_from("<HBBI", b, 16 + i * 8)
        names[b[off:off + nlen].decode("ascii", "replace")] = code
    return names


def gb2312(text):
    try:
        return text.encode("gb2312")
    except UnicodeEncodeError:
        return text.encode("gb2312", "replace")


def resolve_version(raw_path, version_arg):
    text = version_arg
    if not text:
        vf = Path(raw_path).with_name("version.txt")
        if vf.exists():
            text = vf.read_text(encoding="utf-8", errors="ignore").strip()
        else:
            text = datetime.date.today().strftime("%Y%m%d")
    digits = re.sub(r"\D", "", str(text))
    if not digits:
        raise SystemExit(f"invalid data version: {text!r}")
    value = int(digits[:8])
    if value > 0xFFFFFFFF:
        raise SystemExit(f"data version too large: {value}")
    return value


def build(raw, model_names, data_version=0):
    if not isinstance(raw, dict):
        raise SystemExit("raw_result.json is not an object")
    items = []
    skipped = 0
    allocs = set()
    for model, arr in raw.items():
        if model not in model_names:
            continue
        code = model_names[model]
        for it in arr:
            ident = str(it.get("id") or "")
            num_s = ident.rsplit("-", 1)[-1]
            name = str(it.get("allocation") or "").strip()
            if not name or not num_s.isdigit():
                skipped += 1
                continue
            number = int(num_s, 10)
            if number > 0xFFFF:
                skipped += 1
                continue
            name = gb2312(name).decode("gb2312")
            allocs.add(name)
            items.append((code, number, name))
    if not items:
        raise SystemExit("no allocation entries matched the model table")
    alloc_list = sorted(allocs)
    if len(alloc_list) > 1024:
        raise SystemExit(f"allocation count does not fit 10 bits: {len(alloc_list)}")
    alloc_id = {name: i for i, name in enumerate(alloc_list)}

    groups = {}
    for code, number, name in items:
        groups.setdefault(code, []).append((number, alloc_id[name]))
    if len(groups) > 255:
        raise SystemExit(f"group count too large: {len(groups)}")
    entry_count = len(items)
    if entry_count > 0xFFFF:
        raise SystemExit(f"entry count too large: {entry_count}")

    # Allocation string pool + offsets.
    pool = bytearray()
    offsets = []
    for name in alloc_list:
        offsets.append(len(pool))
        pool.extend(name.encode("gb2312"))
    offsets.append(len(pool))
    if pool and len(pool) > 0xFFFF:
        raise SystemExit("allocation string pool exceeds 16-bit offsets")

    prefixes = sorted(groups)
    header_size = 32
    group_size = len(prefixes) * 12
    pos = header_size + group_size
    entries = []
    for code in prefixes:
        vals = sorted(groups[code], key=lambda x: x[0])
        deltas = bytearray()
        ids = bytearray()
        prev = 0
        acc = 0
        nbits = 0
        for number, aid in vals:
            d = number - prev
            prev = number
            while d >= 0x80:
                deltas.append((d & 0x7F) | 0x80)
                d >>= 7
            deltas.append(d)
            acc |= aid << nbits
            nbits += 10
            while nbits >= 8:
                ids.append(acc & 0xFF)
                acc >>= 8
                nbits -= 8
        if nbits:
            ids.append(acc & 0xFF)
        data_off = pos
        delta_len = len(deltas)
        block = bytes(deltas) + bytes(ids)
        if pos + len(block) > SIZE:
            raise SystemExit(f"LBJL groups do not fit {SIZE} B")
        entries.append((code, len(vals), data_off, delta_len, block))
        pos += len(block)

    offsets_off = pos
    pos += len(offsets) * 2
    strings_off = pos
    pos += len(pool)
    total = pos
    if total > SIZE:
        raise SystemExit(f"LBJL table does not fit {SIZE} B: {total} B")

    out = bytearray(b"\xff" * SIZE)
    out[0:4] = b"LBJL"
    out[4] = 1
    out[5] = len(prefixes)
    struct.pack_into("<HH", out, 8, entry_count, len(alloc_list))
    struct.pack_into("<IIII", out, 12, header_size, offsets_off, strings_off, total)
    struct.pack_into("<I", out, 28, data_version)
    gpos = header_size
    for code, count, data_off, delta_len, block in entries:
        struct.pack_into("<HHIHH", out, gpos, code, count, data_off, delta_len, 0)
        out[data_off:data_off + len(block)] = block
        gpos += 12
    opos = offsets_off
    for off in offsets:
        struct.pack_into("<H", out, opos, off)
        opos += 2
    out[strings_off:strings_off + len(pool)] = pool
    return bytes(out), total, entry_count, len(prefixes), len(alloc_list), len(pool), skipped


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw", default=str(RAW_DEFAULT),
                        help="path to CR-Locomotive-Allocation/data/raw_result.json")
    parser.add_argument("--models", default=str(MODELS_FILE),
                        help="path to archive/tables/loco-models.bin")
    parser.add_argument("--out", default=str(OUT_FILE))
    parser.add_argument("--version", default="",
                        help="data version YYYYMMDD (default: raw sibling version.txt or today)")
    args = parser.parse_args()

    model_names = load_model_names(args.models)
    raw = json.loads(Path(args.raw).read_text(encoding="utf-8"))
    version = resolve_version(args.raw, args.version)
    image, total, entries, groups, allocs, pool, skipped = build(raw, model_names, version)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(image)
    print(f"wrote {out_path}: {len(image)} B "
          f"(used {total}/{SIZE} B at 0x{BASE:06X})")
    print(f"  {entries} locomotives, {groups} models, {allocs} allocations "
          f"({pool} B strings), skipped {skipped}, version {version}")


if __name__ == "__main__":
    main()
