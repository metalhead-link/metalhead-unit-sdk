// worklet.js — an AudioWorkletProcessor that runs one plugin of a unit .wasm (wasm/README.md).
//
//   await ctx.audioWorklet.addModule('worklet.js');        // unit-host.js next to it
//   const module = await WebAssembly.compileStreaming(fetch('essentials.wasm'));
//   const node = new AudioWorkletNode(ctx, 'metalhead-unit', {
//     numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
//     processorOptions: { module, plugin: 'EQ', settings: { lowgain: 9 } },
//   });
//   node.port.onmessage = (e) => ...;    // { ready, plugin }, { log }, { midi }, { values }
//   node.port.postMessage({ set: 'lowgain', value: 6 });
//   node.port.postMessage({ trigger: 'kick', velocity: 1 });
//   node.port.postMessage({ midi: [0x90, 60, 100] });
//   node.port.postMessage({ values: ['gr'] });            // asks for current values
//
// Web Audio's 128-frame quantum is processed in blocks of BLOCK frames, small as on the device
// (48) and in the DAW plugins. The input's channels feed the unit's inputs in order (the last
// one repeats when the unit has more); the output carries the unit's first outputs.
import { UnitModule } from './unit-host.js';

const BLOCK = 32;

class UnitProcessor extends AudioWorkletProcessor {
	constructor(options) {
		super();
		const { module, plugin, settings = {} } = options.processorOptions;
		this.unit = UnitModule.fromModule(module, {
			log: (line) => this.port.postMessage({ log: line }),
			midiOut: (packet) => this.port.postMessage({ midi: packet }),
		});
		this.instance = this.unit.create(plugin);
		for (const [name, value] of Object.entries(settings)) this.instance.set(name, value);
		this.port.onmessage = ({ data }) => {
			try {
				if (data.set !== undefined) this.instance.set(data.set, data.value);
				else if (data.trigger !== undefined) this.instance.trigger(data.trigger, data.velocity);
				else if (data.midi) this.instance.midi(data.midi);
				else if (data.values) this.port.postMessage({ values: Object.fromEntries(data.values.map((n) => [n, this.instance.value(n)])) });
			} catch (e) {
				this.port.postMessage({ error: e.message });
			}
		};
		this.port.postMessage({ ready: true, plugin: this.instance.plugin });
	}

	process(inputs, outputs) {
		const input = inputs[0] ?? [];
		const output = outputs[0] ?? [];
		const { inputs: ni, outputs: no } = this.instance.plugin;
		const frames = output[0]?.length ?? input[0]?.length ?? 128;
		for (let off = 0; off < frames; off += BLOCK) {
			const n = Math.min(BLOCK, frames - off);
			for (let c = 0; c < ni; c++) {
				const src = input[Math.min(c, input.length - 1)];
				const dst = this.instance.input(c);
				if (src) dst.set(src.subarray(off, off + n)); else dst.fill(0, 0, n);
			}
			this.instance.process(n, sampleRate);
			for (let c = 0; c < output.length && c < no; c++) output[c].set(this.instance.output(c).subarray(0, n), off);
		}
		return true;
	}
}

registerProcessor('metalhead-unit', UnitProcessor);
