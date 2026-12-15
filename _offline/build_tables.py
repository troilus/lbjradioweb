#!/usr/bin/env python3
"""Build the external-flash train-type and locomotive-model tables.

The source of truth is the web TNC data:
  _offline/railtnc/js/train_type.js  (RULES, ordered first match wins)
  _offline/railtnc/js/lbj_models.js  (code -> ASCII model name)

Binary layout (little endian, padded to one 4 KiB sector with 0xFF):
  header 16 B:
    0  magic[4]      "LBJT" (train types) / "LBJM" (models)
    4  version       u8 = 1
    5  reserved      u8 = 0
    6  count         u16
    8  total_len     u32 (used bytes, including header)
    12 reserved      u32 = 0
  train rule record 16 B:
    prefix[2] (ASCII, 0 = any; one letter = that class; two = exact)
    name_len u8, reserved u8
    lo u32, hi u32
    name_off u32 (offset from file start; name is GB2312, no NUL)
  model record 8 B (sorted by code):
    code u16, name_len u8, reserved u8
    name_off u32 (offset from file start; name is ASCII, no NUL)

    python _offline/build_tables.py
"""

import json
import struct
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
OUT_DIR = REPO / "archive" / "tables"
SECTOR = 4096

NODE_DUMP = r"""
const path = require('path');
const root = process.argv[1];
const tt = require(path.join(root, '_offline/railtnc/js/train_type.js'));
const models = require(path.join(root, '_offline/railtnc/js/lbj_models.js'));
process.stdout.write(JSON.stringify({ rules: tt.RULES, models }));
"""


def load_data():
    out = subprocess.check_output(
        ["node", "-e", NODE_DUMP, str(REPO)], text=True, encoding="utf-8")
    return json.loads(out)


def pad_sector(data):
    if len(data) > SECTOR:
        raise SystemExit(f"table does not fit one 4 KiB sector: {len(data)} B")
    return data + b"\xff" * (SECTOR - len(data))


def build_train(rules):
    strings = bytearray()
    offsets = {}

    def intern(name):
        if not name:
            return 0, 0
        if name not in offsets:
            raw = name.encode("gb2312")
            if len(raw) > 255:
                raise SystemExit(f"train type name too long: {name}")
            offsets[name] = (len(strings), raw)
            strings.extend(raw)
        off, raw = offsets[name]
        return off, len(raw)

    records = bytearray()
    base = 16
    # First pass: build the pool and remember (prefix, lo, hi, off, len).
    entries = []
    for rule in rules:
        prefix = rule["prefix"].encode("ascii")
        if len(prefix) > 2:
            raise SystemExit(f"prefix too long: {rule['prefix']}")
        name = rule.get("name", "")
        off, nlen = intern(name)
        entries.append((prefix, rule["lo"], rule["hi"], off, nlen))
    # String offsets are relative to the file start, not the pool start.
    pool_base = base + len(entries) * 16
    for prefix, lo, hi, off, nlen in entries:
        if nlen:
            off += pool_base
        records += struct.pack("<2sBBIII", prefix.ljust(2, b"\0"), nlen, 0,
                               int(lo), int(hi), off)
    total_len = base + len(records) + len(strings)
    header = struct.pack("<4sBBHII", b"LBJT", 1, 0, len(entries), total_len, 0)
    return pad_sector(header + bytes(records) + bytes(strings)), len(entries), len(strings)


def build_models(models):
    items = sorted((int(k), str(v)) for k, v in models.items())
    strings = bytearray()
    offsets = {}
    entries = []
    for code, name in items:
        raw = name.encode("ascii")
        if len(raw) > 255:
            raise SystemExit(f"model name too long: {name}")
        if name not in offsets:
            offsets[name] = (len(strings), len(raw))
            strings.extend(raw)
        off, nlen = offsets[name]
        entries.append((code, off, nlen))
    pool_base = 16 + len(entries) * 8
    records = bytearray()
    for code, off, nlen in entries:
        records += struct.pack("<HBB I", code, nlen, 0, pool_base + off)
    total_len = 16 + len(records) + len(strings)
    header = struct.pack("<4sBBHII", b"LBJM", 1, 0, len(entries), total_len, 0)
    return pad_sector(header + bytes(records) + bytes(strings)), len(entries), len(strings)


def main():
    data = load_data()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    train, n_rules, train_str = build_train(data["rules"])
    models, n_models, model_str = build_models(data["models"])
    (OUT_DIR / "train-types.bin").write_bytes(train)
    (OUT_DIR / "loco-models.bin").write_bytes(models)
    print(f"wrote {OUT_DIR / 'train-types.bin'}: {n_rules} rules, "
          f"{len(train)} B (used {16 + n_rules * 16 + train_str} B)")
    print(f"wrote {OUT_DIR / 'loco-models.bin'}: {n_models} models, "
          f"{len(models)} B (used {16 + n_models * 8 + model_str} B)")


if __name__ == "__main__":
    main()
