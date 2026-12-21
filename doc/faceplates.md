# Faceplates

A unit's plugin can have its own user interface: a **faceplate**, one HTML page with its CSS and
JavaScript inline. It travels inside the unit file, so wherever the unit is installed the device
has its faceplate. configui shows it in place of the generic faders on its Parameters panel, on a
phone, a tablet or a laptop, over USB as well as through metalhead.link, and metalhead.link's
store runs it as a live demo. A faceplate is
responsive (the frame is as wide as the panel it sits in; height is up to the faceplate), and
it reaches the unit only through the `metalhead` object described here.

Start from the template's (`template/faceplates/Synth.html`, copied by `tools/newunit.py`), written
against the **kit** in this SDK's `faceplates/` (knobs, switches, selectors, meters, canvas
displays; below). metalhead-essentials has six more faceplates on the same kit to learn from, and
`drums/faceplates/Drums.html` here is one of pads, built from the unit's trigger parameters.
`make dev` (wasm/README.md) shows a faceplate on the unit itself, running in the browser.

## Where it comes from

configui asks the device: console `faceplate <plugin> [offset]` reads the plugin's faceplate from
its unit file on the SD card and prints it gzip compressed, as base64, 12 KB at a time:

```
@faceplate <plugin> <offset> <total bytes>
@fp <base64>                        (up to 512 characters a line)
...
```

or `@faceplate none <plugin>` when it has none (a built-in plugin, or a unit file without one),
or `@faceplate error <message>`. configui fetches the pieces, unpacks them
(`DecompressionStream('gzip')`, which also checks the gzip CRC) and caches them per plugin. That
works the same over USB with no internet and through metalhead.link (`faceplate` is on the remote
console's allowlist: it only reads). A unit installed before its file had faceplates gets the
store's, when configui is served by metalhead.link.

## Where it runs

configui (`configui/unit-ui.js` in metalhead-connect) loads `unit-frame.html` into an
`<iframe sandbox="allow-scripts">` and sends it the faceplate's HTML. That page puts the HTML into
itself, runs its scripts, and gives them `window.metalhead`. So a faceplate:

- has an **opaque origin**: no cookies, no `localStorage`/`IndexedDB` (they throw), no popups,
  forms, `alert()`, or navigating the page around it;
- has **no network** at all (the frame's Content-Security-Policy is `default-src 'none'` with
  inline scripts and styles, `data:`/`blob:` images, fonts and media; metalhead-connect sends it
  as a header, and `unit-frame.html` carries it as a `<meta>` too for configui opened from a
  file): put images in as `data:` URIs or draw them;
- gets **only its own unit**: its parameters, their values and its levels. Not the device, the
  config, other units, the room or who is looking.

configui checks everything a faceplate sends: known messages only, its own parameters only,
values clamped to their range (and whole for stepped ones), at most 120 messages a second. A
faceplate that floods, doesn't call home within 8 seconds of loading, or stops answering (a
loop that never ends) is removed, and the generic controls come back. The person can always
switch to the generic controls themselves.

## The `metalhead` object

```js
const info = await metalhead.ready;   // once configui has said hello
info.unit       // { name: "eq", type: "EQ", vendor, version, description, inputs, outputs }
info.params     // [{ id, name, module, flags, min, max, default }], hidden ones left out
info.values     // { name: { value, text } } as last reported (text is the unit's paramValueToText)
info.enabled    // false while the unit isn't running (not written yet, device offline)
info.demo       // true in the store's demo: values are simulated
info.theme      // { mode, colors: {...}, fonts } — also applied as CSS variables --mh-<color>

metalhead.set('midgain', 3.5)          // a plain value in min..max; comes back as a 'param' event
metalhead.trigger('kick', 0.8)         // a trigger parameter, with a velocity (default: max)
metalhead.touch('midgain', true)       // a gesture starts; false when it ends (see below)
metalhead.meters(true)                 // ask for 'meters' events
metalhead.log('text')                  // to configui's console (200 characters, a few a second)
metalhead.value('midgain')             // { value, text } or null
metalhead.param('midgain')             // the description, or null
metalhead.flags                        // STEPPED, PERIODIC, HIDDEN, READONLY, BYPASS, AUTOMATABLE, ENUM, TRIGGER

metalhead.on('param', (name, { value, text, remote }) => {})   // remote: not this faceplate's change
metalhead.on('state', ({ enabled, reason }) => {})
metalhead.on('touch', (name, on) => {})                        // someone else's finger on it
metalhead.on('meters', ({ inputs, outputs }) => {})            // dBFS per channel, null if unknown
metalhead.on('theme', (theme) => {})
```

### Files: the plugin's own folder

A plugin with `filesChanged` (unit_abi.h) has a folder on the card, `/samples/<name in lower
case>`, and its faceplate reaches it, and nothing else on the card, through `metalhead.files`
where configui is connected to the device (`available` is false in the store's demo, in a setup
without a device, and in configui from before it):

```js
metalhead.files.available                       // true where the page offers them
await metalhead.files.list()                    // [{ path: '808/01 Kick.wav', size, dir }], folders too;
                                                // its .drives: the USB sticks there ([1])
await metalhead.files.read('808/kit.txt')       // a .txt file (up to 16 KB) as text, or null
await metalhead.files.browse('1:/Pianos')       // any folder on USB stick 1, read only: [{ name, size, dir }]
                                                // (`more` if cut short at 200); for a library copied there
await metalhead.files.put('808/01 Kick.wav', arrayBufferOrBlob, (fraction) => {})   // replaces it
await metalhead.files.remove('808')             // a file, or a folder with its files
await metalhead.files.rename('808', 'TR-808')   // a folder, or a file (into another folder too)
await metalhead.files.mkdir('Acoustic')
```

Paths are `<name>` or `<folder>/<name>`, names of 1 to 63 letters, digits, spaces and
`_-.,()&+'#!` (not starting or ending with a dot or a space); files written are `.wav` or
`.txt`, up to 1 GB (32 MB through metalhead.link). On a Raspberry Pi a path may start with
`1:` to `4:`: the same folder on that USB stick (`1:Strings/01 C2.wav`); nothing moves between
drives. configui checks each request, runs them one at a time, and the device
checks again (the firmware's samplefiles.h). After each change the firmware calls the plugin's
`filesChanged` with the path, from the main loop: load what changed there and keep it short,
the device waits meanwhile. Writing needs the USB console, the hotspot, or through
metalhead.link a device that allows the full remote console; listing works everywhere.
Faceplates can read files the browser gives them (`<input type="file">`, `webkitdirectory`,
drag and drop) and decode audio with an `OfflineAudioContext`: a sampler's faceplate can turn
folders of AIFF, MP3 or WAV into 48 kHz 16-bit WAV kits that way.

- **Values** are plain, in each parameter's own unit, as in `UnitParamInfo` (a frequency in Hz,
  a time in ms). The text of a value is the unit's own (`paramValueToText`): show it when you can.
- **Touch** brackets a gesture (a knob being turned, a dot dragged). While it lasts, values read
  back from the device don't move the control under the finger, and through metalhead.link the
  others in the room see who has it.
- **Set** as often as the finger moves; configui sends the device the latest value and drops the
  ones in between. The kit sends at most once per animation frame.
- **Read-only parameters** (`UNIT_PARAM_IS_READONLY`, like the Compressor's gain reduction) arrive
  as `param` events when configui reads them, a few times a second over USB.
- **Meters** come at about 15 a second while the live view runs (over USB, or metalhead.link),
  one value per input and output channel of the unit, in dBFS, `null` for silence or unknown.
- The frame's **height** follows the page: configui watches the document's size. Don't make the
  page's height depend on the frame's (`100vh`), or it grows until configui stops following.

## Responsive

Assume anything from 320 to 1200 pixels wide. Media queries inside the frame see the frame's
width, not the screen's, so they work like container queries. Use pointer events (they cover
mouse, touch and pen) and targets of 30 pixels or more. Double-tap is the touch equivalent of a
double-click.

On a computer configui also opens a faceplate in a window of its own (⤢), at a fixed width: 760
pixels, or what the page asks for in its head, `<meta name="metalhead-width" content="1240">` (320
to 1800). A browser too narrow for it shows the whole panel smaller. Lay out the big panel in a
media query for that width; the same page still has to work in a narrow strip.

A control a finger drags or hits (a knob's dial, a dot on a curve, a pad) keeps its touch by
cancelling it, so the page doesn't scroll instead:
`el.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false })`, and the same for
`touchmove`. Everywhere else the page must scroll. Don't use `touch-action` in a faceplate: Safari
applies it wrongly inside the faceplate's frame and the page stops scrolling altogether. The
kit's knobs, the EQ's dots and the Drums pads (`drums/faceplates/Drums.html`) do it this way. Hits
(a pad, a trigger) fire on `pointerdown`, not on release.

## The kit

`faceplates/kit.js` and `kit.css` bind controls to parameters, so most faceplates are markup.
Link them (`<link rel="stylesheet" href="kit.css">`, `<script src="kit.js"></script>`); the
build inlines them.

| element | |
|---|---|
| `<mh-knob param="cutoff" label="Cutoff" taper="log">` | drag up and down (or sideways), arrow keys, double-tap for the default; `format="percent"` shows 0..1 as %, `accent="sunny\|coral\|blue"` |
| `<mh-switch param="bypass">Bypass</mh-switch>` | a button with an LED: min or max |
| `<mh-select param="mode" labels="LP,BP,HP">` | one button per step |
| `<mh-meter source="out" channel="1">` | a level (`in`, `out`), or `source="param" param="gr"` for a read-only parameter |
| `<mh-value param="gr">` | the value as the unit writes it |

For your own drawing, `MH` (in the page after kit.js): `MH.value(name)` and `MH.text(name)`,
`MH.set(name, v)`, `MH.hold(name, on)` around a gesture of your own, `MH.onChange(fn(name))`,
`MH.display('#id', (ctx, w, h) => ...)` for a canvas that redraws on changes and resizes,
`MH.redraw()`, `MH.onMeters(fn)`, and helpers for frequency displays (`MH.frequencyGrid`,
`MH.curve`, `MH.freqX`). Theme colours are CSS variables (`--mint`, `--sunny`, `--coral`,
`--blue`, ...) and `MH.cssColor('--mint')`. The comment at the top of `kit.js` has the details.

Read-only parameters (a gain reduction, an LFO's current position) reach the faceplate as
`param` events: a few times a second from a device, about 15 times a second in `make dev`.

## Packaging

A faceplate is one file, `<Plugin>.html`, at most 256 KB with everything inlined, stored gzip
compressed in the unit file's resources (the SDK README's *File format*). With the kit, name the
plugins whose pages are in `faceplates/<Plugin>.html` and the build inlines and adds them:

```make
FACEPLATE_SOURCES := EQ Delay
```

A page you inline yourself goes in directly: `FACEPLATES := EQ=build/EQ.html` (`mkunit.py`
puts every one into the unit file, and `make wasm` into the `.wasm`).

`tools/unitfile.py` lists a file's faceplates, adds or replaces them in a built file, extracts
one, or strips them all (for firmware from before resources, which refuses a file that has them).
`tools/faceplate.py` does the inlining for `FACEPLATE_SOURCES`. metalhead-essentials'
`tools/build-store.py` checks, for the store, that every
`param="..."` names a real parameter of the plugin (from `make describe`), and adds the result to
both boards' unit files for the store, which takes its demos from those files too.

`make describe` (tools/describe.c) prints a unit file's plugins and parameters as JSON, with
`texts`: the unit's own text for values across each parameter's range. The store's demos use
them to show "1.25 kHz" without a device.
