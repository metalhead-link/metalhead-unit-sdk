/*
 * Sampler — sixteen pads playing kits of samples from the SD card or USB sticks, the kit chosen
 * by a parameter, any sound any length (Raspberry Pi 4 and 5).
 *
 * Every folder in /samples/sampler is a kit, named after the folder; so is every folder in
 * /samples/sampler on a USB stick ("1:/samples/sampler/..."). Kits are in that order: the SD
 * card's by name, then the first stick's, and so on. A kit's WAV files are its pads: a file named
 * with a pad number first ("01 Kick.wav", "16-crash.wav") goes to that pad, the others fill the
 * pads left over in name order. So a folder of samples copied from a computer is a kit as it
 * is, and the faceplate (faceplates/Sampler.html) uploads folders and files from the computer,
 * converted to 48 kHz WAV, onto the card or a stick, and makes, renames and empties kits.
 *
 *   /samples/sampler/808/01 Kick.wav       -> kit 0 "808", pad1
 *   /samples/sampler/Acoustic/kick.wav     -> kit 1 "Acoustic", pad1 (the first by name)
 *   1:/samples/sampler/Strings/01 C2.wav   -> kit 2 "Strings (USB 1)", pad1
 *
 * Switching kits is instant, whatever their size: the first 200 ms of every sound of every kit
 * is in memory, and a sound plays from there at once while the rest is streamed from its drive
 * (unit_abi.h's streams), so sounds can be minutes long. Sounds of a second or less are in
 * memory whole. Streamed are 48 kHz 16-bit PCM WAVs (what the faceplate uploads); other WAVs
 * (8/24/32-bit, float, other rates) are resampled into memory whole, up to 20 seconds.
 *
 * Parameters: pad1 .. pad16 (triggers; the value is the velocity), kit (0 .. 127, its text the
 * kit's name, which a text sets too: `paramset sampler:kit 808`) and volume. The pads keep their
 * names whatever the kit, so one [midimap] serves every kit; a controller's CC (0..127) picks the
 * kit of that number. Sounds still ringing go on when the kit changes.
 *
 *   [units]
 *   smp Sampler
 *   [audioroutes]
 *   smp:1 .Scarlett_2i2_USB:1 1.0
 *   smp:2 .Scarlett_2i2_USB:2 1.0
 *   [midimap]
 *   .nanoKONTROL2:cc16 smp:kit
 *   .nanoKONTROL2:cc0 smp:volume
 *   [presets]
 *   verse smp:kit=0
 *   chorus smp:kit=4
 *   [midiroutes]
 *   .MPD218 smp                 (notes 36..51 play pads 1..16, program change N picks kit N)
 *
 * Changes to the folders, from the faceplate or a stick coming and going, are loaded while the
 * unit plays (filesChanged): a block of audio sees the old kits or the new, never half of them.
 * Without any kit the unit plays a built-in synthesised one, as Drums does. Up to 16 sounds play
 * at once (the oldest is cut); streams are shared by all units (16 or so), and a sound that
 * finds none plays its first 200 ms and fades.
 *
 * The Raspberry Pi only: the BeagleBone Black's firmware has no streams, and its build leaves
 * the plugin out. Elsewhere (a computer's tests, the store's WebAssembly demo) sounds are loaded
 * whole, up to 20 seconds.
 */
#include <unit_abi.h>

#define FOLDER              "/samples/sampler"
#define VOLUMES             5               // the SD card, USB sticks 1..4
#define SAMPLE_RATE         48000
#define PADS                16
#define MAX_KITS            128
#define MAX_SECONDS         20              // a sound loaded whole (not streamed), at most
#define HEAD_FRAMES         (SAMPLE_RATE / 5)       // in memory of a streamed sound: 200 ms
#define WHOLE_FRAMES        SAMPLE_RATE     // a sound this long or shorter is in memory whole
#define FADE_FRAMES         (SAMPLE_RATE / 200)     // a head that has no stream fades out: 5 ms
#define MAX_MEMORY          (128u << 20)    // bytes of samples in all, the reusable ones included
#define MAX_INSTANCES       4
#define MAX_VOICES          16
#define MAX_SOUNDS          (MAX_KITS * PADS + 64)  // kits' sounds, and those let go of being reused
#define PATH_LENGTH         192
#define KIT_NAME_LENGTH     64
#define SOUND_NAME_LENGTH   40
#define FIRST_NOTE          36              // MIDI note of pad1 (GM kick, the usual pad controller layout)
#define PI                  3.14159265F

// A sound: 16-bit samples at 48 kHz, interleaved when stereo; in memory whole, or its first
// HEAD_FRAMES with the rest streamed from `file`. Never changed once a kit set holds it, but
// for `file` (opened again when a kit is read again: process() reads it when a sound starts);
// when no kit set holds it, it is retired, and its memory reused once process() has let go
// of it (Instance.seenSounds).
struct Sound {
    const int16_t * data;
    uint32_t frames;                    // in memory
    uint32_t totalFrames;               // all of it; more than frames: the rest streams
    uint32_t tailOffset;                // the file's byte where the streamed part starts
    volatile int32_t file;              // the stream file id, -1 for none
    uint8_t channels;                   // 1 or 2
    uint8_t used;                       // in soundPool: 0 = free slot
    float gainLeft, gainRight;
    uint32_t capacity;                  // bytes at data
    uint32_t key;                       // what it was loaded from (fileKey), 0 = built in
    uint32_t retiredAt;                 // the generation that dropped it, 0 while a kit has it
    char name[SOUND_NAME_LENGTH];       // the file it came from, for the log
};

struct Kit {
    char name[KIT_NAME_LENGTH];         // the folder's
    uint8_t volume;                     // 0 the SD card, 1.. a USB stick
    struct Sound * pads[PADS];          // NULL: an empty pad
};

// What process() plays: all kits, replaced as a whole (one pointer) when files change.
struct KitSet {
    uint32_t generation;
    int count;
    struct Kit kits[MAX_KITS];
};

static const UnitHostApi * api;
static int streams;                     // the firmware streams (and this isn't the BBB)
static struct Sound * soundPool;        // MAX_SOUNDS, from the unit heap (the unit pool is small)
static struct KitSet * current;         // read by process() (__atomic loads), written last
static uint32_t generation = 1;
static uint32_t memoryUsed;

static void copyString(char * dest, const char * src, size_t maxLength) {
    size_t i = 0;
    for (; src[i] && i + 1 < maxLength; i++) {
        dest[i] = src[i];
    }
    if (maxLength) {
        dest[i] = 0;
    }
}

static int stringsEqual(const char * a, const char * b) {
    while (*a && *a == *b) {
        a++;
        b++;
    }
    return *a == *b;
}

static int compareStrings(const char * a, const char * b) {
    while (*a && *a == *b) {
        a++;
        b++;
    }
    return (uint8_t)*a - (uint8_t)*b;
}

static char lowerCase(char c) {
    return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c;
}

// Case-insensitive, as people compare kit names
static int namesEqual(const char * a, const char * b) {
    while (*a && lowerCase(*a) == lowerCase(*b)) {
        a++;
        b++;
    }
    return lowerCase(*a) == lowerCase(*b);
}

static size_t stringLength(const char * s) {
    size_t n = 0;
    while (s[n]) {
        n++;
    }
    return n;
}

static void zero(void * p, size_t n) {
    uint8_t * b = p;
    for (size_t i = 0; i < n; i++) {
        b[i] = 0;
    }
}

// =============================================================================================
// The built-in kit's sounds (Drums'), played when there are no kits
// =============================================================================================

enum KitSound {
    KICK, SNARE, RIM, CLAP, CLOSED_HAT, OPEN_HAT, LOW_TOM, MID_TOM, HIGH_TOM, COWBELL, CRASH,
    NUM_KIT_SOUNDS
};

static const struct {
    const char * name;
    float seconds;          // rendered length
    float level;            // mix balance
    float panLeft, panRight;// constant-power pan gains
    int chokeGroup;
} kitInfo[NUM_KIT_SOUNDS] = {
    [KICK]       = { "kick",      0.50F, 1.00F, 0.707F, 0.707F, 0 },
    [SNARE]      = { "snare",     0.35F, 0.80F, 0.707F, 0.707F, 0 },
    [RIM]        = { "rim",       0.08F, 0.50F, 0.809F, 0.588F, 0 },
    [CLAP]       = { "clap",      0.45F, 0.70F, 0.649F, 0.760F, 0 },
    [CLOSED_HAT] = { "closedhat", 0.12F, 0.45F, 0.523F, 0.852F, 1 },
    [OPEN_HAT]   = { "openhat",   0.60F, 0.45F, 0.523F, 0.852F, 1 },
    [LOW_TOM]    = { "lowtom",    0.60F, 0.80F, 0.891F, 0.454F, 0 },
    [MID_TOM]    = { "midtom",    0.50F, 0.80F, 0.707F, 0.707F, 0 },
    [HIGH_TOM]   = { "hightom",   0.45F, 0.80F, 0.454F, 0.891F, 0 },
    [COWBELL]    = { "cowbell",   0.40F, 0.45F, 0.852F, 0.523F, 0 },
    [CRASH]      = { "crash",     1.50F, 0.50F, 0.490F, 0.872F, 0 },
};

// --- Synthesis helpers (no libm in units) ---------------------------------------------------

// sin(2*pi*turns) for turns in [0, 1), max error about 0.001
static float sinTurns(float turns) {
    float t = turns < 0.5F ? turns : turns - 1.0F;          // [-0.5, 0.5)
    float x = 2.0F * PI * t;
    float y = (4.0F / PI) * x - (4.0F / (PI * PI)) * x * (x < 0 ? -x : x);
    return 0.225F * (y * (y < 0 ? -y : y) - y) + y;
}

static float advance(float * phase, float hz) {
    *phase += hz / SAMPLE_RATE;
    if (*phase >= 1.0F) {
        *phase -= 1.0F;
    }
    return *phase;
}

// Per-sample factor for an exponential decay with time constant tau (seconds).
static float decay(float tau) {
    return 1.0F - 1.0F / (tau * SAMPLE_RATE);
}

static float onePoleCoefficient(float hz) {
    float w = 2.0F * PI * hz / SAMPLE_RATE;
    return w / (1.0F + w);
}

struct Filter {
    float low, band;
};

// Chamberlin state-variable bandpass; fine up to ~6 kHz at 48 kHz.
static float bandpass(struct Filter * f, float x, float hz, float damping) {
    float k = 2.0F * sinTurns(hz / (2.0F * SAMPLE_RATE));
    f->low += k * f->band;
    float high = x - f->low - damping * f->band;
    f->band += k * high;
    return f->band;
}

struct Synth {
    uint32_t rng;
    float phase[6];
    float env, env2, pitchEnv;
    float lp1, lp2, lp3;
    struct Filter bp;
};

static float noise(struct Synth * s) {
    s->rng ^= s->rng << 13;
    s->rng ^= s->rng >> 17;
    s->rng ^= s->rng << 5;
    return (float)(int32_t)s->rng * (1.0F / 2147483648.0F);
}

static float square(float phase) {
    return phase < 0.5F ? 1.0F : -1.0F;
}

// The TR-808 "metal" source: six detuned square waves.
static float metal(struct Synth * s, float scale) {
    static const float hz[6] = { 205.3F, 304.4F, 369.6F, 522.7F, 540.0F, 800.0F };
    float sum = 0;
    for (int i = 0; i < 6; i++) {
        sum += square(advance(&s->phase[i], hz[i] * scale));
    }
    return sum * (1.0F / 6.0F);
}

// Two cascaded one-pole highpasses (state in lp1/lp2).
static float highpass2(struct Synth * s, float x, float hz) {
    float a = onePoleCoefficient(hz);
    s->lp1 += a * (x - s->lp1);
    x -= s->lp1;
    s->lp2 += a * (x - s->lp2);
    return x - s->lp2;
}

static float tom(struct Synth * s, float hz, float tau, uint32_t i) {
    if (i == 0) { s->env = 1; s->pitchEnv = 1; s->env2 = 1; }
    s->pitchEnv *= decay(0.08F);
    s->env *= decay(tau);
    s->env2 *= decay(0.003F);
    return sinTurns(advance(&s->phase[0], hz * (1.0F + 0.4F * s->pitchEnv))) * s->env + noise(s) * s->env2 * 0.2F;
}

// One sample of a sound; i counts samples from the start.
static float synthesize(enum KitSound sound, struct Synth * s, uint32_t i) {
    float t = (float)i / SAMPLE_RATE;
    switch (sound) {
    case KICK: {
        if (i == 0) { s->env = 1; s->pitchEnv = 1; s->env2 = 1; }
        s->pitchEnv *= decay(0.04F);
        s->env *= decay(0.16F);
        s->env2 *= decay(0.002F);
        float body = sinTurns(advance(&s->phase[0], 45.0F + 110.0F * s->pitchEnv)) * s->env;
        s->lp1 += onePoleCoefficient(4000) * (noise(s) - s->lp1);
        float x = 1.6F * (body + 0.3F * s->lp1 * s->env2);
        return x / (1.0F + (x < 0 ? -x : x));               // soft saturation
    }
    case SNARE: {
        if (i == 0) { s->env = 1; s->env2 = 1; }
        s->env *= decay(0.045F);
        s->env2 *= decay(0.075F);
        float tone = 0.5F * sinTurns(advance(&s->phase[0], 185)) + 0.3F * sinTurns(advance(&s->phase[1], 330));
        float rattle = bandpass(&s->bp, noise(s), 3000, 0.7F) + 0.3F * highpass2(s, noise(s), 5000);
        return 0.6F * tone * s->env + rattle * s->env2;
    }
    case RIM: {
        if (i == 0) { s->env = 1; s->env2 = 1; s->pitchEnv = 1; }
        s->env *= decay(0.006F);
        s->env2 *= decay(0.010F);
        s->pitchEnv *= decay(0.004F);
        return 0.6F * sinTurns(advance(&s->phase[0], 1700)) * s->env +
               0.4F * sinTurns(advance(&s->phase[1], 500)) * s->env2 +
               0.5F * bandpass(&s->bp, noise(s), 3000, 0.5F) * s->pitchEnv;
    }
    case CLAP: {
        // Three short bursts 11 ms apart, then the reverberant tail.
        static const float burstTimes[] = { 0.0F, 0.011F, 0.022F, 0.033F };
        for (int b = 0; b < 4; b++) {
            if (i == (uint32_t)(burstTimes[b] * SAMPLE_RATE)) {
                s->env = 1;
            }
        }
        s->env *= t < 0.033F ? decay(0.004F) : decay(0.09F);
        return 1.5F * bandpass(&s->bp, noise(s), 1200, 0.5F) * s->env;
    }
    case CLOSED_HAT:
    case OPEN_HAT: {
        if (i == 0) { s->env = 1; }
        s->env *= decay(sound == CLOSED_HAT ? 0.012F : 0.13F);
        float x = highpass2(s, 0.8F * metal(s, 1.0F) + 0.3F * noise(s), 7000);
        s->lp3 += onePoleCoefficient(14000) * (x - s->lp3);
        return 2.0F * s->lp3 * s->env;
    }
    case LOW_TOM:
        return tom(s, 80, 0.18F, i);
    case MID_TOM:
        return tom(s, 120, 0.15F, i);
    case HIGH_TOM:
        return tom(s, 170, 0.13F, i);
    case COWBELL: {
        if (i == 0) { s->env = 1; s->env2 = 1; }
        s->env *= decay(0.012F);
        s->env2 *= decay(0.13F);
        float x = 0.5F * (square(advance(&s->phase[0], 540)) + square(advance(&s->phase[1], 800)));
        return 2.0F * bandpass(&s->bp, x, 2640, 0.6F) * (0.6F * s->env + 0.4F * s->env2);
    }
    case CRASH: {
        if (i == 0) { s->env = 1; }
        s->env *= decay(0.45F);
        float x = highpass2(s, 0.6F * metal(s, 1.5F) + 0.6F * noise(s), 5000);
        return 1.5F * x * s->env;
    }
    default:
        return 0;
    }
}

// Render a sound twice: first to find its peak, then normalised into 16-bit samples.
static void renderSound(enum KitSound sound, int16_t * out, uint32_t length) {
    struct Synth s;
    float peak = 0;
    for (int pass = 0; pass < 2; pass++) {
        s = (struct Synth) { .rng = 0x9E3779B9u + sound };
        float scale = peak > 0 ? 0.9F * 32767.0F / peak : 0;
        for (uint32_t i = 0; i < length; i++) {
            float x = synthesize(sound, &s, i);
            if (pass == 0) {
                float a = x < 0 ? -x : x;
                if (a > peak) {
                    peak = a;
                }
            } else {
                // Fade out the last 5 ms so truncated tails don't click.
                uint32_t remaining = length - i;
                if (remaining < SAMPLE_RATE / 200) {
                    x *= (float)remaining / (SAMPLE_RATE / 200);
                }
                out[i] = (int16_t)(x * scale);
            }
        }
    }
}
// =============================================================================================
// WAV files
// =============================================================================================

#define WAVE_FORMAT_PCM         1
#define WAVE_FORMAT_IEEE_FLOAT  3
#define WAVE_FORMAT_EXTENSIBLE  0xFFFE

struct Wav {
    uint16_t format;
    uint16_t channels;
    uint32_t sampleRate;
    uint16_t bitsPerSample;
    uint16_t blockAlign;
    uint32_t dataOffset;
    uint32_t frames;
};

static uint16_t le16(const uint8_t * p) { return p[0] | p[1] << 8; }
static uint32_t le32(const uint8_t * p) { return p[0] | p[1] << 8 | p[2] << 16 | (uint32_t)p[3] << 24; }

static int fourcc(const uint8_t * p, const char * id) {
    return p[0] == id[0] && p[1] == id[1] && p[2] == id[2] && p[3] == id[3];
}

// Walk the RIFF chunks for "fmt " and "data". Returns an error message or 0.
static const char * parseWav(const char * path, int32_t fileSize, struct Wav * wav) {
    uint8_t buf[40];
    if (fileSize < 44 || api->readFile(path, 0, buf, 12) != 12 || !fourcc(buf, "RIFF") || !fourcc(buf + 8, "WAVE")) {
        return "not a WAV file";
    }
    int haveFormat = 0;
    uint32_t offset = 12;
    while (offset + 8 <= (uint32_t)fileSize) {
        if (api->readFile(path, offset, buf, 8) != 8) {
            return "read error";
        }
        uint32_t size = le32(buf + 4);
        if (fourcc(buf, "fmt ")) {
            uint32_t n = size < sizeof(buf) ? size : sizeof(buf);
            if (n < 16 || api->readFile(path, offset + 8, buf, n) != (int32_t)n) {
                return "bad fmt chunk";
            }
            wav->format = le16(buf);
            wav->channels = le16(buf + 2);
            wav->sampleRate = le32(buf + 4);
            wav->blockAlign = le16(buf + 12);
            wav->bitsPerSample = le16(buf + 14);
            if (wav->format == WAVE_FORMAT_EXTENSIBLE && n >= 26) {
                wav->format = le16(buf + 24);       // first two bytes of the SubFormat GUID
            }
            haveFormat = 1;
        } else if (fourcc(buf, "data")) {
            if (!haveFormat) {
                return "data before fmt";
            }
            wav->dataOffset = offset + 8;
            uint32_t available = (uint32_t)fileSize - wav->dataOffset;
            if (size > available) {
                size = available;                   // truncated file, or size left at 0xFFFFFFFF
            }
            if (wav->blockAlign == 0) {
                return "bad block size";
            }
            wav->frames = size / wav->blockAlign;
            break;
        }
        offset += 8 + size + (size & 1);           // chunks are padded to even sizes
    }
    if (!wav->dataOffset) {
        return "no audio data";
    }
    int bits = wav->bitsPerSample;
    if (!((wav->format == WAVE_FORMAT_PCM && (bits == 8 || bits == 16 || bits == 24 || bits == 32)) ||
          (wav->format == WAVE_FORMAT_IEEE_FLOAT && bits == 32))) {
        return "unsupported sample format (use PCM or 32-bit float)";
    }
    if (wav->channels < 1 || wav->blockAlign != wav->channels * bits / 8) {
        return "bad channel layout";
    }
    if (wav->sampleRate < 4000 || wav->sampleRate > 384000) {
        return "unsupported sample rate";
    }
    if (wav->frames == 0) {
        return "empty";
    }
    return 0;
}

// Sequential reader with a small buffer; frames are read in increasing order.
#define READ_BUFFER_SIZE 8192
static uint8_t readBuffer[READ_BUFFER_SIZE];

struct FrameReader {
    const char * path;
    const struct Wav * wav;
    uint32_t first, count;              // frames currently in readBuffer
};

static float decodeSample(const struct Wav * wav, const uint8_t * p) {
    switch (wav->bitsPerSample) {
    case 8:  return ((int)p[0] - 128) * (1.0F / 128.0F);
    case 16: return (int16_t)le16(p) * (1.0F / 32768.0F);
    case 24: return (int32_t)((uint32_t)p[0] << 8 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 24) * (1.0F / 2147483648.0F);
    default:
        if (wav->format == WAVE_FORMAT_IEEE_FLOAT) {
            union { uint32_t u; float f; } v = { .u = le32(p) };
            return v.f;
        }
        return (int32_t)le32(p) * (1.0F / 2147483648.0F);
    }
}

// Left and right of frame `index` (mono files give the same value twice).
static int readFrame(struct FrameReader * r, uint32_t index, float * left, float * right) {
    if (index >= r->wav->frames) {
        index = r->wav->frames - 1;
    }
    if (index < r->first || index >= r->first + r->count) {
        uint32_t perBuffer = READ_BUFFER_SIZE / r->wav->blockAlign;
        uint32_t count = r->wav->frames - index < perBuffer ? r->wav->frames - index : perBuffer;
        int32_t got = api->readFile(r->path, r->wav->dataOffset + index * r->wav->blockAlign, readBuffer, count * r->wav->blockAlign);
        if (got < (int32_t)r->wav->blockAlign) {
            return 0;
        }
        r->first = index;
        r->count = got / r->wav->blockAlign;
    }
    const uint8_t * frame = readBuffer + (index - r->first) * r->wav->blockAlign;
    *left = decodeSample(r->wav, frame);
    *right = r->wav->channels > 1 ? decodeSample(r->wav, frame + r->wav->bitsPerSample / 8) : *left;
    return 1;
}

static int16_t toInt16(float x) {
    x *= 32768.0F;
    return x >= 32767.0F ? 32767 : x <= -32768.0F ? -32768 : (int16_t)x;
}

// =============================================================================================
// Sound memory: allocations are never given back, so sounds no kit holds any more are reused
// =============================================================================================

struct Voice {
    int active;
    const struct Sound * sound;
    uint32_t position;          // frames played
    uint32_t end;               // where it ends: totalFrames, or frames if it got no stream
    uint32_t age;               // trigger order, for stealing the oldest voice
    float gain;
    int32_t stream;             // -1: none
    uint8_t carry[4];           // the stream's bytes of a frame not whole yet
    uint8_t carried;
};

struct Instance {
    int active;
    struct Voice voices[MAX_VOICES];
    uint32_t triggerCount;
    float volume;
    int32_t kit;
    // What process() let go of (written at the end of each block, read by the main loop): the
    // generation of the kit set it last played, and the newest generation at which no voice
    // was still playing a retired sound.
    uint32_t seenSet;
    uint32_t seenSounds;
};

static struct Instance instances[MAX_INSTANCES];

// The oldest generation some running instance may still be using (sets or sounds)
static uint32_t acked(int sounds) {
    uint32_t oldest = generation;
    for (int i = 0; i < MAX_INSTANCES; i++) {
        if (__atomic_load_n(&instances[i].active, __ATOMIC_ACQUIRE)) {
            uint32_t seen = __atomic_load_n(sounds ? &instances[i].seenSounds : &instances[i].seenSet, __ATOMIC_ACQUIRE);
            if (seen < oldest) {
                oldest = seen;
            }
        }
    }
    return oldest;
}

// Retired sounds process() is done with become free slots, their memory kept for reuse and
// their files closed.
static void reclaim(void) {
    uint32_t done = acked(1);
    for (int i = 0; i < MAX_SOUNDS; i++) {
        struct Sound * s = &soundPool[i];
        if (s->used && s->retiredAt && s->retiredAt <= done) {
            if (s->file >= 0) {
                api->streamFileClose(s->file);
                s->file = -1;
            }
            s->used = 0;
        }
    }
}

// A sound with room for `bytes` of samples: a free one whose memory is big enough (the
// smallest such), else a new allocation. NULL when the pool or the memory is used up.
static struct Sound * newSound(uint32_t bytes) {
    reclaim();
    struct Sound * best = 0;
    struct Sound * empty = 0;
    for (int i = 0; i < MAX_SOUNDS; i++) {
        struct Sound * s = &soundPool[i];
        if (s->used) {
            continue;
        }
        if (s->data && s->capacity >= bytes && (!best || s->capacity < best->capacity)) {
            best = s;
        }
        // for a new allocation: rather a slot without memory, else the one with the least
        if (!empty || (empty->data && (!s->data || s->capacity < empty->capacity))) {
            empty = s;
        }
    }
    if (!best) {
        if (!empty || memoryUsed + bytes > MAX_MEMORY) {
            return 0;
        }
        void * data = api->allocate(bytes ? bytes : 8);
        if (!data) {
            return 0;
        }
        memoryUsed += bytes;
        best = empty;
        best->data = data;          // (a smaller block it had is given up)
        best->capacity = bytes;
    }
    const int16_t * data = best->data;
    uint32_t capacity = best->capacity;
    *best = (struct Sound) { .data = data, .capacity = capacity, .used = 1, .gainLeft = 1, .gainRight = 1, .file = -1 };
    return best;
}

// =============================================================================================
// Loading a WAV file
// =============================================================================================

// Whole, resampled to 48 kHz, up to MAX_SECONDS
static struct Sound * loadWhole(const char * path, const struct Wav * wav) {
    int channels = wav->channels > 1 ? 2 : 1;
    // Resample to 48 kHz by linear interpolation, stepping through the source in 32.32 fixed point.
    uint64_t step = ((uint64_t)wav->sampleRate << 32) / SAMPLE_RATE;
    uint64_t frames64 = (((uint64_t)(wav->frames - 1) << 32) / step) + 1;
    uint32_t frames = frames64 > (uint64_t)MAX_SECONDS * SAMPLE_RATE ? MAX_SECONDS * SAMPLE_RATE : (uint32_t)frames64;
    struct Sound * sound = newSound(frames * channels * sizeof(int16_t));
    if (!sound) {
        api->log("Sampler: skipping %s: out of sample memory (%d MB in all)", path, (int)(MAX_MEMORY >> 20));
        return 0;
    }
    int16_t * data = (int16_t *)sound->data;
    struct FrameReader reader = { .path = path, .wav = wav };
    uint64_t position = 0;
    for (uint32_t i = 0; i < frames; i++, position += step) {
        uint32_t index = (uint32_t)(position >> 32);
        float frac = (uint32_t)position * (1.0F / 4294967296.0F);
        float l0, r0, l1 = 0, r1 = 0;
        if (!readFrame(&reader, index, &l0, &r0) || (frac > 0 && !readFrame(&reader, index + 1, &l1, &r1))) {
            sound->used = 0;
            api->log("Sampler: skipping %s: read error", path);
            return 0;
        }
        float l = frac > 0 ? l0 + (l1 - l0) * frac : l0;
        float r = frac > 0 ? r0 + (r1 - r0) * frac : r0;
        if (channels == 2) {
            data[2 * i] = toInt16(l);
            data[2 * i + 1] = toInt16(r);
        } else {
            data[i] = toInt16(l);
        }
    }
    // A few ms of fade at the end, as a sound cut at MAX_SECONDS would click
    if (frames == MAX_SECONDS * SAMPLE_RATE) {
        for (uint32_t i = 0; i < FADE_FRAMES; i++) {
            uint32_t f = frames - 1 - i;
            for (int c = 0; c < channels; c++) {
                data[f * channels + c] = (int16_t)(data[f * channels + c] * (float)i / FADE_FRAMES);
            }
        }
        api->log("Sampler: %s cut to %d s (not a 48 kHz 16-bit WAV, so not streamed)", path, MAX_SECONDS);
    }
    sound->frames = sound->totalFrames = frames;
    sound->channels = channels;
    return sound;
}

// Its head in memory and the rest streamed: a 48 kHz 16-bit PCM WAV of more than a second.
// NULL when it can't be (the caller loads it whole then).
static struct Sound * loadStreamed(const char * path, const struct Wav * wav) {
    int32_t file = api->streamFileOpen(path);
    if (file < 0) {
        return 0;
    }
    uint32_t bytes = HEAD_FRAMES * wav->blockAlign;
    struct Sound * sound = newSound(bytes);
    if (!sound) {
        api->streamFileClose(file);
        api->log("Sampler: skipping %s: out of sample memory (%d MB in all)", path, (int)(MAX_MEMORY >> 20));
        return 0;
    }
    if (api->readFile(path, wav->dataOffset, (void *)sound->data, bytes) != (int32_t)bytes) {
        sound->used = 0;
        api->streamFileClose(file);
        return 0;
    }
    sound->frames = HEAD_FRAMES;
    sound->totalFrames = wav->frames;
    sound->channels = wav->channels;
    sound->tailOffset = wav->dataOffset + bytes;
    sound->file = file;
    return sound;
}

static int streamable(const struct Wav * wav) {
    return streams && wav->format == WAVE_FORMAT_PCM && wav->bitsPerSample == 16 && wav->sampleRate == SAMPLE_RATE &&
           (wav->channels == 1 || wav->channels == 2) && wav->frames > WHOLE_FRAMES;
}

static struct Sound * loadSound(const char * path, int32_t fileSize, const char * name) {
    struct Wav wav = {0};
    const char * error = parseWav(path, fileSize, &wav);
    if (error) {
        api->log("Sampler: skipping %s: %s", path, error);
        return 0;
    }
    struct Sound * sound = streamable(&wav) ? loadStreamed(path, &wav) : 0;
    if (!sound) {
        sound = loadWhole(path, &wav);
    }
    if (sound) {
        copyString(sound->name, name, sizeof(sound->name));
    }
    return sound;
}

// What a file is, to know it again in another kit set without reading it all: its drive, its
// name, its size and its first bytes (FNV-1a). A kit renamed keeps its sounds; a file written
// anew is loaded again (filesChanged names it).
static uint32_t fileKey(const char * path, int volume, const char * name, int32_t size) {
    uint32_t h = 2166136261u;
    h = (h ^ (uint8_t)volume) * 16777619u;
    for (const char * c = name; *c; c++) {
        h = (h ^ (uint8_t)*c) * 16777619u;
    }
    for (int i = 0; i < 4; i++) {
        h = (h ^ (uint8_t)(size >> (8 * i))) * 16777619u;
    }
    int32_t n = api->readFile(path, 0, readBuffer, size < 512 ? (uint32_t)size : 512);
    for (int32_t i = 0; i < n; i++) {
        h = (h ^ readBuffer[i]) * 16777619u;
    }
    return h ? h : 1;
}

// =============================================================================================
// The built-in kit (no kits anywhere)
// =============================================================================================

#define BUILTIN_KEY(k)      (0x5A000000u + (k))

static struct Sound * builtinSound(int k, const struct KitSet * old) {
    if (old) {
        for (int i = 0; i < old->count; i++) {
            for (int p = 0; p < PADS; p++) {
                if (old->kits[i].pads[p] && old->kits[i].pads[p]->key == BUILTIN_KEY(k)) {
                    return old->kits[i].pads[p];
                }
            }
        }
    }
    uint32_t frames = (uint32_t)(kitInfo[k].seconds * SAMPLE_RATE);
    struct Sound * s = newSound(frames * sizeof(int16_t));
    if (!s) {
        return 0;
    }
    renderSound(k, (int16_t *)s->data, frames);
    s->frames = s->totalFrames = frames;
    s->channels = 1;
    s->key = BUILTIN_KEY(k);
    s->gainLeft = kitInfo[k].level * kitInfo[k].panLeft;
    s->gainRight = kitInfo[k].level * kitInfo[k].panRight;
    copyString(s->name, kitInfo[k].name, sizeof(s->name));
    return s;
}

static void builtinKit(struct KitSet * set, const struct KitSet * old) {
    struct Kit * kit = &set->kits[0];
    zero(kit, sizeof(*kit));
    copyString(kit->name, "Built-in", sizeof(kit->name));
    for (int k = 0; k < NUM_KIT_SOUNDS && k < PADS; k++) {
        kit->pads[k] = builtinSound(k, old);
    }
    set->count = 1;
}

// =============================================================================================
// Reading the folders into a new kit set
// =============================================================================================

static int isWav(const char * name) {
    size_t n = stringLength(name);
    return n > 4 && name[n - 4] == '.' && lowerCase(name[n - 3]) == 'w' && lowerCase(name[n - 2]) == 'a' && lowerCase(name[n - 1]) == 'v';
}

// "/samples/sampler", or "1:/samples/sampler" for stick 1
static void rootOf(int volume, char * out, size_t size) {
    size_t n = 0;
    if (volume) {
        out[n++] = '0' + volume;
        out[n++] = ':';
    }
    for (const char * s = FOLDER; *s && n + 1 < size; s++) {
        out[n++] = *s;
    }
    out[n] = 0;
}

static void joinPath(char * out, size_t size, const char * a, const char * b, const char * c) {
    size_t n = 0;
    const char * parts[3] = { a, b, c };
    for (int p = 0; p < 3; p++) {
        if (!parts[p]) {
            continue;
        }
        if (p > 0 && n + 1 < size) {
            out[n++] = '/';
        }
        for (const char * s = parts[p]; *s && n + 1 < size; s++) {
            out[n++] = *s;
        }
    }
    out[n] = 0;
}

// "01 Kick.wav", "16-crash.wav", "3_snare.wav" -> its pad (1..16); 0 when it starts otherwise
static int padNumberOf(const char * name) {
    int n = 0, digits = 0;
    while (name[digits] >= '0' && name[digits] <= '9' && digits < 3) {
        n = n * 10 + name[digits++] - '0';
    }
    char after = name[digits];
    if (!digits || n < 1 || n > PADS || (after != ' ' && after != '-' && after != '_' && after != '.')) {
        return 0;
    }
    return n;
}

// Sorted names, insertion sort (a few dozen at most)
static void sortNames(char (*names)[KIT_NAME_LENGTH], int32_t * sizes, int count) {
    for (int i = 1; i < count; i++) {
        char name[KIT_NAME_LENGTH];
        copyString(name, names[i], sizeof(name));
        int32_t size = sizes ? sizes[i] : 0;
        int j = i - 1;
        while (j >= 0 && compareStrings(names[j], name) > 0) {
            copyString(names[j + 1], names[j], KIT_NAME_LENGTH);
            if (sizes) {
                sizes[j + 1] = sizes[j];
            }
            j--;
        }
        copyString(names[j + 1], name, KIT_NAME_LENGTH);
        if (sizes) {
            sizes[j + 1] = size;
        }
    }
}

// A sound already loaded from this file, so it isn't read again: one a kit has, or one let go
// of and not reused yet (a kit renamed is gone, then back under its new name, in two changes)
static struct Sound * known(uint32_t key) {
    for (int i = 0; i < MAX_SOUNDS; i++) {
        struct Sound * s = &soundPool[i];
        if (s->used && s->key == key) {
            __atomic_store_n(&s->retiredAt, 0, __ATOMIC_RELAXED);
            return s;
        }
    }
    return 0;
}

#define MAX_FILES_IN_KIT    64
static char kitNames[MAX_KITS][KIT_NAME_LENGTH];
static char fileNames[MAX_FILES_IN_KIT][KIT_NAME_LENGTH];
static int32_t fileSizes[MAX_FILES_IN_KIT];

static void scanKit(struct Kit * kit, const struct KitSet * old, const char * changed) {
    char root[32], folder[PATH_LENGTH];
    rootOf(kit->volume, root, sizeof(root));
    joinPath(folder, sizeof(folder), root, kit->name, 0);
    int count = 0;
    UnitDirectoryEntry entry;
    for (uint32_t i = 0; api->readDirectory(folder, i, &entry) == 1; i++) {
        if (entry.name[0] == '.' || entry.isDirectory || !isWav(entry.name)) {
            continue;                   // hidden, macOS "._name" files, the rest
        }
        if (count == MAX_FILES_IN_KIT || stringLength(entry.name) >= KIT_NAME_LENGTH) {
            api->log("Sampler: kit %s: ignoring %s", kit->name, entry.name);
            continue;
        }
        copyString(fileNames[count], entry.name, KIT_NAME_LENGTH);
        fileSizes[count++] = (int32_t)entry.size;
    }
    sortNames(fileNames, fileSizes, count);

    // Numbered files take their pads, the others fill the rest in name order
    int padOf[MAX_FILES_IN_KIT];
    int taken[PADS + 1] = {0};
    for (int f = 0; f < count; f++) {
        int pad = padNumberOf(fileNames[f]);
        padOf[f] = pad && !taken[pad] ? pad : 0;
        taken[padOf[f]] = 1;
    }
    int next = 1;
    for (int f = 0; f < count; f++) {
        if (!padOf[f]) {
            while (next <= PADS && taken[next]) {
                next++;
            }
            if (next > PADS) {
                api->log("Sampler: kit %s: no pad left for %s", kit->name, fileNames[f]);
                padOf[f] = -1;
                continue;
            }
            padOf[f] = next;
            taken[next] = 1;
        }
    }
    for (int f = 0; f < count; f++) {
        if (padOf[f] < 1) {
            continue;
        }
        char path[PATH_LENGTH];
        joinPath(path, sizeof(path), root, kit->name, fileNames[f]);
        uint32_t key = fileKey(path, kit->volume, fileNames[f], fileSizes[f]);
        struct Sound * s = changed && stringsEqual(changed, path) ? 0 : known(key);
        if (s && s->file >= 0) {
            // The same sound, perhaps at another path (a kit renamed): its stream file again,
            // as the old one may be closed (the firmware closes what it changes)
            int32_t again = api->streamFileOpen(path);
            int32_t before = s->file;
            __atomic_store_n(&s->file, again, __ATOMIC_RELEASE);
            api->streamFileClose(before);
        } else if (!s && (s = loadSound(path, fileSizes[f], fileNames[f]))) {
            s->key = key;
        }
        kit->pads[padOf[f] - 1] = s;
    }
}

static int stillHeld(const struct KitSet * set, const struct Sound * s) {
    for (int i = 0; i < set->count; i++) {
        for (int p = 0; p < PADS; p++) {
            if (set->kits[i].pads[p] == s) {
                return 1;
            }
        }
    }
    return 0;
}

// Kit sets to fill: two, and more when process() is slow to let go of them. replacedAt: the
// generation that took a set's place, 0 for one never played.
#define SETS 6
static struct KitSet * sets[SETS];
static uint32_t replacedAt[SETS];

// One process() no longer reads (every instance has played a newer one since), else a new one
static struct KitSet * freeSet(void) {
    uint32_t done = acked(0);
    for (int i = 0; i < SETS; i++) {
        if (sets[i] && sets[i] != current && replacedAt[i] <= done) {
            return sets[i];
        }
    }
    for (int i = 0; i < SETS; i++) {
        if (!sets[i] && (sets[i] = api->allocate(sizeof(struct KitSet)))) {
            replacedAt[i] = 0;
            return sets[i];
        }
    }
    return 0;
}

static void replaced(const struct KitSet * set) {
    for (int i = 0; i < SETS; i++) {
        if (sets[i] == set) {
            replacedAt[i] = generation;
        }
    }
}

// What a change names: the drive, and the kit ("" for the drive's whole folder). 0 when it
// isn't this plugin's folder at all (read everything again).
static int changeOf(const char * path, int * volume, char * kit) {
    *volume = 0;
    kit[0] = 0;
    if (path[0] >= '1' && path[0] < '0' + VOLUMES && path[1] == ':') {
        *volume = path[0] - '0';
        path += 2;
    }
    const char * f = FOLDER;
    while (*f && *path == *f) {
        path++;
        f++;
    }
    if (*f || (*path && *path != '/')) {
        return 0;
    }
    if (*path == '/') {
        path++;
    }
    size_t n = 0;
    while (path[n] && path[n] != '/' && n + 1 < KIT_NAME_LENGTH) {
        kit[n] = path[n];
        n++;
    }
    kit[n] = 0;
    return 1;
}

// Reads the folders again and hands process() the result. `changed`: what changed, so only
// that kit (or that drive's kits) is read again (main loop time: the watchdog wants it back in
// seconds), and a file written anew is read even if it looks like one already loaded.
static void scan(const char * changed) {
    struct KitSet * old = current;
    struct KitSet * set = freeSet();
    if (!set) {
        api->log("Sampler: busy, the change is loaded with the next one");
        return;
    }
    zero(set, sizeof(*set));
    set->generation = generation + 1;
    int changedVolume = -1;
    char changedKit[KIT_NAME_LENGTH] = "";
    int whole = !changed || !old || !changeOf(changed, &changedVolume, changedKit);
    int count = 0;
    for (int volume = 0; volume < VOLUMES && UNIT_HOST_HAS(api, readDirectory); volume++) {
        if (volume > 0 && !streams) {
            break;                      // sticks: the Pi's
        }
        char root[32];
        rootOf(volume, root, sizeof(root));
        int first = count;
        UnitDirectoryEntry entry;
        for (uint32_t i = 0; api->readDirectory(root, i, &entry) == 1; i++) {
            if (entry.name[0] == '.' || !entry.isDirectory) {
                continue;
            }
            if (count == MAX_KITS || stringLength(entry.name) >= KIT_NAME_LENGTH) {
                api->log("Sampler: ignoring the kit %s (at most %d kits, names of %d characters)", entry.name, MAX_KITS, KIT_NAME_LENGTH - 1);
                continue;
            }
            copyString(kitNames[count++], entry.name, KIT_NAME_LENGTH);
        }
        sortNames(kitNames + first, 0, count - first);
        for (int k = first; k < count; k++) {
            struct Kit * kit = &set->kits[k];
            copyString(kit->name, kitNames[k], KIT_NAME_LENGTH);
            kit->volume = (uint8_t)volume;
            // The old set's kit, unless it is the one that changed
            const struct Kit * same = 0;
            int mine = volume == changedVolume && (!changedKit[0] || stringsEqual(kit->name, changedKit));
            for (int i = 0; !whole && !mine && i < old->count && !same; i++) {
                if (old->kits[i].volume == volume && stringsEqual(old->kits[i].name, kit->name)) {
                    same = &old->kits[i];
                }
            }
            if (same) {
                *kit = *same;
            } else {
                scanKit(kit, old, changed);
                int pads = 0;
                for (int p = 0; p < PADS; p++) {
                    pads += kit->pads[p] != 0;
                }
                api->log("Sampler: kit %d %s%s, %d pads", k, kit->name, volume ? " (USB)" : "", pads);
            }
        }
    }
    set->count = count;
    if (count == 0) {
        builtinKit(set, old);
    }

    // What the old set had and the new one hasn't is retired: reused once process() is done
    generation++;
    if (old) {
        for (int i = 0; i < old->count; i++) {
            for (int p = 0; p < PADS; p++) {
                struct Sound * s = old->kits[i].pads[p];
                if (s && !s->retiredAt && !stillHeld(set, s)) {
                    __atomic_store_n(&s->retiredAt, generation, __ATOMIC_RELAXED);
                }
            }
        }
    }
    __atomic_store_n(&current, set, __ATOMIC_RELEASE);
    replaced(old);
    api->log("Sampler: %d kits, %d MB of sample memory used", set->count, (int)((memoryUsed + (1u << 19)) >> 20));
}

// =============================================================================================
// Playback
// =============================================================================================

static void endVoice(struct Voice * voice) {
    if (voice->stream >= 0) {
        api->streamStop(voice->stream);
        voice->stream = -1;
    }
    voice->active = 0;
}

static void trigger(struct Instance * inst, const struct KitSet * set, int pad, uint8_t velocity) {
    if (velocity == 0 || inst->kit >= set->count) {
        return;             // note-on with velocity 0 is a note-off
    }
    const struct Sound * sound = set->kits[inst->kit].pads[pad];
    if (!sound) {
        return;
    }
    struct Voice * target = 0;
    for (int v = 0; v < MAX_VOICES && !target; v++) {
        if (!inst->voices[v].active) {
            target = &inst->voices[v];
        }
    }
    if (!target) {
        // Steal the oldest voice; it gets cut without a fade (rare with 16 voices).
        target = &inst->voices[0];
        for (int v = 1; v < MAX_VOICES; v++) {
            if (inst->voices[v].age < target->age) {
                target = &inst->voices[v];
            }
        }
        endVoice(target);
    }
    // The rest from its drive, starting now: the head plays meanwhile
    int32_t stream = -1;
    int32_t file = __atomic_load_n(&sound->file, __ATOMIC_ACQUIRE);
    if (sound->totalFrames > sound->frames && file >= 0) {
        stream = api->streamStart(file, sound->tailOffset);
    }
    float v = velocity / 127.0F;
    *target = (struct Voice) {
        .active = 1,
        .sound = sound,
        .end = stream >= 0 ? sound->totalFrames : sound->frames,
        .age = ++inst->triggerCount,
        .gain = v * (0.5F + 0.5F * v),
        .stream = stream,
    };
}

// Parameter ids: the pads are 1..16
#define PARAM_VOLUME        1000
#define PARAM_KIT           1001

static void setKit(struct Instance * inst, double value) {
    int k = (int)(value + 0.5);
    inst->kit = k < 0 ? 0 : k >= MAX_KITS ? MAX_KITS - 1 : k;
}

#define STREAM_STEP 128     // frames read from a stream at a time

// Frames [from, from + n) of the voice's sound into the outputs at `at`: from memory, or the
// stream. Returns the frames played (fewer: the stream ran dry, or ended).
static uint32_t render(struct Voice * voice, float * left, float * right, size_t at, uint32_t n, float gainLeft, float gainRight) {
    const struct Sound * sound = voice->sound;
    int stereo = sound->channels == 2;
    if (voice->position < sound->frames) {
        // From memory; a head whose stream didn't start fades out at its end
        const int16_t * data = sound->data;
        uint32_t fadeFrom = voice->end < sound->totalFrames && voice->end > FADE_FRAMES ? voice->end - FADE_FRAMES : voice->end;
        for (uint32_t i = 0; i < n; i++) {
            uint32_t p = voice->position + i;
            float l = stereo ? data[2 * p] : data[p];
            float r = stereo ? data[2 * p + 1] : l;
            if (p >= fadeFrom) {
                float f = (float)(voice->end - p) / FADE_FRAMES;
                l *= f;
                r *= f;
            }
            left[at + i] += l * gainLeft;
            right[at + i] += r * gainRight;
        }
        voice->position += n;
        return n;
    }
    // From the stream: whole frames, a frame's bytes split between two reads carried over
    uint32_t frameBytes = stereo ? 4 : 2;
    uint8_t bytes[STREAM_STEP * 4] __attribute__((aligned(4)));
    uint32_t done = 0;
    while (done < n) {
        uint32_t want = n - done < STREAM_STEP ? n - done : STREAM_STEP;
        uint32_t have = voice->carried;
        for (uint32_t i = 0; i < have; i++) {
            bytes[i] = voice->carry[i];
        }
        int32_t got = api->streamRead(voice->stream, bytes + have, want * frameBytes - have);
        if (got < 0) {
            voice->end = voice->position;           // ended, or its file closed
            return done;
        }
        have += (uint32_t)got;
        uint32_t frames = have / frameBytes;
        voice->carried = (uint8_t)(have - frames * frameBytes);
        for (uint32_t i = 0; i < voice->carried; i++) {
            voice->carry[i] = bytes[frames * frameBytes + i];
        }
        const int16_t * data = (const int16_t *)bytes;
        for (uint32_t i = 0; i < frames; i++) {
            float l = stereo ? data[2 * i] : data[i];
            float r = stereo ? data[2 * i + 1] : l;
            left[at + done + i] += l * gainLeft;
            right[at + done + i] += r * gainRight;
        }
        done += frames;
        voice->position += frames;
        if (frames < want) {
            break;                                  // ran dry: the rest comes late
        }
    }
    return done;
}

static void process(void * instance, UnitProcessHost * host,
                    size_t nrInChannels, float ** inSamples,
                    size_t nrOutChannels, float ** outSamples,
                    size_t frameCount,
                    const UnitParamEvent * paramEvents, size_t paramEventCount) {
    struct Instance * inst = instance;
    const struct KitSet * set = __atomic_load_n(&current, __ATOMIC_ACQUIRE);
    if (!inst || !set || nrOutChannels < 2) {
        return;
    }
    for (size_t c = 0; c < paramEventCount; c++) {
        uint32_t id = paramEvents[c].id;
        if (id >= 1 && id <= PADS) {
            trigger(inst, set, id - 1, (uint8_t)(paramEvents[c].value * 127.0 + 0.5));   // value: velocity 0..1
        } else if (id == PARAM_VOLUME) {
            inst->volume = paramEvents[c].value;
        } else if (id == PARAM_KIT) {
            setKit(inst, paramEvents[c].value);
        }
    }
    // MIDI routed to the unit: notes from FIRST_NOTE play the pads, a program change picks the kit
    for (size_t i = 0; host && i < host->midiInCount; i++) {
        UnitMidiPacket p = host->midiIn[i];
        int cin = p.header & 0x0F;
        if (cin == UNIT_MIDI_CIN_NOTE_ON && p.midi1 >= FIRST_NOTE && p.midi1 < FIRST_NOTE + PADS) {
            trigger(inst, set, p.midi1 - FIRST_NOTE, p.midi2 & 0x7F);
        } else if (cin == 0xC) {
            setKit(inst, p.midi1 & 0x7F);
        }
    }

    float * left = outSamples[0];
    float * right = outSamples[1];
    const float toFloat = inst->volume / 32768.0F;
    int playingRetired = 0;
    for (int v = 0; v < MAX_VOICES; v++) {
        struct Voice * voice = &inst->voices[v];
        if (!voice->active) {
            continue;
        }
        const struct Sound * sound = voice->sound;
        float gainLeft = voice->gain * sound->gainLeft * toFloat;
        float gainRight = voice->gain * sound->gainRight * toFloat;
        size_t at = 0;
        while (at < frameCount && voice->position < voice->end) {
            uint32_t n = (uint32_t)(frameCount - at);
            if (voice->position < sound->frames && voice->position + n > sound->frames) {
                n = sound->frames - voice->position;        // the head's end, then the stream
            }
            if (voice->position + n > voice->end) {
                n = voice->end - voice->position;
            }
            uint32_t played = render(voice, left, right, at, n, gainLeft, gainRight);
            at += played;
            if (played < n) {
                break;                                      // the stream ran dry, or ended
            }
        }
        if (voice->position >= voice->end) {
            endVoice(voice);
        } else if (__atomic_load_n(&sound->retiredAt, __ATOMIC_RELAXED)) {
            playingRetired = 1;     // its memory stays until it has rung out
        }
    }
    __atomic_store_n(&inst->seenSet, set->generation, __ATOMIC_RELEASE);
    if (!playingRetired) {
        __atomic_store_n(&inst->seenSounds, set->generation, __ATOMIC_RELEASE);
    }
}

// =============================================================================================
// Plugin interface
// =============================================================================================

static void * createInstance(void) {
    for (int i = 0; i < MAX_INSTANCES; i++) {
        if (!instances[i].active) {
            instances[i] = (struct Instance) { .volume = 0.8F, .seenSet = generation, .seenSounds = generation };
            for (int v = 0; v < MAX_VOICES; v++) {
                instances[i].voices[v].stream = -1;
            }
            __atomic_store_n(&instances[i].active, 1, __ATOMIC_RELEASE);
            return &instances[i];
        }
    }
    api->log("Sampler: no free instances (max %d)", MAX_INSTANCES);
    return 0;
}

static void releaseInstance(void * instance) {
    struct Instance * inst = instance;
    __atomic_store_n(&inst->active, 0, __ATOMIC_RELEASE);
    for (int v = 0; v < MAX_VOICES; v++) {
        if (inst->voices[v].active) {
            endVoice(&inst->voices[v]);
        }
    }
}

static uint32_t getNumInputs(void) { return 0; }
static uint32_t getNumOutputs(void) { return 2; }
static uint32_t getParamCount(void) { return PADS + 2; }    // the pads, kit, volume

static int getParamInfo(uint32_t index, UnitParamInfo * info) {
    if (index < PADS) {
        *info = (UnitParamInfo) {
            .id = index + 1,
            .flags = UNIT_PARAM_IS_TRIGGER,     // value: velocity
            .minValue = 0,
            .maxValue = 1,
            .defaultValue = 0,
        };
        char * n = info->name;
        *n++ = 'p'; *n++ = 'a'; *n++ = 'd';
        if (index + 1 >= 10) {
            *n++ = '1';
        }
        *n++ = '0' + (index + 1) % 10;
        *n = 0;
        copyString(info->module, "pads", sizeof(info->module));
        return 1;
    }
    if (index == PADS) {
        *info = (UnitParamInfo) {
            .id = PARAM_KIT,
            .flags = UNIT_PARAM_IS_STEPPED | UNIT_PARAM_IS_AUTOMATABLE,
            .name = "kit",
            .minValue = 0,
            .maxValue = MAX_KITS - 1,
            .defaultValue = 0,
        };
        return 1;
    }
    if (index == PADS + 1) {
        *info = (UnitParamInfo) {
            .id = PARAM_VOLUME,
            .flags = UNIT_PARAM_IS_AUTOMATABLE,
            .name = "volume",
            .minValue = 0,
            .maxValue = 1,
            .defaultValue = 0.8,
        };
        return 1;
    }
    return 0;
}

static int getParamValue(void * instance, uint32_t id, double * value) {
    struct Instance * inst = instance;
    if (id == PARAM_VOLUME) {
        *value = inst->volume;
    } else if (id == PARAM_KIT) {
        *value = inst->kit;
    } else {
        return 0;           // the pads are triggers
    }
    return 1;
}

// A kit's name as shown: "808", "Strings (USB 1)"
static void kitText(const struct Kit * kit, char * text, uint32_t size) {
    copyString(text, kit->name, size);
    if (kit->volume) {
        size_t n = stringLength(text);
        const char * suffix = " (USB 0)";
        for (size_t i = 0; suffix[i] && n + 1 < size; i++) {
            text[n++] = suffix[i] == '0' ? (char)('0' + kit->volume) : suffix[i];
        }
        text[n] = 0;
    }
}

// The kit's name ("808"), "-" for a number with no kit; volume in %
static int paramValueToText(uint32_t id, double value, char * text, uint32_t size) {
    if (size < 8) {
        return 0;
    }
    if (id == PARAM_KIT) {
        const struct KitSet * set = current;
        int k = (int)(value + 0.5);
        if (set && k >= 0 && k < set->count) {
            kitText(&set->kits[k], text, size);
        } else {
            copyString(text, "-", size);
        }
        return 1;
    }
    if (id == PARAM_VOLUME) {
        int percent = (int)(value * 100 + 0.5);
        char * t = text;
        if (percent >= 100) *t++ = '0' + percent / 100;
        if (percent >= 10) *t++ = '0' + percent / 10 % 10;
        *t++ = '0' + percent % 10;
        *t++ = ' ';
        *t++ = '%';
        *t = 0;
        return 1;
    }
    return 0;
}

// A kit by its name (any case; "Strings (USB 1)" too, else the first of that name); numbers
// are the firmware's to parse
static int paramTextToValue(uint32_t id, const char * text, double * value) {
    const struct KitSet * set = current;
    if (id != PARAM_KIT || !set) {
        return 0;
    }
    char shown[KIT_NAME_LENGTH + 12];
    for (int k = 0; k < set->count; k++) {
        kitText(&set->kits[k], shown, sizeof(shown));
        if (namesEqual(text, shown)) {
            *value = k;
            return 1;
        }
    }
    for (int k = 0; k < set->count; k++) {
        if (namesEqual(text, set->kits[k].name)) {
            *value = k;
            return 1;
        }
    }
    return 0;
}

static void filesChanged(const char * path) {
    api->log("Sampler: %s changed", path);
    scan(path);
}

static const UnitPlugin plugin = {
    .size = sizeof(UnitPlugin),
    .name = "Sampler",
    .vendor = "metalhead",
    .version = "2.0",
    .description = "Sixteen pads playing kits of samples of any length from the SD card or USB sticks",
    .createInstance = createInstance,
    .releaseInstance = releaseInstance,
    .getNumInputs = getNumInputs,
    .getNumOutputs = getNumOutputs,
    .getParamCount = getParamCount,
    .getParamInfo = getParamInfo,
    .getParamValue = getParamValue,
    .paramValueToText = paramValueToText,
    .paramTextToValue = paramTextToValue,
    .process = process,
    .filesChanged = filesChanged,
};

const UnitPlugin * sampler_plugin(const UnitHostApi * hostApi) {
    api = hostApi;
#if defined(__arm__)
    // The BeagleBone Black: no streams in its firmware, and memory for a few kits only
    api->log("Sampler: for the Raspberry Pi; left out here");
    (void)plugin;
    return 0;
#else
    streams = UNIT_HOST_HAS(api, streamStop) && api->streamFileOpen && api->streamFileClose && api->streamStart &&
              api->streamRead && api->streamStop;
    if (!streams) {
        api->log("Sampler: this firmware streams no files: sounds are loaded whole, up to %d s", MAX_SECONDS);
    }
    soundPool = api->allocate(sizeof(struct Sound) * MAX_SOUNDS);
    if (!soundPool) {
        api->log("Sampler: no memory");
        return 0;
    }
    zero(soundPool, sizeof(struct Sound) * MAX_SOUNDS);
    for (int i = 0; i < MAX_SOUNDS; i++) {
        soundPool[i].file = -1;
    }
    if (!UNIT_HOST_HAS(api, readDirectory)) {
        api->log("Sampler: this firmware has no file access for units; playing the built-in kit");
    }
    scan(0);
    return &plugin;
#endif
}
