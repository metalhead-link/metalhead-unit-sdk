# Units in WebAssembly

The plugins of a unit file, built for **WebAssembly**, so the code that runs on the device runs
in Node, in a page and in a Web Audio AudioWorklet: for evaluation (a unit to try in the
browser, its faceplate on the real thing) and for development (hear a change without a board,
test on any machine). Nothing in the units changes. It is the fourth platform next to the
BeagleBone Black (`arm32`), the Raspberry Pi 4 and 5 (`aarch64`) and the DAW plugins
([`daw/`](../daw/README.md)).

```sh
make wasm          # → build/wasm/<name>.wasm, every plugin, the faceplates inside
make wasm-test     # every plugin rendered natively and in WebAssembly, compared sample by sample
make dev           # a page that plays the unit, rebuilt and reloaded on every save (below)
node ../tools/render.mjs build/wasm/stock.wasm -w renders -l 4 -s YAFR.roomsize=0.9
```

| file | |
|---|---|
| `unitwasm.c` | the host side of the unit ABI inside the module, and the `mh_*` functions JavaScript calls |
| `unit-host.js` | loads a `.wasm` and runs its plugins: Node, pages and AudioWorklets alike (no Node APIs) |
| `worklet.js` | an AudioWorkletProcessor (`metalhead-unit`) that runs one plugin |
| `dev/` | the dev page `make dev` serves |
| `../tools/devserver.mjs` | its server: the page, the unit, configui's faceplate host, the SD card folder; rebuilds on save |
| `../tools/render.mjs` | renders every plugin to WAV, exactly as `unittest -w` does |
| `../tools/wasmfaceplates.py` | puts faceplates into the `.wasm` as custom sections |
| `../tools/wavcompare.py` | compares two folders of renders (`make wasm-test`) |

## Toolchain

clang with the `wasm32` target, `wasm-ld`, wasi-libc (the C library: `memcpy`, `vsnprintf`,
`sinf`...) and, for C++ units, its libc++. On Debian (the claude-dev container):

```sh
apt-get install clang-14 lld-14 wasi-libc libc++-14-dev-wasm32 libc++abi-14-dev-wasm32
```

Elsewhere, [wasi-sdk](https://github.com/WebAssembly/wasi-sdk) has all of it:
`make wasm WASM_CC=<wasi-sdk>/bin/clang WASM_CXX=<wasi-sdk>/bin/clang++ WASM_SYSROOT=<wasi-sdk>/share/wasi-sysroot`.
`unit.mk` uses `clang-14` when there is one, else `clang`. A unit's `EXTRA_CFLAGS` and
`EXTRA_CXXFLAGS` apply as for the device; C++ is built without exceptions, RTTI or thread-safe
statics, as on the device.

## How it works

In WebAssembly a function pointer is an index into the module's own function table, so the
`UnitHostApi` and `UnitProcessHost` a unit calls have to be functions in the module. That is
`unitwasm.c`, compiled together with the unit like `daw/unitclap.c` is for CLAP. It exports a
flat interface for JavaScript (`mh_init`, `mh_param_info`, `mh_create`, `mh_param`, `mh_midi`,
`mh_process`, the audio buffers...) and imports what only the outside can do from `host`:

| import | the unit's call | `unit-host.js` |
|---|---|---|
| `log` | `api->log` (formatted in the module with vsnprintf) | `options.log`, default `console.log` |
| `file_size`, `read_file`, `read_directory` | the SD card | `options.files`: synchronous; `MemoryFiles` keeps them in memory |
| `midi_out` | `sendMIDIEvent` | `options.midiOut([header, midi0, midi1, midi2])` |
| `transport` | `play`, `stop`, `requestTempo` | `options.transport('play' \| 'stop' \| 'tempo', bpm)` |

The module is a WASI "reactor": no `main`, and `_initialize` (which `unit-host.js` calls) runs
C++ static constructors. It needs no WASI system calls; the three stdio ones that come along
with `vsnprintf` are stubbed and never called.

```js
import { UnitModule, MemoryFiles } from './unit-host.js';
const unit = await UnitModule.load(await fetch('essentials.wasm'));
const eq = unit.create('EQ');
eq.set('lowgain', 9);                  // plain values, as on the device
eq.input(0).set(samples);              // up to unit.maxFrames (128) per block
eq.process(32);
eq.output(0);
unit.text('EQ', 'midfreq', 2500);      // "2.50 kHz", the unit's own text
await unit.faceplate('EQ');            // its faceplate page
```

In a page, `worklet.js` runs a plugin in the audio thread; its header shows the messages it
takes (`set`, `trigger`, `midi`, `values`) and sends (`ready`, `log`, `midi`, `error`). It
processes Web Audio's 128-frame quantum in blocks of 32 frames, small as on the device.

## The dev page

`make dev` builds the unit, then serves **http://127.0.0.1:8090/**:

- the plugins of the unit, one at a time, playing in an AudioWorklet at 48 kHz;
- its **faceplate**, run by configui's own `unit-ui.js` in its sandboxed `unit-frame.html`, exactly
  as on the device, with levels and read-only values (a compressor's gain reduction) from the
  audio thread; or **plain controls**, the unit's own value text next to each;
- an **input**: a pattern like the renders (C3 E3 G3 C4 plucked, the notes into MIDI too), a
  sawtooth drone, the microphone (needs localhost or https) or nothing; **Feed** says how many
  of the unit's inputs get it (the Mutable units' CV inputs usually shouldn't);
- **keys**: two octaves on screen and on the computer keyboard (Z to M, Q to U), and every Web
  MIDI input (Chrome, Edge, Firefox);
- the **log**: the unit's `log()`, its MIDI out, and the compiler's errors when a build fails.

Save a source, a header or a faceplate and the server runs `make wasm` (only what changed
compiles: an Essentials plugin in half a second, a Mutable module in about a second and a half);
the page then reloads the unit in place, on the same plugin, with the values that were set.

The faceplate host is configui's own `unit-ui.js` and `unit-frame.html`: from a
metalhead-firmware checkout next to the unit's repository or the SDK's when there is one
(`DEV_ARGS="--configui <dir>"` for another), else the copy in `wasm/dev/configui/`. **Tempo** and
**Playing** set the transport the unit sees (`timeInfo`: 120 BPM, playing, by default), to try
tempo sync and what a unit does when the band stops; `unittest` and `render.mjs` always render
at 120 BPM, playing.
The SD card is `--sd <folder>`, `$METALHEAD_SD_ROOT` or `~/Music/metalhead`, as for the DAW
plugins: its files (up to 64 MB, the device's secrets left out) are in the unit's memory.
`DEV_ARGS="--port 8091 --host 0.0.0.0"` serves elsewhere; on a server, rather keep 127.0.0.1
and reach it through SSH (`ssh -L 8090:127.0.0.1:8090 ...`): the page can run your unit.

## Like the device

- The same plugins and parameters, `process()` with blocks of at most 128 frames (the
  renderer and the worklet use 1 to 64 and 32), parameter changes and MIDI at the start of the
  block they fall in, outputs zeroed first, at most 16 MIDI packets in a block.
- `allocate()` is memory that is never freed, 8-byte aligned, not zeroed.
- File access: only what `files` provides; nothing by default.
- **The same sound.** `make wasm-test` renders every plugin both ways with the same input and
  requires them to agree to within 2 steps of 16 bits (`WASM_TOLERANCE`). On 2026-11-26 all
  20 plugins of Stock, Essentials and the Mutable Instruments units agreed to within 1 step,
  most to the bit: the rest is rounding in the math libraries. It compares against the native
  test build, not the boards: GCC for the Pi may fuse multiply-adds, which WebAssembly doesn't,
  so the device can differ as slightly.

## Unlike the device

- **Shared state.** Static memory belongs to the module instance: plugin instances made from
  one `UnitModule` share instance pools and anything else a unit keeps there (the Mutable units
  share one random generator). Load the module again (`UnitModule.load`, or `fromModule` with
  the same compiled module, which is cheap) for an instance of its own.
- **Latency.** The browser adds its own output latency (typically 10 to 40 ms): fine for
  trying a unit, not for playing with others.
- **Sample rate.** Units get the context's rate in `timeInfo.sampleRate`. Create the
  `AudioContext` with `{ sampleRate: 48000 }`: units that assume 48 kHz (Drums) play at the
  wrong pitch otherwise.
- **MIDI.** Web MIDI (Chrome, Edge, Firefox) or an on-screen keyboard; Safari has no Web MIDI.
- **Pages with a Content-Security-Policy** need `'wasm-unsafe-eval'` in `script-src` to compile
  WebAssembly (metalhead.link's pages don't have it yet).
- **Code is readable.** A `.wasm` is easy to take apart: think twice before putting a paid unit
  up for anyone to download.
- **Speed.** In Node on the claude-dev server a plugin takes 1 to 6 % of real time (Essentials
  1–2 %, the heavier Mutable modules up to 6 %); phones will be slower, and have not been
  measured.
