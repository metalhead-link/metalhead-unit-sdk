#!/usr/bin/env python3
"""Puts plugins' faceplates into a unit's .wasm (`make wasm`), as custom sections named
metalhead.faceplate.<Plugin> holding the page gzip compressed: the .wasm's counterpart of a
.unt's faceplate resources (doc/faceplates.md). wasm/unit-host.js reads them back
(UnitModule.faceplate). A custom section may come anywhere, so they go at the end.

    wasmfaceplates.py [--faceplate Plugin=page.html ...] in.wasm out.wasm
"""
import argparse
import gzip
import sys
from pathlib import Path

MAX_FACEPLATE = 256 * 1024   # as in a .unt (UNIT_RESOURCE_MAX_SIZE)


def leb128(n):
    out = bytearray()
    while True:
        byte = n & 0x7F
        n >>= 7
        out.append(byte | (0x80 if n else 0))
        if not n:
            return bytes(out)


def custom_section(name, payload):
    body = leb128(len(name.encode())) + name.encode() + payload
    return b'\x00' + leb128(len(body)) + body


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--faceplate', action='append', default=[], metavar='Plugin=page.html')
    ap.add_argument('input')
    ap.add_argument('output')
    args = ap.parse_args()
    data = Path(args.input).read_bytes()
    if data[:4] != b'\x00asm':
        sys.exit(f'wasmfaceplates: {args.input} is not a WebAssembly module')
    added = []
    for spec in args.faceplate:
        plugin, _, page = spec.partition('=')
        html = Path(page).read_bytes()
        if len(html) > MAX_FACEPLATE:
            sys.exit(f'wasmfaceplates: {page} is {len(html)} bytes; the limit is {MAX_FACEPLATE}')
        data += custom_section(f'metalhead.faceplate.{plugin}', gzip.compress(html, mtime=0))
        added.append(plugin)
    Path(args.output).write_bytes(data)
    print(f"{args.output}: {len(data)} bytes{', faceplates for ' + ', '.join(added) if added else ''}")


main()
