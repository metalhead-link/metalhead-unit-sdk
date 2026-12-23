# Metalhead unit SDK

Everything needed to build plugins for the metalhead firmware outside it: the ABI header, the
build rules, the tools, and example units. The firmware,
[`metalhead-firmware`](https://github.com/metalhead-link/metalhead-firmware), includes this
repository as a submodule at `ccs/units` and compiles its loader against `include/unit_abi.h`,
so an ABI change is made here and the submodule moved forward in `metalhead-firmware`.

# Loadable units

A **unit** is a file of audio/MIDI plugins built separately from the firmware, on the laptop,
and loaded by the running device. Upload one with the web UI (configui, *Units* tab); it
is stored as `/units/<Name>.unt` on the SD card next to `config.txt` and loaded at every boot,
before `config.txt` is read. After that its plugins are used like the built-in ones:

```
[units]
vu VUMeter
```

```sh
cd vumeter && make                  # → build/arm32/vumeter.unt   (BeagleBone Black)
                                    #   build/aarch64/vumeter.unt (Raspberry Pi 4 and 5)
make test                           # runs the plugins on the Mac (tools/unittest.c)
```

A unit binary is built for one CPU: upload the one for yours. The Raspberry Pi 4 and 5 run the same
`aarch64` file (ARMv8.0 code, which the Pi 4's Cortex-A72 runs and the Pi 5's Cortex-A76 too); the
BeagleBone refuses it, and the Pis the `arm32` one ("built for 32-bit ARM (BeagleBone Black), this is
64-bit ARM (Raspberry Pi 4 or 5)"), instead of running it. `make arm32` or `make aarch64` builds
just one.

All three boards are supported, and a unit is meant to work on each. They differ a lot in speed: the
Raspberry Pi 5 has a 2.4 GHz Cortex-A76, the Pi 4 a 1.5 or 1.8 GHz Cortex-A72 (some two to three
times slower), the BeagleBone a 1 GHz Cortex-A8 with single-precision NEON (much slower again), so
check a new unit's CPU use per USB microframe in the live view on a BBB before releasing it, or on a
Pi 4 for one that is Pi-only. A plugin too heavy for the BBB goes on the Pis' list only (see
*Writing a unit*); say so in the unit's README.

One file can hold several plugins (a **bundle**, like a CLAP file): `stock/` builds all the
examples below into one `Stock.unt`. Each example directory also builds its plugin on its own;
upload either the bundle or the separate files, not both (a plugin name can only be loaded once).

| path | |
|---|---|
| `include/unit_abi.h` | the ABI — the only header a unit includes |
| `unit.mk`, `unit.ld` | shared build rules and linker script |
| `common/unitrt.c` | `memcpy`/`memset`/`memmove`/`memcmp` linked into every unit |
| `tools/mkunit.py` | ELF → `.unt` converter (`--faceplate Plugin=file.html`) |
| `tools/unitfile.py` | a `.unt` file's resources: list, add, extract or strip its faceplates |
| `tools/upload_units.py` | rebuilds every unit and uploads them over the USB serial port (`--bbb`, `--reboot`, unit names; `-h`) |
| `tools/unittest.c` | `make test`: the plugins compiled for the Mac and exercised through the ABI (`-w` renders WAVs, `-n` renders without testing first) |
| `template/` | the starting point for a new unit: a small polyphonic synth with a faceplate; `tools/newunit.py <dir> <Name>` copies it ([template/README.md](template/README.md)) |
| `faceplates/` | the faceplate kit (`kit.css`, `kit.js`: knobs, switches, selectors, meters, displays) for `FACEPLATE_SOURCES`; `tools/faceplate.py` inlines it |
| `daw/` | the plugins as CLAP, VST3 and AudioUnit plugins for a DAW on the Mac ([daw/README.md](daw/README.md)) |
| `wasm/` | the plugins in WebAssembly, for Node, pages and AudioWorklets: `make wasm`, `make wasm-test` ([wasm/README.md](wasm/README.md)) |
| `tools/render.mjs`, `tools/wavcompare.py` | renders a `.wasm`'s plugins as `unittest -w` does; compares two folders of renders |
| `tools/wasmfaceplates.py` | puts faceplates into a `.wasm` (custom sections) |
| `tools/describe.c` | `make describe`: the plugins and parameters as JSON (`build/describe.json`), for a store and faceplate demos |
| `doc/faceplates.md` | a plugin's own user interface (HTML/JS) in configui and the store: the sandbox and the `metalhead` API |
| `doc/unit-abi-overview.pdf` | printable ABI overview; regenerate with `tools/abi_overview.py` (needs reportlab) |
| `vumeter/` | example: level meters on a Launchpad Mini MK3 |
| `drums/` | example: drum sampler playing WAV files from `/samples/drums` (built-in kit as fallback) |
| `yafr/` | example: plate-style reverb, mono in / stereo out (port of the old built-in YAFR plugin) |
| `clipgrid/` | Ableton-style clip launcher on a Launchpad Mini MK3: 8 tracks × 7 clips, after-the-fact capture; reads the Launchpad through `midiIn` (config in `clipgrid/clipgrid.txt`) |
| `stock/` | all four examples in one unit file |
| `tools/metalhead_serial.py` | finds the device's USB serial port and talks to its console (macOS) |
| metalhead-firmware's `ccs/wormhole/src/unitloader.c` | the firmware side |

Mutable Instruments modules (Plaits, Rings, Clouds, ...) are a C++ bundle in their own
repository, [`metalhead-mutable-units`](https://github.com/metalhead-link/metalhead-mutable-units) (see *Units in their own repository* below).

## ABI (version 2)

Plugins and parameters follow [CLAP](https://github.com/free-audio/clap): the unit's entry
point returns a factory (`clap_plugin_factory`), a plugin describes itself with a descriptor and
its parameters with `UnitParamInfo` (`clap_param_info`), and parameter changes arrive as
`UnitParamEvent`s (`clap_event_param_value`) with plain values. Where it's simpler than CLAP,
`unit_abi.h` says so. Version 1 (one plugin per file, parameters as a name and a MIDI value) is
refused by this firmware: rebuild the units.

### What a unit is

A unit is one **position-independent image** linked at address 0, plus a list of
**relocations**. The firmware copies the image into a static pool in DDR (at a 4 KiB boundary
on the Pi: its code addresses data with `adrp`, by page), zeroes its bss, adds the load address
to each pointer-sized word the relocation list names (32 bits on the BBB, 64 on the Pi), cleans
the D-cache, invalidates the I-cache and branch predictor, and calls the entry point:

```c
const UnitFactory * unit_entry(const UnitHostApi * api);

typedef struct UnitFactory {
    uint32_t size;                                      // sizeof(UnitFactory)
    uint32_t (*getPluginCount)(void);
    const UnitPlugin * (*getPlugin)(uint32_t index);
} UnitFactory;
```

`UNIT_BUNDLE("Name", a_plugin, b_plugin)` defines `unit_entry` and the factory: it calls each
listed `UnitPluginEntry` function (one-time setup, then return the plugin, or NULL to leave it
out) and names the file. `unit.mk` generates that line from the Makefile, so a plugin's source
only defines its entry function and can go into any bundle.

There is no dynamic linking. A unit can't call firmware functions or the C library by name. It
gets exactly two things from the host:

- `UnitHostApi`, passed to `unit_entry` (and on to the plugin entry functions): `log()`,
  `allocate()` (memory for the rest of the unit's life, from a heap shared by all units: 800 MB on the Pis, 432 MB on the BBB; 256 and 192 MB in firmware before 2027; `memoryLeft()` says how much of it is left) and read-only
  SD card access (`fileSize`, `readFile`, `readDirectory`). It's a versioned table: new services
  are appended, and units check `UNIT_HOST_HAS(api, field)` before using one, so a unit still
  loads on older firmware. File access is only allowed from `unit_entry()`,
  `createInstance()` and `filesChanged()`; the firmware refuses it while units' `process()`
  functions run.
- `filesChanged(path)` (optional, appended to `UnitPlugin`): a plugin that has it gets a folder
  of its own, `/samples/<name in lower case>`, which pages reach through the console's `smp`
  commands (its faceplate through `metalhead.files`, doc/faceplates.md). The firmware calls it
  from the main loop after each change; a sampler, say, loads the changed kit there and hands
  it to `process()` with one pointer.
- `id` (optional, appended to `UnitPlugin`): what the plugin is, as a CLAP plugin id, a reverse
  domain name of yours (`com.example.sampler`; `tools/newunit.py --id`). A plugin without one keeps
  its name to itself on a device; with ids, plugins of the same name load side by side and
  `[units]` names one by its id where the name alone is ambiguous. metalhead.link reserves
  `link.metalhead.` for the store, and an id belongs to the account that published it first.
  The CLAP wrapper (`daw/`) uses it as the CLAP id (without one: `metalhead.unit.<name>`).
- Streams (`streamFileOpen`, `streamStart`, `streamRead`, `streamStop`, `streamFileClose`;
  NULL on the BBB): a file played from its drive while `process()` plays it, read ahead by the
  firmware without FatFs. Keep the start of a sound in memory and start its stream at once: the
  stream has until the head runs out. `tools/unittest.c` reads streams straight from the `-r`
  folder (`-u`: slowly, as a busy drive).
- Files in the background (`fileOpenStart`, `fileReadStart`; NULL on the BBB): open a file and
  read parts of it without waiting, from `process()` too. The call only asks; the firmware's main
  loop does it, in the order asked, and writes the outcome (a size, a byte count or a
  `UNIT_FILE_*` error) into a status word in the unit's memory, `UNIT_FILE_PENDING` until then.
  A file opened this way is a stream file as well. `streamFileClose` ends its reads at once.
  `tools/unittest.c` does one request per `process()` call.
- `UnitProcessHost`, passed to every `process()` call: transport (`play`/`stop`/`requestTempo`),
  `sendMIDIEvent`, the `UnitTimeInfo` for the block, and `midiIn`/`midiInCount`: the MIDI that
  `[midiroutes]` sends to the unit (`.Launchpad_Mini_MK3 grid`). Fields appended later are
  checked with `UNIT_PROCESS_HOST_HAS(api, field)`.

`mkunit.py` refuses any relocation other than `R_ARM_RELATIVE` / `R_AARCH64_RELATIVE`, so a unit that accidentally
references an outside symbol (`sinf`, `printf`, …) fails at build time, not on the device.

### The plugin interface

`UnitPlugin` is the firmware's `struct AudioPlugin`, spelled out in a standalone header.
`unitloader.c` has `_Static_assert`s on the size and every field offset of each ABI structure
against the firmware's own definitions. If someone changes `plugins.h` in an incompatible way,
the firmware stops compiling instead of crashing units. Since the layouts are identical, loaded
plugins go straight into the plugin table, with no wrapper in the audio interrupt.

| field | |
|---|---|
| `size` | `sizeof(UnitPlugin)` the unit was built with; functions appended later are only called if it's big enough |
| `name`, `vendor`, `version`, `description` | the descriptor; `name` is the type used in `[units]`, `[A-Za-z0-9_]{1,31}`, the others may be NULL |
| `createInstance`, `releaseInstance` | instances (below) |
| `getNumInputs`, `getNumOutputs` | audio channels, `unit:1 .. unit:N` |
| `getParamCount`, `getParamInfo` | the parameters (below) |
| `getParamValue` | an instance's current value of a parameter |
| `paramValueToText`, `paramTextToValue` | optional: `"12.5 ms"`, `"Hall"`; NULL prints/parses a plain number |
| `process` | one audio block, with the parameter events that came in since the last one |

- `process()` runs in the **audio interrupt**, once per audio block (`frameCount` samples per
  channel; use `timeInfo.sampleRate` rather than assuming a block size). Don't block or spin. Floating point and NEON are fine: the IRQ
  handler saves the full VFP/NEON state.
- Unconnected inputs contain silence; outputs start zeroed.
- At most **16 MIDI events per block** are delivered, for all units together. That holds for
  the units' MIDI output, and for incoming MIDI (parameter changes and `midiIn` alike).
- Instances come from `createInstance()`; units keep them in their own static memory (their bss),
  so plan for a fixed maximum, the same as the built-in plugins.
- `releaseInstance()` gives an instance back when a config reload (`cfgapply`) drops its unit;
  `createInstance()` may hand that slot out again. A unit that keeps its name and type across a
  reload keeps its instance and isn't released. `releaseInstance` may be NULL, but then every
  reload that drops the unit loses an instance. Memory from `allocate()` is never freed, so keep
  it with the slot and reuse it (see `yafr/`) rather than allocating again.
- Everything `unit_entry` returns has to stay valid forever: units are never unloaded.

### Parameters

```c
typedef struct UnitParamInfo {
    uint32_t id;            // stable; anything but UNIT_INVALID_ID
    uint32_t flags;         // UNIT_PARAM_IS_*: CLAP's values, plus IS_TRIGGER
    char name[32];          // used in config.txt as <unit>:<name>: [A-Za-z0-9_.-]+
    char module[32];        // group for user interfaces, "tank/damping", or ""
    double minValue, maxValue, defaultValue;
} UnitParamInfo;

typedef struct UnitParamEvent {
    uint32_t time;          // sample offset in the block (0 for now)
    uint32_t id;
    double value;           // plain: minValue..maxValue
} UnitParamEvent;
```

- Values are **plain**, in the parameter's own unit: ClickTrack's `tempo` is 40..240 BPM, YAFR's
  `predelay` 0..50 ms. The firmware keeps them in range and rounds stepped (`IS_STEPPED`,
  `IS_ENUM`) parameters.
- MIDI controllers (`[midimap]`) and `[presets]` still use 0..127: the firmware maps 0 to
  `minValue` and 127 to `maxValue`, linearly. Configs written for ABI 1 keep working, as long as
  a parameter's range covers what 0..127 used to mean.
- `UNIT_PARAM_IS_TRIGGER` (not in CLAP) marks an action rather than a state: a button
  (ClickTrack's `play`, Looper's `record`) or a drum hit whose value is the velocity. It has no
  value for `getParamValue`; a UI shows a button. The built-in buttons act on a full press,
  `value >= 1.0` (cc value 127), as they did on `midiValue == 127`.
- Bypass is the firmware's, outside the unit: every effect (a plugin with audio inputs and
  outputs) gets a `bypass` parameter that passes its input straight to its outputs, fading over
  5 ms, while `process()` keeps running on silence. Don't add a bypass of your own; a parameter
  flagged `UNIT_PARAM_IS_BYPASS` is left out of an effect's parameters, and a parameter named
  `bypass` without that flag means the effect gets no bypass. The id `0xFFFFFFFE` is the
  firmware's.
- Unlike CLAP, parameters belong to the plugin, not to an instance, and don't change after
  `unit_entry()`: `config.txt` and the web UI refer to them before any instance exists.
- `getParamValue` is called from the main loop and can be interrupted by `process()`: return a
  value `process()` keeps up to date (a `float` can't be torn), don't compute it there.
- A new instance starts at the defaults; the firmware doesn't send them.
- The firmware checks every parameter when the plugin is loaded: a valid name, unique names and
  ids, finite values, `minValue <= defaultValue <= maxValue`. One bad parameter refuses the
  unit file.

The device console exposes them for the web UI (`ccs/wormhole/src/configconsole.c`):
`cfgplugins` prints an `@param` line per parameter, `paramget <unit>` the current values and
`paramset <unit>:<parameter> <value>` sets one in the running config (`120`, or `120 BPM` as
`paramValueToText` writes it).

### Code generation

ARM (not Thumb) code for Cortex-A8, AAPCS with hard float (`-mcpu=cortex-a8 -mfpu=neon
-mfloat-abi=hard -marm`), built `-fpie -ffreestanding`. Only libgcc (`arm/v5te/hard`, the variant
the firmware uses) is linked, for division and the like.

`LIBM := 1` in a unit's Makefile also links newlib's libm (`sinf`, `powf`, ...). It isn't built
position independent, but it needs no relocations mkunit.py refuses: the `arm/v5te` variant has
no `movw`/`movt`, and on the Pi its code reaches data PC-relative. Its errno goes to a stub in
`common/unitrt.c`; build with `-fno-math-errno` so `sqrtf` and friends become instructions.

C++ sources (`.cc`, `.cpp`) are built with the same flags minus `-ffreestanding` (the C++
headers need it off), and with `-fno-rtti -fno-exceptions -fno-threadsafe-statics
-fno-use-cxa-atexit`: no runtime for any of those. Nothing runs static constructors, so mkunit.py
refuses a unit with a non-empty `.init_array`: set up globals in `unit_entry()` or
`createInstance()`. See `metalhead-mutable-units` for a C++ bundle.

### File format (`.unt`)

```
UnitFileHeader   64 bytes  magic "UNT1", abiVersion, headerSize, imageSize, bssSize,
                           relocCount, entryOffset, crc32, machine, name[32]
image            imageSize bytes, starts with UnitImageHeader ("UNIT", abiVersion, name)
relocations      relocCount × uint32 offsets into the image
resources        optional, to the end of the file: "URES", count, count × UnitResourceEntry
                 (kind, offset, size, plugin[32]), then the data
```

All little endian. The CRC-32 (`zlib.crc32`) covers everything after the file header, resources
included.

**Resources** are what a file brings besides its code: today each plugin's faceplate, its HTML
gzip compressed (`UNIT_RESOURCE_FACEPLATE`). They are never loaded into unit memory; the firmware
reads one from the file on the SD card when configui asks for it (console `faceplate`), so a
faceplate costs the device nothing while it plays. Firmware from before resources refuses a file
that has them ("inconsistent sizes"): update the firmware first, or `tools/unitfile.py strip` the
file. The name is
the unit file's (`BUNDLE` in the Makefile): the device stores it as `/units/<name>.unt`. Its
plugins have their own names. Names are `[A-Za-z0-9_]{1,31}`.

### What the loader checks

Magic and header size, an exact ABI version match, consistent sizes, the CRC, the resource table
(every entry inside the file, at most 64, each at most 256 KB, a plugin name), the entry point,
the image header against the file header, and that every relocation is in range. After calling
`unit_entry` it checks that the factory, every plugin, their strings and their function pointers
lie inside the unit's own image, and the parameters (above). A plugin whose name is already
loaded (built in, or from another file) fails the file. A file's plugins are loaded all or none.
A file whose name is already loaded isn't loaded twice: replacing a unit takes a reboot.

### Versioning

- Adding a service at the end of `UnitHostApi`, a field at the end of `UnitProcessHost`, or a
  function at the end of `UnitPlugin` or `UnitFactory`: **same** ABI version (units check
  `api->size`, the firmware checks `plugin->size`).
- Changing or reordering any structure, a calling convention, or the meaning of a field: bump
  `UNIT_ABI_VERSION`, and rebuild the units. The loader refuses mismatched units, and the web UI
  checks the version before uploading.
- Both boards share one ABI (the loader is `ccs/wormhole/src/unitloader.c`, compiled for each).
  A new version ships in a firmware image for the BBB and one for the Pi at the same time; a board
  left behind refuses every unit built after it.

## Writing a unit

```c
#include <unit_abi.h>

static const UnitHostApi * api;

enum { PARAM_GAIN = 1 };
static const UnitParamInfo parameters[] = {
    { PARAM_GAIN, UNIT_PARAM_IS_AUTOMATABLE, "gain", "", -60, 12, 0 },     // dB
};

static int getParamInfo(uint32_t index, UnitParamInfo * info) {
    if (index >= 1) return 0;
    *info = parameters[index];
    return 1;
}
// ... createInstance, getParamValue, process (reads paramEvents[i].id / .value)

static const UnitPlugin plugin = {
    .size = sizeof(UnitPlugin),
    .name = "MyGain",                   // type name used in [units]
    .getParamInfo = getParamInfo,
    /* ... every function that isn't optional ... */
};

const UnitPlugin * mygain_plugin(const UnitHostApi * hostApi) {
    api = hostApi;
    return &plugin;
}
```

Makefile:

```make
NAME := mygain                  # build/<machine>/mygain.unt
BUNDLE := MyGain                # /units/MyGain.unt on the device
PLUGINS := mygain_plugin        # the plugins' entry functions, in order
SRCS := mygain.c                # sources may come from other unit directories
include ../unit.mk
```

A plugin for one board only goes in `PLUGINS_arm32` or `PLUGINS_aarch64`, with its sources in
`SRCS_arm32` or `SRCS_aarch64` (`metalhead-mutable-units` keeps the heavy modules off the BeagleBone this way).
`make test` runs the plugins of both lists.

`make disasm-arm32` shows the code with relocations. `make test` builds the sources for the Mac (on Linux: `make test HOST_CC=gcc HOST_CXX=g++`)
with the address and undefined-behaviour sanitizers and runs `tools/unittest.c` on them: it
checks the factory, the descriptors and parameters, sets every parameter to its minimum, maximum
and default and expects `getParamValue` to report them back, presses the triggers, and releases
and recreates an instance (`TEST_ARGS="-v -r <folder>"` lists the parameters and serves files
from a folder; `-w <folder>` renders each plugin to a WAV there, playing notes into `midiIn` and a
plucked sawtooth into its inputs, in blocks of 1 to 64 frames; `-l <seconds>` for longer, and
`-s Plugin.param=value` sets a parameter for the render, as the store's sound samples do). metalhead-firmware's `ccs/make-all.sh` builds every unit directory listed in it.

### Faceplates

A plugin can bring its own user interface: a responsive HTML page that configui shows instead of
its generic faders, sandboxed, talking to the unit only through a small API. See
[doc/faceplates.md](doc/faceplates.md); `metalhead-essentials` has six, and a kit of controls.
A faceplate travels inside the unit file (`FACEPLATES := EQ=eq.html` in the Makefile), so the
device has it wherever the unit goes, and configui shows it over USB with no internet.
`make describe` prints the plugins and their parameters as JSON for it, with each parameter's
values as the plugin writes them (`texts`).

### Units in their own repository

A unit doesn't have to live in this SDK: its Makefile only has to include `unit.mk` from a
checkout of it (`unit.mk` finds `include/`, `unit.ld` and `tools/` next to itself), for example
with the SDK as a submodule:

```make
SDK ?= sdk                      # git submodule add <metalhead-unit-sdk url> sdk
NAME := mine
BUNDLE := Mine
PLUGINS := mine_plugin
SRCS := mine.c
include $(SDK)/unit.mk
```

`tools/upload_units.py --dir <path>` (or `METALHEAD_UNIT_DIRS=<path>:<path>`) builds and uploads
such units together with the SDK's; the path is the unit directory or a directory of them.

## Upload protocol

The web UI sends `unitput <bytes>`, the file as base64 lines (768 characters each), then
`unitend`. The device validates and saves the file, then loads it if no unit with that name is
loaded yet. Its reply is `@unitput ok <name> loaded|unchanged|reboot` or
`@unitput error <reason>`. `unitls` lists `/units` with the plugins of each loaded file, and
`unitrm <name>` deletes a file. See metalhead-firmware's `ccs/wormhole/src/configconsole.c`.

## Units run unprivileged

The firmware runs units with less privilege than itself: in ARM user mode on the BeagleBone
Black, at EL1 below the firmware's EL2 on the Raspberry Pi. The MMU lets a unit reach its own
code and data, memory from `allocate()`, its stack and what the firmware passes it, and nothing
else: not the firmware (whose memory holds the device's key), not the hardware, not the files the
firmware keeps to itself. It is what makes a unit from someone else safe to load, and what keeps
a buggy unit from taking the device down.

What that means when writing one:

- **Stack: 32 KB** per call. Large buffers go in static memory or come from `allocate()` in
  `unit_entry()`/`createInstance()`, not on the stack. `make stack` lists the largest frames.
- **Pointers you hand the firmware** (buffers, strings, instances, a `%s` argument) must point
  into unit memory. The firmware copies strings, `getParamInfo()` results and audio in and out,
  and checks every pointer.
- **Read once at load:** the plugin structure, its strings, `getNumInputs()`, `getNumOutputs()`
  and `getParamCount()`. Keep them constant.
- **Floating-point control** (rounding, flush-to-zero) is the firmware's again after every call:
  set it at the start of each `process()` if you change it.
- **Not for units:** firmware memory, hardware registers, system registers, the cycle counter and
  other performance counters, `wfi`/`wfe`, `smc`, `svc` other than the firmware's stubs. Files
  named `*.key`, `connect-pair.txt` and `wifi.txt` are refused in any directory.
- **`log()`** checks its format against the arguments: `%n` and `*` widths are refused, and every
  `%s` must be a string in unit memory. A line that fails is dropped, with a note saying why.

Breaking one of these is a fault. The device prints a report on its consoles, naming the code by
unit and offset into the unit's image, then switches that plugin off (its outputs go silent)
until a reboot. The other units and the device carry on:

```
Unit plugin CrashTest (unit file CrashTest) crashed, switched off until a reboot:
  *** data abort: translation: not unit memory, write at 0x000080000000 (ESR 0x939f0045)
  pc 0x000000a230c0 [CrashTest+0x00c0]  lr 0x000000a2317c [CrashTest+0x017c]
```

The offsets are addresses in the unit's ELF, which the build keeps next to the `.unt`:

```sh
aarch64-none-elf-addr2line -f -e build/aarch64/crashtest.elf 0xc0 0x178   # lr minus 4: the call
arm-none-eabi-addr2line -f -e build/arm32/crashtest.elf 0xa4
```

A report that says the unit's sp is below its stack is a stack overflow.

## Limits (for now)

- 8 MB pool for all units' code and static data, 2 MB per file, 16 unit files, 32 plugins and
  1024 parameters in total; an 800 MB (Pi 4, Pi 5) or 432 MB (BBB) heap for `allocate()`; 256 and 192 MB in firmware before 2027.
- 32 KB of stack per call; at most 64 inputs and 64 outputs, and 8192 samples (inputs plus
  outputs, times frames) per block.
- Units are never unloaded, so replacing one, or freeing its instances, takes a reboot. A
  plugin that crashed stays off until then.
- Files are read-only, and only while loading. No network or USB access from a unit; only what
  the two tables provide.
- Parameter changes arrive at the start of the block (`time` is 0), and units can't report
  parameter changes of their own (CLAP's output events) yet.
