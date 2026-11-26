// unit-host.js — runs a unit file built for WebAssembly (`make wasm`, wasm/README.md) in Node,
// a page or an AudioWorklet. No Node APIs: the same file serves all three.
//
//   import { UnitModule, MemoryFiles } from './unit-host.js';
//   const unit = await UnitModule.load(bytes);            // or UnitModule.fromModule(module) (sync)
//   unit.bundle                                            // "Essentials"
//   unit.plugins                                           // [{ name, inputs, outputs, params: [...] }]
//   const eq = unit.create('EQ');
//   eq.set('lowgain', 9);                                  // a plain value, as on the device
//   eq.noteOn(60, 100); eq.noteOff(60);                    // MIDI into the plugin (midiIn)
//   eq.input(0).set(samples);                              // up to unit.maxFrames floats per channel
//   eq.process(48);                                        // one block
//   eq.output(0)                                           // its samples
//   eq.transport = { playing: true, tempo: 120, numerator: 4 }   // timeInfo from here on (the default)
//
// One UnitModule is one instance of the WebAssembly module: what the unit keeps in static
// memory (its instance pools, Mutable's shared random generator) is shared by the plugin
// instances made from it. Load the module again for an instance of its own.
//
// Files (/samples/...) come from `files`: an object with size(path), read(path, offset,
// length) -> Uint8Array and list(path) -> [{ name, size, isDirectory }], all synchronous
// (units read them from createInstance). MemoryFiles below keeps them in memory.

export const FLAGS = { STEPPED: 1, PERIODIC: 2, HIDDEN: 4, READONLY: 8, BYPASS: 16, AUTOMATABLE: 32, ENUM: 1 << 16, TRIGGER: 1 << 24 };

// An AudioWorklet's global scope has no TextDecoder or TextEncoder (Chrome): UTF-8 by hand there
const decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : {
	decode(bytes) {
		let s = '';
		for (let i = 0; i < bytes.length;) {
			const b = bytes[i++];
			const cp = b < 0x80 ? b
				: b < 0xe0 ? ((b & 0x1f) << 6) | (bytes[i++] & 0x3f)
				: b < 0xf0 ? ((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f)
				: ((b & 0x07) << 18) | ((bytes[i++] & 0x3f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
			s += String.fromCodePoint(cp);
		}
		return s;
	},
};
const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : {
	encode(text) {
		const out = [];
		for (const ch of text) {
			const cp = ch.codePointAt(0);
			if (cp < 0x80) out.push(cp);
			else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
			else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
			else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
		}
		return new Uint8Array(out);
	},
};

export class UnitModule {
	// From bytes (ArrayBuffer, Uint8Array), a fetch Response or a compiled WebAssembly.Module
	static async load(source, options = {}) {
		let module = source;
		if (typeof Response !== 'undefined' && source instanceof Response) module = await WebAssembly.compileStreaming(source);
		else if (!(source instanceof WebAssembly.Module)) module = await WebAssembly.compile(source);
		return UnitModule.fromModule(module, options);
	}

	// Synchronous, for an AudioWorklet that was handed a compiled module
	static fromModule(module, { files = null, log = (line) => console.log(line), midiOut = () => {}, transport = () => {} } = {}) {
		const self = Object.create(UnitModule.prototype);
		self.module = module;
		const mem = () => self.exports.memory.buffer;
		const cstr = (p) => {
			if (!p) return null;
			const b = new Uint8Array(mem(), p);
			let n = 0;
			while (b[n]) n++;
			return decoder.decode(b.subarray(0, n));
		};
		self.cstr = cstr;
		const imports = {
			host: {
				log: (p, n) => log(decoder.decode(new Uint8Array(mem(), p, n))),
				file_size: (p) => (files ? files.size(cstr(p)) : -1),
				read_file: (p, offset, buffer, length) => {
					const data = files?.read(cstr(p), offset, length);
					if (!data) return -1;
					new Uint8Array(mem(), buffer, data.length).set(data);
					return data.length;
				},
				read_directory: (p, index, entry) => {
					const e = files?.list(cstr(p))?.[index];
					if (!e) return 0;
					const view = new DataView(mem(), entry, 72);
					const name = new Uint8Array(mem(), entry, 64);
					name.fill(0);
					name.set(encoder.encode(e.name).subarray(0, 63));
					view.setUint32(64, e.size >>> 0, true);
					view.setUint8(68, e.isDirectory ? 1 : 0);
					return 1;
				},
				midi_out: (packet) => midiOut([packet & 255, (packet >>> 8) & 255, (packet >>> 16) & 255, packet >>> 24]),
				transport: (what, tempo) => transport(['stop', 'play', 'tempo'][what], tempo),
			},
			// stdio comes along with vsnprintf; never called
			wasi_snapshot_preview1: { fd_close: () => 0, fd_seek: () => 0, fd_write: () => 0, proc_exit: () => {}, environ_get: () => 0, environ_sizes_get: () => 0 },
		};
		self.exports = new WebAssembly.Instance(module, imports).exports;
		self.exports._initialize?.();      // C++ static constructors
		const x = self.exports;
		const count = x.mh_init();
		self.bundle = cstr(x.mh_bundle_name());
		self.maxFrames = x.mh_max_frames();
		self.plugins = [];
		for (let p = 0; p < count; p++) {
			const params = [];
			for (let i = 0; x.mh_param_info(p, i); i++) {
				const at = x.mh_param_info_ptr();
				const v = new DataView(mem(), at, 96);
				params.push({
					id: v.getUint32(0, true), flags: v.getUint32(4, true), name: cstr(at + 8), module: cstr(at + 40),
					min: v.getFloat64(72, true), max: v.getFloat64(80, true), default: v.getFloat64(88, true),
				});
			}
			self.plugins.push({
				index: p, name: cstr(x.mh_name(p)), vendor: cstr(x.mh_vendor(p)), version: cstr(x.mh_version(p)),
				description: cstr(x.mh_description(p)), inputs: x.mh_inputs(p), outputs: x.mh_outputs(p), params,
			});
		}
		return self;
	}

	plugin(name) {
		const p = this.plugins.find((q) => q.name === name);
		if (!p) throw new Error(`${this.bundle} has no plugin ${name}`);
		return p;
	}

	// The plugin's own text for a value ("-6.0 dB"), or null
	text(pluginName, paramName, value) {
		const p = this.plugin(pluginName);
		const param = p.params.find((q) => q.name === paramName);
		return param ? this.cstr(this.exports.mh_param_text(p.index, param.id, value)) : null;
	}

	create(pluginName) {
		const p = this.plugin(pluginName);
		const handle = this.exports.mh_create(p.index);
		if (!handle) throw new Error(`${pluginName}: no instance left (the unit's MAX_INSTANCES)`);
		return new UnitInstance(this, p, handle);
	}

	// The faceplates a .wasm carries (custom sections metalhead.faceplate.<Plugin>, gzip)
	faceplates() {
		const names = [];
		for (const p of this.plugins) if (WebAssembly.Module.customSections(this.module, `metalhead.faceplate.${p.name}`).length) names.push(p.name);
		return names;
	}

	async faceplate(pluginName) {
		const [section] = WebAssembly.Module.customSections(this.module, `metalhead.faceplate.${pluginName}`);
		if (!section) return null;
		const stream = new Blob([section]).stream().pipeThrough(new DecompressionStream('gzip'));
		return new Response(stream).text();
	}
}

export class UnitInstance {
	constructor(unit, plugin, handle) {
		this.unit = unit;
		this.plugin = plugin;
		this.handle = handle;
		this.byName = new Map(plugin.params.map((p) => [p.name, p]));
		this.frames = 0;            // frames processed, for the transport position
		this.transport = { playing: true, tempo: 120, numerator: 4 };
	}

	param(name) {
		const p = this.byName.get(name);
		if (!p) throw new Error(`${this.plugin.name} has no parameter ${name}`);
		return p;
	}

	// A plain value in the parameter's range; it reaches the plugin with the next block
	set(name, value) {
		const p = this.param(name);
		let v = Math.min(p.max, Math.max(p.min, value));
		if (p.flags & (FLAGS.STEPPED | FLAGS.ENUM)) v = Math.round(v);
		this.unit.exports.mh_param(p.id, v);
	}

	trigger(name, velocity) {
		const p = this.param(name);
		this.unit.exports.mh_param(p.id, velocity ?? p.max);
	}

	// The instance's current value, as getParamValue reports it (undefined for a trigger)
	value(name) {
		const v = this.unit.exports.mh_param_value(this.plugin.index, this.handle, this.param(name).id);
		return Number.isNaN(v) ? undefined : v;
	}

	// A USB-MIDI packet [header, midi0, midi1, midi2], or a MIDI message [status, data1, data2]
	midi(bytes) {
		const [a, b = 0, c = 0, d] = bytes;
		const packet = d === undefined ? [(a >> 4) & 15, a, b, c] : [a, b, c, d];
		this.unit.exports.mh_midi((packet[0] | packet[1] << 8 | packet[2] << 16 | packet[3] << 24) >>> 0);
	}
	noteOn(note, velocity = 100, channel = 0) { this.midi([0x90 | channel, note, velocity]); }
	noteOff(note, channel = 0) { this.midi([0x80 | channel, note, 0]); }

	// Channel c's buffers in the module's memory (views: valid until the memory grows)
	input(c) { return new Float32Array(this.unit.exports.memory.buffer, this.unit.exports.mh_input(c), this.unit.maxFrames); }
	output(c) { return new Float32Array(this.unit.exports.memory.buffer, this.unit.exports.mh_output(c), this.unit.maxFrames); }

	// One block of `frames` (at most unit.maxFrames). The transport moves on with it, as the
	// device's does: microseconds, quarter notes and the bar from the frames processed so far.
	process(frames, sampleRate = 48000) {
		const t = this.transport;
		const pos = this.frames;
		const ppq = (pos / sampleRate) * (t.tempo / 60);
		this.unit.exports.mh_process(this.plugin.index, this.handle, frames, sampleRate, Math.floor((pos * 1e6) / sampleRate),
			t.playing ? 1 : 0, ppq, Math.floor(ppq / t.numerator) * t.numerator, t.tempo, t.numerator);
		this.frames += frames;
	}

	release() { this.unit.exports.mh_release(this.plugin.index, this.handle); }
}

// Files for units (/samples/drums/kick.wav ...) kept in memory: add(path, bytes)
export class MemoryFiles {
	constructor() { this.files = new Map(); }
	add(path, bytes) { this.files.set(path, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)); return this; }
	size(path) { return this.files.get(path)?.length ?? -1; }
	read(path, offset, length) { return this.files.get(path)?.subarray(offset, offset + length) ?? null; }
	list(dir) {
		const prefix = dir.endsWith('/') ? dir : dir + '/';
		const entries = new Map();
		for (const [path, data] of this.files) {
			if (!path.startsWith(prefix)) continue;
			const rest = path.slice(prefix.length);
			const slash = rest.indexOf('/');
			if (slash < 0) entries.set(rest, { name: rest, size: data.length, isDirectory: false });
			else entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), size: 0, isDirectory: true });
		}
		return [...entries.values()];
	}
}
