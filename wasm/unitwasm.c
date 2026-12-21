/*
 * unitwasm.c — the unit ABI inside a WebAssembly module (wasm/README.md).
 *
 * `make wasm` compiles a unit's sources together with this file for wasm32. In WebAssembly a
 * function pointer is an index into the module's own function table, so the host side of the
 * ABI (UnitHostApi, UnitProcessHost) has to live in C inside the module, the way
 * daw/unitclap.c does it for CLAP. JavaScript (wasm/unit-host.js) calls the mh_* functions
 * exported below, and the module imports from "host" what only the page or Node can do: the
 * log, the files, MIDI out and the transport.
 */
#include <unit_abi.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define EXPORT(name) __attribute__((export_name(#name)))
#define IMPORT(name) __attribute__((import_module("host"), import_name(#name)))

IMPORT(log) void js_log(const char * text, uint32_t length);
IMPORT(file_size) int32_t js_file_size(const char * path);
IMPORT(read_file) int32_t js_read_file(const char * path, uint32_t offset, void * buffer, uint32_t length);
IMPORT(read_directory) int32_t js_read_directory(const char * path, uint32_t index, UnitDirectoryEntry * entry);
IMPORT(midi_out) void js_midi_out(uint32_t packet);
IMPORT(transport) void js_transport(int32_t what, float tempo);    // 0 stop, 1 play, 2 tempo

// --- UnitHostApi ---------------------------------------------------------------------------

static void host_log(const char * format, ...) {
    char text[256];
    va_list args;
    va_start(args, format);
    int n = vsnprintf(text, sizeof(text), format, args);
    va_end(args);
    js_log(text, n < 0 ? 0 : n > 255 ? 255 : (uint32_t)n);
}

// Never freed, 8-byte aligned, not zeroed: as on the device
static void * host_allocate(size_t size) { return aligned_alloc(8, (size + 7) & ~(size_t)7); }
static int32_t host_file_size(const char * path) { return js_file_size(path); }
static int32_t host_read_file(const char * path, uint32_t offset, void * buffer, uint32_t length) {
    return js_read_file(path, offset, buffer, length);
}
static int32_t host_read_directory(const char * path, uint32_t index, UnitDirectoryEntry * entry) {
    return js_read_directory(path, index, entry);
}

static const UnitHostApi api = {
    UNIT_ABI_VERSION, sizeof(UnitHostApi),
    host_log, host_allocate, host_file_size, host_read_file, host_read_directory,
    sizeof(UnitProcessHost),
};

// --- UnitProcessHost -----------------------------------------------------------------------

static void host_play(void) { js_transport(1, 0); }
static void host_stop(void) { js_transport(0, 0); }
static void host_request_tempo(float bpm) { js_transport(2, bpm); }
static void host_send_midi(struct UnitHostData * data, UnitMidiPacket p) {
    (void)data;
    js_midi_out((uint32_t)p.header | (uint32_t)p.midi0 << 8 | (uint32_t)p.midi1 << 16 | (uint32_t)p.midi2 << 24);
}

// --- What JavaScript calls -----------------------------------------------------------------

#define MAX_CHANNELS 64     // the ABI's limit
#define MAX_FRAMES   128    // one Web Audio render quantum; process() calls take at most this
#define MAX_EVENTS   64
#define MAX_MIDI     16     // per block, as on the device

static const UnitFactory * factory;
static float inputs[MAX_CHANNELS][MAX_FRAMES], outputs[MAX_CHANNELS][MAX_FRAMES];
static UnitParamEvent events[MAX_EVENTS];
static uint32_t eventCount;
static UnitMidiPacket midiIn[MAX_MIDI];
static uint32_t midiCount;
static UnitProcessHost processHost = { host_play, host_stop, host_request_tempo, host_send_midi };
static UnitParamInfo info;
static char text[64];

static const UnitPlugin * plugin(uint32_t p) { return factory ? factory->getPlugin(p) : 0; }

// unit_entry(); the number of plugins
EXPORT(mh_init) uint32_t mh_init(void) {
    if (!factory) factory = unit_entry(&api);
    return factory ? factory->getPluginCount() : 0;
}
EXPORT(mh_abi_version) uint32_t mh_abi_version(void) { return UNIT_ABI_VERSION; }
EXPORT(mh_bundle_name) const char * mh_bundle_name(void) {
    extern const UnitImageHeader __unit_header;
    return __unit_header.name;
}
EXPORT(mh_name) const char * mh_name(uint32_t p) { return plugin(p) ? plugin(p)->name : 0; }
EXPORT(mh_vendor) const char * mh_vendor(uint32_t p) { return plugin(p) ? plugin(p)->vendor : 0; }
EXPORT(mh_id) const char * mh_id(uint32_t p) { return plugin(p) ? UNIT_PLUGIN_ID(plugin(p)) : 0; }
EXPORT(mh_version) const char * mh_version(uint32_t p) { return plugin(p) ? plugin(p)->version : 0; }
EXPORT(mh_description) const char * mh_description(uint32_t p) { return plugin(p) ? plugin(p)->description : 0; }
EXPORT(mh_inputs) uint32_t mh_inputs(uint32_t p) { return plugin(p)->getNumInputs(); }
EXPORT(mh_outputs) uint32_t mh_outputs(uint32_t p) { return plugin(p)->getNumOutputs(); }
EXPORT(mh_param_count) uint32_t mh_param_count(uint32_t p) { return plugin(p)->getParamCount(); }

// Fills the UnitParamInfo at mh_param_info_ptr() for parameter i; 0 if there is none
EXPORT(mh_param_info) int mh_param_info(uint32_t p, uint32_t i) { return plugin(p)->getParamInfo(i, &info); }
EXPORT(mh_param_info_ptr) UnitParamInfo * mh_param_info_ptr(void) { return &info; }

// The plugin's own text for a value, or 0 when it has none
EXPORT(mh_param_text) const char * mh_param_text(uint32_t p, uint32_t id, double value) {
    const UnitPlugin * pl = plugin(p);
    return pl->paramValueToText && pl->paramValueToText(id, value, text, sizeof(text)) ? text : 0;
}
// An instance's current value; NaN when it has none (a trigger, an unknown id)
EXPORT(mh_param_value) double mh_param_value(uint32_t p, void * instance, uint32_t id) {
    double v = 0;
    return plugin(p)->getParamValue(instance, id, &v) ? v : __builtin_nan("");
}

EXPORT(mh_create) void * mh_create(uint32_t p) { return plugin(p)->createInstance(); }
EXPORT(mh_release) void mh_release(uint32_t p, void * instance) {
    if (plugin(p)->releaseInstance) plugin(p)->releaseInstance(instance);
}

// A parameter change or an incoming USB-MIDI packet (header | midi0 << 8 | ...), for the next block
EXPORT(mh_param) void mh_param(uint32_t id, double value) {
    if (eventCount < MAX_EVENTS) events[eventCount++] = (UnitParamEvent){ 0, id, value };
}
EXPORT(mh_midi) void mh_midi(uint32_t packet) {
    if (midiCount < MAX_MIDI) midiIn[midiCount++] = (UnitMidiPacket){ packet, packet >> 8, packet >> 16, packet >> 24 };
}

// The audio buffers: channel c at mh_input(c) and mh_output(c), MAX_FRAMES floats each
EXPORT(mh_input) float * mh_input(uint32_t c) { return inputs[c]; }
EXPORT(mh_output) float * mh_output(uint32_t c) { return outputs[c]; }
EXPORT(mh_max_frames) uint32_t mh_max_frames(void) { return MAX_FRAMES; }

// One block of `frames` with the transport as the device passes it. Outputs start zeroed;
// the queued parameter changes and MIDI go with it.
EXPORT(mh_process) void mh_process(uint32_t p, void * instance, uint32_t frames, double sampleRate,
                                   double microSeconds, int playing, double ppq, double barStart, double tempo, int numerator) {
    const UnitPlugin * pl = plugin(p);
    float * in[MAX_CHANNELS], * out[MAX_CHANNELS];
    uint32_t ni = pl->getNumInputs(), no = pl->getNumOutputs();
    if (ni > MAX_CHANNELS || no > MAX_CHANNELS || frames > MAX_FRAMES) return;
    for (uint32_t c = 0; c < ni; c++) in[c] = inputs[c];
    for (uint32_t c = 0; c < no; c++) { memset(outputs[c], 0, frames * sizeof(float)); out[c] = outputs[c]; }
    processHost.timeInfo = (UnitTimeInfo){ (uint64_t)microSeconds, (float)sampleRate, playing, barStart, ppq, (float)tempo, numerator };
    processHost.hostData = 0;
    processHost.midiIn = midiIn;
    processHost.midiInCount = midiCount;
    pl->process(instance, &processHost, ni, in, no, out, frames, events, eventCount);
    eventCount = 0;
    midiCount = 0;
}
