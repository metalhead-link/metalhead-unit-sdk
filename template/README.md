# Synth: the template for a new unit

A small polyphonic synthesizer, and the starting point for your own unit. Copy it with

```sh
python3 tools/newunit.py ../my-units/fuzz Fuzz      # a directory of its own, plugin Fuzz
```

which renames the unit file, the plugin and its entry function, and points `SDK=` back here.
Then:

```sh
make dev           # play it in the browser, rebuilt on every save (wasm/README.md)
make test          # its plugin through the ABI, with sanitizers
make wasm-test     # the same sound natively and in WebAssembly
make               # build/aarch64/<name>.unt (Pi 4 and 5), build/arm32/<name>.unt (BeagleBone Black)
```

| file | |
|---|---|
| `synth.c` | the plugin: parameters (stable ids, their own text), an instance pool, MIDI notes in, 8 voices, `process()` |
| `faceplates/Synth.html` | its faceplate, written against the kit in `../faceplates/` (`doc/faceplates.md`) |
| `Makefile` | `NAME` (the file), `BUNDLE` (its name on the card: `/units/Synth.unt`), `PLUGINS`, `SRCS`, `FACEPLATE_SOURCES` |

On a metalhead, after the file is in `/units` (configui's Units panel, or the API: see
metalhead.link/developers):

```
[units]
synth Synth
[midiroutes]
.Launchkey_Mini synth
[audioroutes]
synth:1 .Scarlett_2i2_USB:1 1.0
synth:2 .Scarlett_2i2_USB:2 1.0
```

A plugin's name is global on a device: give yours a name no other unit file uses (not one of
Essentials' or the Mutable Instruments units').
