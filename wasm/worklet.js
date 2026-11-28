// worklet.js — an AudioWorkletProcessor that runs one plugin of a unit .wasm (wasm/README.md).
//
//   await ctx.audioWorklet.addModule('worklet.js');        // unit-host.js next to it
//   const module = await WebAssembly.compileStreaming(fetch('essentials.wasm'));
//   const node = new AudioWorkletNode(ctx, 'metalhead-unit', {
//     numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
//     processorOptions: { module, plugin: 'EQ', settings: { lowgain: 9 },
//                         feed: 2,                         // inputs fed from the node (default all)
//                         files: [{ path: '/samples/drums/kick.wav', bytes }] },   // the SD card
//   });
//   node.port.onmessage = (e) => ...;    // { ready, plugin }, { log }, { midi }, { values }
//   node.port.postMessage({ set: 'lowgain', value: 6 });
//   node.port.postMessage({ trigger: 'kick', velocity: 1 });
//   node.port.postMessage({ midi: [0x90, 60, 100] });
//   node.port.postMessage({ values: ['gr'] });            // asks for current values
//   node.port.postMessage({ transport: { playing: true, tempo: 96, numerator: 4 } });   // timeInfo
//   node.port.postMessage({ report: { meters: true, values: ['gr'] } });   // about 15 a second:
//                                                         // { meters: { inputs, outputs } } in dBFS
//                                                         // (null for silence), { values: {...} }
//
// Web Audio's 128-frame quantum is processed in blocks of BLOCK frames, small as on the device
// (48) and in the DAW plugins. The input's channels feed the unit's first `feed` inputs in order
// (the last one repeats when there are more, as unittest's render feeds every input); the rest
// get silence. The output carries the unit's first outputs.
import { UnitModule, MemoryFiles } from './unit-host.js';

const BLOCK = 32;
const REPORT_HZ = 15;
const dbfs = (peak) => (peak > 1e-5 ? 20 * Math.log10(peak) : null);

class UnitProcessor extends AudioWorkletProcessor {
	constructor(options) {
		super();
		const { module, plugin, settings = {}, feed = Infinity, files = [] } = options.processorOptions;
		const sd = new MemoryFiles();
		for (const f of files) sd.add(f.path, f.bytes);
		this.feed = feed;
		this.unit = UnitModule.fromModule(module, {
			files: sd,
			log: (line) => this.port.postMessage({ log: line }),
			midiOut: (packet) => this.port.postMessage({ midi: packet }),
		});
		this.instance = this.unit.create(plugin);
		// A setting the plugin doesn't have (a host's own parameter, an older build's) is skipped and
		// said, not fatal: one unknown name must not silence the unit
		for (const [name, value] of Object.entries(settings)) {
			try { this.instance.set(name, value); } catch (e) { this.port.postMessage({ log: `${plugin}: ${e.message}` }); }
		}
		this.port.onmessage = ({ data }) => {
			try {
				if (data.set !== undefined) this.instance.set(data.set, data.value);
				else if (data.trigger !== undefined) this.instance.trigger(data.trigger, data.velocity);
				else if (data.midi) this.instance.midi(data.midi);
				else if (data.transport) Object.assign(this.instance.transport, data.transport);
				else if (data.report) this.report = { meters: !!data.report.meters, values: data.report.values ?? [] };
				else if (data.values) this.port.postMessage({ values: Object.fromEntries(data.values.map((n) => [n, this.instance.value(n)])) });
			} catch (e) {
				this.port.postMessage({ error: e.message });
			}
		};
		this.report = null;
		this.peaks = { inputs: new Float32Array(this.instance.plugin.inputs), outputs: new Float32Array(this.instance.plugin.outputs) };
		this.untilReport = 0;
		this.port.postMessage({ ready: true, plugin: this.instance.plugin });
	}

	// Levels since the last report, and the values asked for
	sendReport() {
		const r = this.report;
		if (r.meters) {
			this.port.postMessage({ meters: { inputs: Array.from(this.peaks.inputs, dbfs), outputs: Array.from(this.peaks.outputs, dbfs) } });
			this.peaks.inputs.fill(0);
			this.peaks.outputs.fill(0);
		}
		if (r.values.length) this.port.postMessage({ values: Object.fromEntries(r.values.map((n) => [n, this.instance.value(n)])) });
	}

	process(inputs, outputs) {
		const input = inputs[0] ?? [];
		const output = outputs[0] ?? [];
		const { inputs: ni, outputs: no } = this.instance.plugin;
		const frames = output[0]?.length ?? input[0]?.length ?? 128;
		for (let off = 0; off < frames; off += BLOCK) {
			const n = Math.min(BLOCK, frames - off);
			for (let c = 0; c < ni; c++) {
				const src = c < this.feed ? input[Math.min(c, input.length - 1)] : null;
				const dst = this.instance.input(c);
				if (src) dst.set(src.subarray(off, off + n)); else dst.fill(0, 0, n);
			}
			if (this.report?.meters) {
				for (let c = 0; c < ni; c++) {
					const b = this.instance.input(c);
					for (let i = 0; i < n; i++) this.peaks.inputs[c] = Math.max(this.peaks.inputs[c], Math.abs(b[i]));
				}
			}
			this.instance.process(n, sampleRate);
			if (this.report?.meters) {
				for (let c = 0; c < no; c++) {
					const b = this.instance.output(c);
					for (let i = 0; i < n; i++) this.peaks.outputs[c] = Math.max(this.peaks.outputs[c], Math.abs(b[i]));
				}
			}
			for (let c = 0; c < output.length && c < no; c++) output[c].set(this.instance.output(c).subarray(0, n), off);
		}
		if (this.report && (this.untilReport -= frames) <= 0) {
			this.untilReport = sampleRate / REPORT_HZ;
			this.sendReport();
		}
		return true;
	}
}

registerProcessor('metalhead-unit', UnitProcessor);
