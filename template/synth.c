/*
 * Synth: the starting point for a new unit (tools/newunit.py copies this directory). A small
 * polyphonic synthesizer played from MIDI: four waveforms, a resonant low-pass filter that an
 * envelope opens, and an amplitude envelope. Everything a unit needs is here, small enough to
 * read in one go: parameters with stable ids and their own text, an instance pool, MIDI in,
 * ramped gain, and a process() that never allocates or waits.
 *
 *   [units]
 *   synth Synth
 *   [midiroutes]
 *   .Launchkey_Mini synth
 *   [audioroutes]
 *   synth:1 .Scarlett_2i2_USB:1 1.0
 *   synth:2 .Scarlett_2i2_USB:2 1.0
 *
 * process() runs in the device's audio interrupt, on a 1 GHz Cortex-A8 (the BeagleBone Black)
 * as well as the Raspberry Pi: keep it bounded. Eight voices of this fit comfortably on both.
 */
#include <unit_abi.h>
#include <math.h>

#define MAX_INSTANCES   4
#define VOICES          8
#define RAMP_MS         5.0f
#define PI_F            3.14159265358979f

// Parameter ids are stable: presets, [midimap] lines and saved projects name them. Add new
// ones at the end, never renumber or reuse one.
enum {
    PARAM_WAVE = 1, PARAM_CUTOFF, PARAM_RESONANCE, PARAM_ENV_AMOUNT,
    PARAM_ATTACK, PARAM_DECAY, PARAM_SUSTAIN, PARAM_RELEASE, PARAM_VOLUME,
};

static const char * const waveNames[] = { "saw", "square", "triangle", "sine" };
#define NUM_WAVES       4

static const UnitParamInfo parameters[] = {
    { PARAM_WAVE, UNIT_PARAM_IS_STEPPED | UNIT_PARAM_IS_ENUM | UNIT_PARAM_IS_AUTOMATABLE, "wave", "osc", 0, NUM_WAVES - 1, 0 },
    { PARAM_CUTOFF, UNIT_PARAM_IS_AUTOMATABLE, "cutoff", "filter", 20, 20000, 1200 },
    { PARAM_RESONANCE, UNIT_PARAM_IS_AUTOMATABLE, "resonance", "filter", 0, 100, 30 },
    { PARAM_ENV_AMOUNT, UNIT_PARAM_IS_AUTOMATABLE, "envamount", "filter", 0, 6, 3 },
    { PARAM_ATTACK, UNIT_PARAM_IS_AUTOMATABLE, "attack", "envelope", 1, 5000, 5 },
    { PARAM_DECAY, UNIT_PARAM_IS_AUTOMATABLE, "decay", "envelope", 1, 5000, 300 },
    { PARAM_SUSTAIN, UNIT_PARAM_IS_AUTOMATABLE, "sustain", "envelope", 0, 100, 60 },
    { PARAM_RELEASE, UNIT_PARAM_IS_AUTOMATABLE, "release", "envelope", 1, 10000, 400 },
    { PARAM_VOLUME, UNIT_PARAM_IS_AUTOMATABLE, "volume", "output", -60, 6, 0 },
};
#define NUM_PARAMETERS (sizeof(parameters) / sizeof(parameters[0]))

enum Stage { OFF, ATTACK, DECAY, SUSTAIN, RELEASE };

struct Voice {
    int note;                   // MIDI note, -1 when free
    float velocity;             // 0..1
    float phase, increment;     // oscillator, cycles per sample
    enum Stage stage;
    float level;                // envelope, 0..1
    float ic1, ic2;             // filter state
    uint32_t age;               // for stealing the oldest voice
};

struct Instance {
    int active;
    float values[NUM_PARAMETERS + 1];   // by parameter id
    float gain;                         // ramped towards the volume
    struct Voice voices[VOICES];
    uint32_t clock;
};

static struct Instance instances[MAX_INSTANCES];
static const UnitHostApi * api;

static float sampleRateOf(const UnitProcessHost * host) {
    float rate = host ? host->timeInfo.sampleRate : 0;
    return rate >= 8000 && rate <= 384000 ? rate : 48000.0f;
}

// --- Voices ---------------------------------------------------------------------------------

static void noteOn(struct Instance * inst, int note, int velocity, float sampleRate) {
    struct Voice * v = 0;
    for (int i = 0; i < VOICES && !v; i++) if (inst->voices[i].note == note) v = &inst->voices[i];    // retrigger
    for (int i = 0; i < VOICES && !v; i++) if (inst->voices[i].stage == OFF) v = &inst->voices[i];
    if (!v) {                   // steal the oldest
        v = &inst->voices[0];
        for (int i = 1; i < VOICES; i++) if (inst->voices[i].age < v->age) v = &inst->voices[i];
    }
    if (v->stage == OFF) {
        v->phase = 0;
        v->ic1 = v->ic2 = 0;
        v->level = 0;
    }
    v->note = note;
    v->velocity = velocity / 127.0f;
    v->increment = 440.0f * powf(2.0f, (note - 69) / 12.0f) / sampleRate;
    v->stage = ATTACK;
    v->age = ++inst->clock;
}

static void noteOff(struct Instance * inst, int note) {
    for (int i = 0; i < VOICES; i++) {
        struct Voice * v = &inst->voices[i];
        if (v->note == note && v->stage != OFF && v->stage != RELEASE) v->stage = RELEASE;
    }
}

// MIDI routed to the unit ([midiroutes]): notes on any channel, and "all notes off"
static void midi(struct Instance * inst, const UnitProcessHost * host, float sampleRate) {
    for (size_t i = 0; host && i < host->midiInCount; i++) {
        UnitMidiPacket p = host->midiIn[i];
        int cin = p.header & 0x0F;
        if (cin == UNIT_MIDI_CIN_NOTE_ON && p.midi2 > 0) noteOn(inst, p.midi1, p.midi2, sampleRate);
        else if (cin == UNIT_MIDI_CIN_NOTE_OFF || (cin == UNIT_MIDI_CIN_NOTE_ON && p.midi2 == 0)) noteOff(inst, p.midi1);
        else if (cin == UNIT_MIDI_CIN_CONTROL_CHANGE && p.midi1 == 123) {
            for (int v = 0; v < VOICES; v++) if (inst->voices[v].stage != OFF) inst->voices[v].stage = RELEASE;
        }
    }
}

// Band-limited saw and square: naive waveforms with polyBLEP corrections at the jumps
static float polyBlep(float t, float dt) {
    if (t < dt) { t /= dt; return t + t - t * t - 1.0f; }
    if (t > 1.0f - dt) { t = (t - 1.0f) / dt; return t * t + t + t + 1.0f; }
    return 0.0f;
}

static float oscillator(int wave, float phase, float dt) {
    switch (wave) {
    case 0: return 2.0f * phase - 1.0f - polyBlep(phase, dt);
    case 1: {
        float p2 = phase + 0.5f;
        if (p2 >= 1.0f) p2 -= 1.0f;
        return (phase < 0.5f ? 1.0f : -1.0f) + polyBlep(phase, dt) - polyBlep(p2, dt);
    }
    case 2: return 1.0f - 4.0f * fabsf(phase - 0.5f);
    default: return sinf(2.0f * PI_F * phase);
    }
}

// --- Processing -----------------------------------------------------------------------------

static void process(void * instance, UnitProcessHost * host,
                    size_t nrInChannels, float ** inSamples,
                    size_t nrOutChannels, float ** outSamples,
                    size_t frameCount,
                    const UnitParamEvent * paramEvents, size_t paramEventCount) {
    (void)nrInChannels, (void)inSamples;
    struct Instance * inst = instance;
    if (!inst || nrOutChannels < 2 || frameCount == 0) return;
    for (size_t i = 0; i < paramEventCount; i++) {
        uint32_t id = paramEvents[i].id;
        if (id >= 1 && id <= NUM_PARAMETERS) inst->values[id] = (float)paramEvents[i].value;
    }
    float sampleRate = sampleRateOf(host);
    midi(inst, host, sampleRate);

    const float * p = inst->values;
    int wave = (int)(p[PARAM_WAVE] + 0.5f);
    wave = wave < 0 ? 0 : wave >= NUM_WAVES ? NUM_WAVES - 1 : wave;
    // Envelope rates per sample: linear attack, exponential decay and release
    float attackStep = 1000.0f / (p[PARAM_ATTACK] * sampleRate);
    float decayK = 1.0f - expf(-1000.0f / (p[PARAM_DECAY] * sampleRate / 4.0f));
    float releaseK = 1.0f - expf(-1000.0f / (p[PARAM_RELEASE] * sampleRate / 4.0f));
    float sustain = p[PARAM_SUSTAIN] * 0.01f;
    // Filter damping: resonance 0..100 % is k = 2 (none) down to 0.1 (close to ringing)
    float k = 2.0f - 1.9f * p[PARAM_RESONANCE] * 0.01f;
    float target = powf(10.0f, p[PARAM_VOLUME] / 20.0f) * 0.25f;    // headroom for 8 voices
    float ramp = 1.0f - expf(-1000.0f / (RAMP_MS * sampleRate));

    float * left = outSamples[0], * right = outSamples[1];
    for (size_t i = 0; i < frameCount; i++) left[i] = 0;

    for (int n = 0; n < VOICES; n++) {
        struct Voice * v = &inst->voices[n];
        if (v->stage == OFF) continue;
        // The cutoff once a block: the envelope opens it by up to envamount octaves
        float cutoff = p[PARAM_CUTOFF] * powf(2.0f, p[PARAM_ENV_AMOUNT] * v->level);
        float limit = sampleRate * 0.45f;
        float g = tanf(PI_F * (cutoff < limit ? cutoff : limit) / sampleRate);
        float a1 = 1.0f / (1.0f + g * (g + k)), a2 = g * a1, a3 = g * a2;
        for (size_t i = 0; i < frameCount; i++) {
            switch (v->stage) {
            case ATTACK:
                v->level += attackStep;
                if (v->level >= 1.0f) { v->level = 1.0f; v->stage = DECAY; }
                break;
            case DECAY:
                v->level += decayK * (sustain - v->level);
                if (v->level - sustain < 1e-4f) v->stage = SUSTAIN;
                break;
            case SUSTAIN:
                v->level = sustain;
                break;
            case RELEASE:
                v->level -= releaseK * v->level;
                if (v->level < 1e-4f) { v->level = 0; v->stage = OFF; }
                break;
            case OFF:
                break;
            }
            float x = oscillator(wave, v->phase, v->increment);
            v->phase += v->increment;
            if (v->phase >= 1.0f) v->phase -= 1.0f;
            // State-variable low-pass (trapezoidal), stable at every cutoff
            float v3 = x - v->ic2;
            float v1 = a1 * v->ic1 + a2 * v3;
            float v2 = v->ic2 + a2 * v->ic1 + a3 * v3;
            v->ic1 = 2.0f * v1 - v->ic1;
            v->ic2 = 2.0f * v2 - v->ic2;
            left[i] += v2 * v->level * v->velocity;
            if (v->stage == OFF) break;
        }
        if (v->stage == OFF) v->note = -1;
        // No denormals in the filter's memory after a long release
        if (fabsf(v->ic1) < 1e-20f) v->ic1 = 0;
        if (fabsf(v->ic2) < 1e-20f) v->ic2 = 0;
    }
    for (size_t i = 0; i < frameCount; i++) {
        inst->gain += ramp * (target - inst->gain);
        left[i] *= inst->gain;
        right[i] = left[i];
    }
}

// --- The plugin -----------------------------------------------------------------------------

static void * createInstance(void) {
    for (int i = 0; i < MAX_INSTANCES; i++) {
        struct Instance * inst = &instances[i];
        if (inst->active) continue;
        *inst = (struct Instance){ .active = 1 };
        for (uint32_t p = 0; p < NUM_PARAMETERS; p++) inst->values[parameters[p].id] = (float)parameters[p].defaultValue;
        for (int v = 0; v < VOICES; v++) inst->voices[v].note = -1;
        return inst;
    }
    api->log("Synth: no free instances (max %d)", MAX_INSTANCES);
    return 0;
}

static void releaseInstance(void * instance) { ((struct Instance *)instance)->active = 0; }

static uint32_t getNumInputs(void) { return 0; }      // an instrument: no audio in
static uint32_t getNumOutputs(void) { return 2; }
static uint32_t getParamCount(void) { return NUM_PARAMETERS; }

static int getParamInfo(uint32_t index, UnitParamInfo * info) {
    if (index >= NUM_PARAMETERS) return 0;
    *info = parameters[index];
    return 1;
}

static int getParamValue(void * instance, uint32_t id, double * value) {
    if (id < 1 || id > NUM_PARAMETERS) return 0;
    *value = ((struct Instance *)instance)->values[id];
    return 1;
}

// A value as people read it: "1.20 kHz", "300 ms", "60 %", "-6.0 dB", "saw". Units have no
// printf, so the numbers are written by hand.
static uint32_t put(char * text, uint32_t at, uint32_t size, const char * s) {
    while (*s && at + 1 < size) text[at++] = *s++;
    text[at] = 0;
    return at;
}

static uint32_t number(char * text, uint32_t at, uint32_t size, float value, int decimals) {
    char digits[24];
    int n = 0;
    if (value < 0) { at = put(text, at, size, "-"); value = -value; }
    long scaled = (long)(value * (decimals == 2 ? 100.0f : decimals == 1 ? 10.0f : 1.0f) + 0.5f);
    do { digits[n++] = (char)('0' + scaled % 10); scaled /= 10; } while (scaled || n <= decimals);
    for (int i = n - 1; i >= 0; i--) {
        char c[2] = { digits[i], 0 };
        at = put(text, at, size, c);
        if (i == decimals && decimals) at = put(text, at, size, ".");
    }
    return at;
}

static int paramValueToText(uint32_t id, double value, char * text, uint32_t size) {
    if (size < 2) return 0;
    float v = (float)value;
    uint32_t at = 0;
    switch (id) {
    case PARAM_WAVE: {
        int w = (int)(v + 0.5f);
        put(text, 0, size, waveNames[w < 0 ? 0 : w >= NUM_WAVES ? NUM_WAVES - 1 : w]);
        return 1;
    }
    case PARAM_CUTOFF:
        if (v >= 1000) { at = number(text, at, size, v / 1000, v >= 10000 ? 1 : 2); put(text, at, size, " kHz"); }
        else { at = number(text, at, size, v, 0); put(text, at, size, " Hz"); }
        return 1;
    case PARAM_ATTACK: case PARAM_DECAY: case PARAM_RELEASE:
        if (v >= 1000) { at = number(text, at, size, v / 1000, 2); put(text, at, size, " s"); }
        else { at = number(text, at, size, v, 0); put(text, at, size, " ms"); }
        return 1;
    case PARAM_RESONANCE: case PARAM_SUSTAIN:
        at = number(text, at, size, v, 0); put(text, at, size, " %");
        return 1;
    case PARAM_ENV_AMOUNT:
        at = number(text, at, size, v, 1); put(text, at, size, " oct");
        return 1;
    case PARAM_VOLUME:
        at = number(text, at, size, v, 1); put(text, at, size, " dB");
        return 1;
    }
    return 0;
}

static const UnitPlugin plugin = {
    .size = sizeof(UnitPlugin),
    .name = "Synth",
    // What it is, everywhere: a reverse domain name of yours (unit_abi.h). Without one, no other
    // plugin called Synth can be loaded next to it.
    .id = "com.example.synth",
    .vendor = "metalhead",
    .version = "1.0",
    .description = "Polyphonic synthesizer: four waveforms, resonant low-pass, envelopes",
    .createInstance = createInstance,
    .releaseInstance = releaseInstance,
    .getNumInputs = getNumInputs,
    .getNumOutputs = getNumOutputs,
    .getParamCount = getParamCount,
    .getParamInfo = getParamInfo,
    .getParamValue = getParamValue,
    .paramValueToText = paramValueToText,
    .paramTextToValue = 0,
    .process = process,
};

const UnitPlugin * synth_plugin(const UnitHostApi * hostApi) {
    api = hostApi;
    return &plugin;
}
