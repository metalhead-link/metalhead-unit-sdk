#!/usr/bin/env python3
"""A faceplate as it goes into the unit file: faceplates/<Plugin>.html with the stylesheets and
scripts it links (<link rel="stylesheet" href="kit.css">, <script src="kit.js"></script>)
inlined, at most 256 KB (doc/faceplates.md). Linked files are looked for next to the page
first, then in each --kit folder: the SDK's faceplates/ has the faceplate kit (kit.css,
kit.js: knobs, switches, selectors, meters, displays). unit.mk's FACEPLATE_SOURCES runs it.

    faceplate.py [--kit <folder>] faceplates/Synth.html build/faceplates/Synth.html
"""
import argparse
import re
import sys
from pathlib import Path

MAX_FACEPLATE = 256 * 1024


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--kit', action='append', default=[])
    ap.add_argument('source')
    ap.add_argument('out')
    args = ap.parse_args()
    source = Path(args.source)
    folders = [source.parent] + [Path(k) for k in args.kit]

    def find(name):
        for folder in folders:
            if (folder / name).is_file():
                return (folder / name).read_text()
        sys.exit(f'faceplate: {source.name} links {name}, which is in none of {", ".join(map(str, folders))}')

    html = source.read_text()
    html = re.sub(r'<link rel="stylesheet" href="([\w.-]+\.css)">', lambda m: '<style>\n' + find(m.group(1)) + '</style>', html)
    html = re.sub(r'<script src="([\w.-]+\.js)"></script>', lambda m: '<script>\n' + find(m.group(1)) + '</script>', html)
    data = html.encode()
    if len(data) > MAX_FACEPLATE:
        sys.exit(f'faceplate: {source.name} is {len(data)} bytes inlined; the limit is {MAX_FACEPLATE}')
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_bytes(data)


main()
