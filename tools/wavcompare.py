#!/usr/bin/env python3
"""Compares the WAV files of two folders (16-bit, from tools/unittest.c -w and tools/render.mjs)
sample by sample, for `make wasm-test`: every file in the first must be in the second, the same
length, and within --tolerance steps of 16 bits everywhere (rounding in the math libraries).

    wavcompare.py [--tolerance 2] native/ wasm/
"""
import argparse
import struct
import sys
import wave
from pathlib import Path


def samples(path):
    with wave.open(str(path)) as w:
        frames = w.readframes(w.getnframes())
    return struct.unpack(f'<{len(frames) // 2}h', frames)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--tolerance', type=int, default=2)
    ap.add_argument('a')
    ap.add_argument('b')
    args = ap.parse_args()
    failed = 0
    files = sorted(Path(args.a).glob('*.wav'))
    if not files:
        sys.exit(f'wavcompare: no WAV files in {args.a}')
    for f in files:
        other = Path(args.b) / f.name
        if not other.exists():
            print(f'  FAIL {f.stem}: not in {args.b}')
            failed += 1
            continue
        x, y = samples(f), samples(other)
        if len(x) != len(y):
            print(f'  FAIL {f.stem}: {len(x)} samples against {len(y)}')
            failed += 1
            continue
        diffs = [abs(i - j) for i, j in zip(x, y)]
        worst = max(diffs)
        same = sum(1 for d in diffs if d == 0) / len(diffs) * 100
        ok = worst <= args.tolerance
        failed += not ok
        print(f"  {'ok  ' if ok else 'FAIL'} {f.stem}: {same:.2f}% identical, at most {worst} apart")
    print(f"{'FAILED' if failed else 'ok'}: {len(files)} plugins, {failed} differ")
    sys.exit(1 if failed else 0)


main()
