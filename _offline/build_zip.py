#!/usr/bin/env python3
"""Build archive/RAILTNC-offline-v<ver>.zip from _offline/railtnc/.

The page under _offline/ is never served by GitHub Pages (Jekyll skips
underscore directories); the ZIP in archive/ is the only distribution.

    python _offline/build_zip.py                 # version from version.txt
    python _offline/build_zip.py --version 1.1.0
    python _offline/build_zip.py --data-dir C:\\tmp\\railtnc-data

The timetable tables (routes.js / meta.js, ~9.5 MB raw) are NOT kept in the
repo: they change upstream every few weeks.  They are downloaded at build time
and packed into the ZIP as data/, so the page needs no network at all.
"""

import argparse
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "railtnc"
OUT_DIR = ROOT.parent / "archive"

DATA_FILES = {
    # local name -> url
    "routes.js": "https://cr.xanyi.eu.org/routes.js",
    "meta.js": "https://cr.xanyi.eu.org/meta.js",
    # achievements catalog + OpenRailwayMap line table: plain JSON upstream,
    # wrapped as `window.RAIL_* = ...` scripts so file:// can load them.
    "achievements.js": "https://lbj.xanyi.eu.org/archive/achievements.json",
    "rail_lines.js": "https://lbj.xanyi.eu.org/archive/rail_lines.json",
}
MARKERS = {
    "routes.js": "window.ROUTE_DATA",
    "meta.js": "window.ROUTE_META",
    "achievements.js": "window.RAIL_ACHIEVEMENTS",
    "rail_lines.js": "window.RAIL_LINES",
}
WRAPPED = {
    "achievements.js": "window.RAIL_ACHIEVEMENTS",
    "rail_lines.js": "window.RAIL_LINES",
}

# Every <script src> / <link href> the page needs; tests are excluded.
TOPDIR = ["index.html"]
COPY_DIRS = {"css": r".*\.css$", "js": r".*\.js$"}
# Files that must never ship (node:test suites, the build helper).
SKIP = re.compile(r"(\.test\.js|\.pyc)$")

FIXED_TIME = (2026, 1, 1, 0, 0, 0)
DEFAULT_PROXY = "socks5h://127.0.0.1:10810"


def read_version(explicit):
    if explicit:
        return explicit
    text = (ROOT / "version.txt").read_text(encoding="utf-8").strip()
    if not text:
        sys.exit("_offline/version.txt is empty")
    return text


def fetch(url, dest, proxy):
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["curl.exe", "-fsSL", "--max-time", "180", "-o", str(dest)]
    if proxy:
        cmd += ["--proxy", proxy]
    cmd.append(url)
    try:
        subprocess.run(cmd, check=True)
        return
    except (subprocess.CalledProcessError, FileNotFoundError) as error:
        # A dead local proxy must not hide the fact that the direct route works.
        if proxy:
            print(f"  {url}: proxy failed ({error}); retrying direct", file=sys.stderr)
            cmd = [c for c in cmd if c != "--proxy" and c != proxy]
            subprocess.run(cmd, check=True)
        else:
            raise


def load_data(data_dir, proxy):
    out = {}
    for name, url in DATA_FILES.items():
        if data_dir:
            path = Path(data_dir) / name
            if not path.is_file():
                sys.exit(f"missing {path}")
        else:
            path = Path(tempfile.mkdtemp(prefix="railtnc-data-")) / name
            print(f"  fetching {url}")
            fetch(url, path, proxy)
        text = path.read_text(encoding="utf-8", errors="replace")
        if name in WRAPPED:
            import json
            try:
                json.loads(text)
            except ValueError as error:
                sys.exit(f"{path} is not valid JSON: {error}")
            text = f"{WRAPPED[name]} = {text.strip()};\n"
        if MARKERS[name] not in text:
            sys.exit(f"{path} does not define {MARKERS[name]}")
        out[name] = text
    return out


def data_version(routes_js):
    match = re.search(r'"ver"\s*:\s*"(\d{8})"', routes_js)
    return match.group(1) if match else "unknown"


def build_tree(data, version, dataversion, stage):
    for name in TOPDIR:
        shutil.copy2(SRC / name, stage / name)
    for folder, pattern in COPY_DIRS.items():
        target = stage / folder
        target.mkdir(parents=True, exist_ok=True)
        for path in sorted((SRC / folder).iterdir()):
            if path.is_file() and re.fullmatch(pattern, path.name) and not SKIP.search(path.name):
                shutil.copy2(path, target / path.name)
    data_dir = stage / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    for name, text in data.items():
        (data_dir / name).write_text(text, encoding="utf-8", newline="\n")

    readme = (SRC / "使用说明.txt").read_text(encoding="utf-8")
    pretty = f"{dataversion[:4]}-{dataversion[4:6]}-{dataversion[6:]}" if dataversion.isdigit() else dataversion
    readme = readme.replace("{{VERSION}}", version).replace("{{DATAVER}}", pretty)
    (stage / "使用说明.txt").write_text(readme, encoding="utf-8", newline="\r\n")


def write_zip(stage, out_path):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_suffix(".zip.tmp")
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in sorted(p for p in stage.rglob("*") if p.is_file()):
            info = zipfile.ZipInfo(path.relative_to(stage).as_posix(), FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            info.create_system = 0
            zf.writestr(info, path.read_bytes(), compresslevel=9)
    tmp.replace(out_path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", help="ZIP version (default: _offline/version.txt)")
    parser.add_argument("--data-dir", help="reuse already downloaded routes.js/meta.js")
    parser.add_argument("--proxy", default=None,
                        help=f"curl proxy for the download (try {DEFAULT_PROXY} if needed)")
    parser.add_argument("--out", help="output zip (default: archive/RAILTNC-offline-v<ver>.zip)")
    args = parser.parse_args()

    version = read_version(args.version)
    data = load_data(args.data_dir, args.proxy)
    dataversion = data_version(data["routes.js"])
    out_path = Path(args.out) if args.out else OUT_DIR / f"RAILTNC-offline-v{version}.zip"

    stage = Path(tempfile.mkdtemp(prefix="railtnc-zip-"))
    try:
        build_tree(data, version, dataversion, stage)
        write_zip(stage, out_path)
        included = sorted(p.relative_to(stage).as_posix()
                          for p in stage.rglob("*") if p.is_file())
    finally:
        shutil.rmtree(stage, ignore_errors=True)

    print(f"wrote {out_path} ({out_path.stat().st_size} B), "
          f"version {version}, data {dataversion}, {len(included)} files")
    for name in included:
        print("  " + name)


if __name__ == "__main__":
    main()
