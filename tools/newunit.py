#!/usr/bin/env python3
"""A new unit from the SDK's template (template/: a small polyphonic synth with a faceplate):
copies it to <directory>, names the plugin <Name>, the unit file <name> and the entry function
<name>_plugin, and points the Makefile's SDK= at this SDK. Builds and runs nothing.

    newunit.py <directory> <Name> [--description "Fuzz with a tone stack"] [--vendor "Your name"]

The vendor (shown with the plugin in configui and the store) is --vendor, else git's user.name,
else "independent": never "metalhead", which reads as an official unit.

<Name> is the plugin's name in [units] lines: letters, digits and _, starting with a letter,
at most 31 characters, and unused by the other unit files on the device.
"""
import argparse
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

SDK = Path(__file__).resolve().parent.parent


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('directory')
    ap.add_argument('name')
    ap.add_argument('--description')
    ap.add_argument('--vendor')
    ap.add_argument('--id', help='its plugin id, a reverse domain name of yours (default com.example.<name>)')
    args = ap.parse_args()
    name = args.name
    if not re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,30}', name):
        sys.exit('newunit: the name is letters, digits and _, starting with a letter, at most 31 characters')
    lower = name.lower()
    target = Path(args.directory).resolve()
    if target.exists() and any(target.iterdir()):
        sys.exit(f'newunit: {target} already exists and isn\'t empty')
    shutil.copytree(SDK / 'template', target, dirs_exist_ok=True, ignore=shutil.ignore_patterns('build', 'README.md'))

    source = target / f'{lower}.c'
    (target / 'synth.c').rename(source)
    text = source.read_text()
    text = text.replace('.name = "Synth"', f'.name = "{name}"')
    text = text.replace('synth_plugin', f'{lower}_plugin')
    text = text.replace('api->log("Synth:', f'api->log("{name}:')
    text = text.replace(' * Synth: the starting point for a new unit (tools/newunit.py copies this directory).',
                        f' * {name}: made from the SDK\'s template (tools/newunit.py).')
    text = text.replace('synth Synth', f'{lower} {name}').replace('synth:1', f'{lower}:1').replace('synth:2', f'{lower}:2').replace('.Launchkey_Mini synth', f'.Launchkey_Mini {lower}')
    vendor = args.vendor
    if not vendor:
        try:
            vendor = subprocess.run(['git', 'config', 'user.name'], capture_output=True, text=True).stdout.strip()
        except OSError:
            vendor = ''
    vendor = (vendor or 'independent').replace('"', "'")
    text = text.replace('.vendor = "metalhead"', f'.vendor = "{vendor}"')
    plugin_id = args.id or f'com.example.{lower}'
    if not re.fullmatch(r'[a-z0-9][a-z0-9._-]*\.[a-z0-9._-]*[a-z0-9_-]', plugin_id) or len(plugin_id) > 63:
        sys.exit('newunit: --id is a reverse domain name, lower case: com.example.' + lower)
    text = text.replace('.id = "com.example.synth"', f'.id = "{plugin_id}"')
    if args.description:
        text = re.sub(r'\.description = "[^"]*"', f'.description = "{args.description}"', text)
    source.write_text(text)

    page = target / 'faceplates' / f'{name}.html'
    (target / 'faceplates' / 'Synth.html').rename(page)
    page.write_text(page.read_text().replace('<title>Synth</title>', f'<title>{name}</title>'))

    sdk = os.path.relpath(SDK, target)
    make = (target / 'Makefile').read_text()
    make = make.replace('SDK ?= ..', f'SDK ?= {sdk}').replace('NAME := synth', f'NAME := {lower}')
    make = make.replace('BUNDLE := Synth', f'BUNDLE := {name}').replace('PLUGINS := synth_plugin', f'PLUGINS := {lower}_plugin')
    make = make.replace('SRCS := synth.c', f'SRCS := {lower}.c').replace('FACEPLATE_SOURCES := Synth', f'FACEPLATE_SOURCES := {name}')
    make = make.replace('build/aarch64/synth.unt', f'build/aarch64/{lower}.unt').replace('build/arm32/synth.unt', f'build/arm32/{lower}.unt').replace('build/wasm/synth.wasm', f'build/wasm/{lower}.wasm')
    make = make.replace('`make dev` as for every unit (../README.md, ../wasm/README.md). SDK= points at the SDK when\n# this directory has moved out of it (tools/newunit.py writes that for you).',
                        '`make dev` as for every unit (the SDK\'s README.md and wasm/README.md).')
    (target / 'Makefile').write_text(make)
    (target / 'README.md').write_text(f'# {name}\n\n{args.description or "A unit for metalhead."}\n\n'
                                      f'Made from the metalhead unit SDK\'s template (`{sdk}`).\n\n'
                                      '```sh\nmake dev           # play it in the browser, rebuilt on every save\n'
                                      'make test          # through the ABI, with sanitizers\nmake wasm-test     # same sound natively and in WebAssembly\n'
                                      f'make               # build/aarch64/{lower}.unt, build/arm32/{lower}.unt\n```\n')
    (target / '.gitignore').write_text('build/\n')
    print(f'{target}: unit {name} (/units/{name}.unt), plugin {name} by {vendor}, source {source.name}, faceplate faceplates/{page.name}')
    print(f'next: cd {args.directory} && make dev')


main()
