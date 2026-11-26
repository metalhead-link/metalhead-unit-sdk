#!/usr/bin/env node
// render.mjs — renders the plugins of a unit built for WebAssembly (`make wasm`) to WAV files,
// exactly as tools/unittest.c renders them with -w: notes C3 E3 G3 C4, one every half second,
// into midiIn; a plucked sawtooth at the same pitch into every input; blocks of 1 to 64 frames
// from the same pseudo-random sequence; 16-bit stereo, outputs 1 and 2. So `unittest -n -w`
// and this give the same files, to within the last bit (wasm/README.md, `make wasm-test`).
//
//   node tools/render.mjs build/wasm/unit.wasm -w <folder> [-l <seconds>] [-s Plugin.param=value ...]
import fs from 'node:fs';
import path from 'node:path';
import { UnitModule } from '../wasm/unit-host.js';

const args = process.argv.slice(2);
let file = null, folder = null, seconds = 4;
const settings = [];
for (let i = 0; i < args.length; i++) {
	if (args[i] === '-w') folder = args[++i];
	else if (args[i] === '-l') seconds = Number(args[++i]);
	else if (args[i] === '-s') { const [left, value] = args[++i].split('='); const dot = left.indexOf('.'); settings.push({ plugin: left.slice(0, dot), param: left.slice(dot + 1), value: Number(value) }); }
	else file = args[i];
}
if (!file || !folder || !(seconds >= 1 && seconds <= 16)) {
	console.error('usage: render.mjs unit.wasm -w <folder> [-l <seconds 1..16>] [-s Plugin.param=value ...]');
	process.exit(2);
}

const RATE = 48000, FRAMES = seconds * RATE, NOTES = [48, 52, 55, 60];
const unit = await UnitModule.load(fs.readFileSync(file), { log: (line) => console.log(`  [log] ${line}`) });
console.log(`unit file ${unit.bundle}, ${unit.plugins.length} plugins (WebAssembly)`);
fs.mkdirSync(folder, { recursive: true });
let failures = 0;

for (const plugin of unit.plugins) {
	let inst;
	try { inst = unit.create(plugin.name); } catch (e) { console.log(`  ${e.message}`); continue; }
	for (const s of settings.filter((s) => s.plugin === plugin.name)) {
		try { inst.set(s.param, s.value); } catch (e) { console.log(`  FAIL: ${e.message} (-s)`); failures++; }
	}
	const left = new Float32Array(FRAMES), right = new Float32Array(FRAMES);
	let phase = 0, random = 1, pos = 0;
	const t0 = performance.now();
	while (pos < FRAMES) {
		random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
		const frames = Math.min(1 + ((random >>> 16) % 64), FRAMES - pos);
		for (let i = 0; i < frames; i++) {
			const t = pos + i, note = NOTES[Math.floor(t / 24000) % 4];
			if (t % 24000 === 0) inst.midi([0x09, 0x90, note, 100]);
			else if (t % 24000 === 14400) inst.midi([0x08, 0x80, note, 0]);
		}
		// unittest.c's arithmetic, float by float
		const inputs = Array.from({ length: plugin.inputs }, (_, c) => inst.input(c));
		for (let i = 0; i < frames; i++) {
			const t = pos + i;
			const f = Math.fround(440 * Math.fround(Math.pow(2, Math.fround((NOTES[Math.floor(t / 24000) % 4] - 69) / 12))));
			phase += f / RATE;
			phase -= Math.floor(phase);
			const envelope = Math.fround(Math.exp(Math.fround(-(t % 24000) / 4800)));
			const v = Math.fround(Math.fround(0.5 * envelope) * Math.fround(2 * phase - 1));
			for (const b of inputs) b[i] = v;
		}
		inst.process(frames, RATE);
		const o0 = plugin.outputs > 0 ? inst.output(0) : null, o1 = plugin.outputs > 1 ? inst.output(1) : null;
		for (let i = 0; i < frames; i++) {
			left[pos + i] = o0 ? o0[i] : 0;
			right[pos + i] = o1 ? o1[i] : left[pos + i];
		}
		pos += frames;
	}
	const ms = performance.now() - t0;
	let peak = 0, sum = 0, finite = true;
	for (let i = 0; i < FRAMES; i++) {
		finite &&= Number.isFinite(left[i]) && Number.isFinite(right[i]);
		peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
		sum += left[i] * left[i] + right[i] * right[i];
	}
	// unittest.c's writeWav
	const wav = Buffer.alloc(44 + FRAMES * 4);
	wav.write('RIFF', 0); wav.writeUInt32LE(36 + FRAMES * 4, 4); wav.write('WAVEfmt ', 8);
	wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(RATE, 24);
	wav.writeUInt32LE(RATE * 4, 28); wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(FRAMES * 4, 40);
	const q = (v) => Math.trunc(Math.max(-1, Math.min(1, v)) * 32767);
	for (let i = 0; i < FRAMES; i++) { wav.writeInt16LE(q(left[i]), 44 + i * 4); wav.writeInt16LE(q(right[i]), 46 + i * 4); }
	const out = path.join(folder, `${plugin.name}.wav`);
	fs.writeFileSync(out, wav);
	console.log(`  rendered ${out}: peak ${peak.toFixed(3)}, rms ${Math.sqrt(sum / (2 * FRAMES)).toFixed(4)}, ${(100 * ms / 1000 / seconds).toFixed(1)}% of real time`);
	if (!finite) { console.log(`  FAIL: ${plugin.name}: rendered output is not finite`); failures++; }
}
console.log(`${failures ? 'FAILED' : 'ok'}: ${unit.plugins.length} plugins, ${failures} failures`);
process.exit(failures ? 1 : 0);
