#!/usr/bin/env python3
"""Build the online single-file RAIL TNC page at tnc/index.html.

_all_ CSS and JavaScript is inlined so the page works as one HTML file on
GitHub Pages.  The ~9.5 MB timetable tables are deliberately not inlined: the
page loads them from https://cr.xanyi.eu.org/ on first use (see
RAILTNC_DATA_BASE in js/app.js).

    python _offline/build_single.py
    python _offline/build_single.py --out C:\\tmp\\tnc.html
"""

import argparse
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SRC = ROOT / "railtnc"
DEFAULT_OUT = ROOT.parent / "tnc" / "index.html"
DATA_BASE = "https://cr.xanyi.eu.org/"

LINK_RE = re.compile(r'<link\s+rel="stylesheet"\s+href="([^"]+)"\s*/?>', re.I)
SCRIPT_RE = re.compile(r'<script\s+src="([^"]+)"\s*></script>', re.I)


def read_text(path):
    return path.read_text(encoding="utf-8")


def inline_css(match):
    rel = match.group(1).split("?")[0]
    path = SRC / rel
    if not path.is_file():
        raise SystemExit(f"missing stylesheet: {path}")
    css = read_text(path)
    css = re.sub(r"</style", r"<\\/style", css, flags=re.I)
    return "<style>\n" + css + "\n</style>"


def inline_js(match):
    rel = match.group(1).split("?")[0]
    path = SRC / rel
    if not path.is_file():
        raise SystemExit(f"missing script: {path}")
    js = read_text(path)
    js = re.sub(r"</script", r"<\\/script", js, flags=re.I)
    return "<script>\n" + js + "\n</script>"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", help=f"output file (default: {DEFAULT_OUT})")
    parser.add_argument(
        "--ble-profile",
        choices=["dx32"],
        help="inject window.RAILTNC_BLE_PROFILE (dx32 = DX32-PS1AT FF00/FF02/FF01, "
             "no 0xAE10, 20-byte chunked writes); use --out tnc/indextest.html "
             "to keep the live page untouched",
    )
    args = parser.parse_args()

    html = read_text(SRC / "index.html")
    html, css_count = LINK_RE.subn(inline_css, html)
    html, js_count = SCRIPT_RE.subn(inline_js, html)
    if not css_count or not js_count:
        raise SystemExit("index.html did not contain the expected CSS/JS tags")

    marker = "<script>\nwindow.RAILTNC_DATA_BASE = %r;\n</script>\n" % DATA_BASE
    if args.ble_profile:
        marker += ("<script>\nwindow.RAILTNC_BLE_PROFILE = %r;\n</script>\n"
                   % args.ble_profile)
    if "<head>" not in html:
        raise SystemExit("index.html has no <head>")
    html = html.replace("<head>", "<head>\n" + marker, 1)

    out = Path(args.out) if args.out else DEFAULT_OUT
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8", newline="\n")
    print(f"wrote {out} ({out.stat().st_size} B), {css_count} stylesheet(s), "
          f"{js_count} script(s), data base {DATA_BASE}")


if __name__ == "__main__":
    main()
