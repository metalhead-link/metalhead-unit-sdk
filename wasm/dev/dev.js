// The unit dev page (tools/devserver.mjs, wasm/README.md): one plugin of the unit at a time,
// running in an AudioWorklet (worklet.js), its faceplate through configui's unit-ui.js (or
// plain controls), an input to feed it, keys and Web MIDI to play it, and a reload of the unit
// whenever the server has rebuilt it, keeping the values that were set.
import { UnitModule, MemoryFiles, FLAGS } from '/unit-host.js';

const $ = (id) => document.getElementById(id);
const h = (tag, attrs = {}, ...kids) => {
	const e = document.createElement(tag);
	for (const [k, v] of Object.entries(attrs)) {
		if (v === undefined || v === null || v === false) continue;
		if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
		else if (k === 'class') e.className = v;
		else e.setAttribute(k, v === true ? '' : v);
	}
	for (const k of kids.flat()) if (k !== null && k !== undefined) e.append(k instanceof Node ? k : String(k));
	return e;
};

const state = {
	unit: null,            // UnitModule in this page: plugins, texts, faceplates
	files: [],             // the SD card: [{ path, bytes }]
	pluginName: null,
	values: new Map(),     // name -> value, per plugin, kept across reloads
	ctx: null, node: null, source: null, out: null,
	faceplate: null,
	octave: 4,
	held: new Set(),
	loadedAt: 0,
};

function log(text, kind = '') {
	const line = h('div', { class: kind }, `${new Date().toLocaleTimeString()}  ${text}`);
	$('log').append(line);
	$('log').scrollTop = $('log').scrollHeight;
}

const plugin = () => state.unit?.plugins.find((p) => p.name === state.pluginName);
const visible = (p) => !(p.flags & FLAGS.HIDDEN);
const settable = (p) => !(p.flags & (FLAGS.READONLY | FLAGS.TRIGGER | FLAGS.HIDDEN));
const valuesOf = (name) => {
	if (!state.values.has(name)) state.values.set(name, new Map());
	return state.values.get(name);
};
const textFor = (param, value) => state.unit.text(state.pluginName, param.name, value) ?? String(+value.toFixed(3));

// --- Loading the unit -------------------------------------------------------------------------

async function loadSd() {
	const { root, files } = await (await fetch('/sd.json')).json();
	state.files = await Promise.all(files.map(async (f) => ({ path: f.path, bytes: await (await fetch('/sd' + f.path)).arrayBuffer() })));
	if (root) log(`SD card: ${root}, ${files.length} files`);
}

async function loadUnit() {
	const sd = new MemoryFiles();
	for (const f of state.files) sd.add(f.path, f.bytes);
	const unit = await UnitModule.load(await fetch('/unit.wasm', { cache: 'no-store' }), { files: sd, log: (l) => log(`[unit] ${l}`) });
	const first = !state.unit;
	state.unit = unit;
	state.loadedAt = Date.now();
	$('bundle').textContent = unit.bundle;
	document.title = `${unit.bundle} · unit dev`;
	const select = $('plugin');
	select.replaceChildren(...unit.plugins.map((p) => h('option', { value: p.name }, p.name)));
	const remembered = sessionStorageGet('plugin');
	state.pluginName = unit.plugins.some((p) => p.name === state.pluginName) ? state.pluginName
		: unit.plugins.some((p) => p.name === remembered) ? remembered : unit.plugins[0]?.name;
	select.value = state.pluginName;
	if (!first) log(`reloaded ${unit.bundle}`, 'ok');
	await showPlugin();
}

function sessionStorageGet(k) { try { return sessionStorage.getItem(k); } catch { return null; } }
function sessionStorageSet(k, v) { try { sessionStorage.setItem(k, v); } catch { /* private mode */ } }

// --- The plugin: controls, faceplate, worklet ---------------------------------------------------

async function showPlugin() {
	const p = plugin();
	if (!p) return;
	sessionStorageSet('plugin', p.name);
	$('plugin-name').textContent = p.name;
	$('plugin-meta').textContent = [p.description, `${p.inputs} in · ${p.outputs} out · ${p.params.filter(visible).length} parameters`].filter(Boolean).join(' · ');
	const values = valuesOf(p.name);
	for (const param of p.params) if (!values.has(param.name) && settable(param)) values.set(param.name, param.default);
	await buildFaceplate();
	buildPlainControls();
	await connectNode();
}

let faceplateGeneration = 0;
async function buildFaceplate() {
	const generation = ++faceplateGeneration;
	state.faceplate?.destroy?.();
	state.faceplate = null;
	$('faceplate').replaceChildren();
	const p = plugin();
	const html = !$('plain').checked && window.UnitUI && state.unit.faceplates().includes(p.name) ? await state.unit.faceplate(p.name) : null;
	if (generation !== faceplateGeneration) return;    // another plugin or setting since
	$('plain-controls').hidden = !!html;
	if (!html) {
		if (!window.UnitUI && state.unit.faceplates().length) $('faceplate').append(h('p', { class: 'meta' }, 'No configui next to this repository (devserver --configui): plain controls.'));
		return;
	}
	const values = valuesOf(p.name);
	const fp = new UnitUI.Faceplate({
		frameUrl: '/configui/unit-frame.html', html,
		unit: { name: p.name.toLowerCase(), type: p.name, vendor: p.vendor, version: p.version, description: p.description, inputs: p.inputs, outputs: p.outputs },
		params: p.params, values: Object.fromEntries([...values].map(([n, v]) => [n, { value: v, text: textFor(p.params.find((q) => q.name === n), v) }])),
		theme: UnitUI.THEME,
		adapter: {
			set: (name, value) => { setParam(name, value); fp.param(name, value, textFor(p.params.find((q) => q.name === name), value), false); },
			trigger: (name, value) => state.node?.port.postMessage({ trigger: name, velocity: value }),
			touch: () => {},
			meters: (on) => { state.wantMeters = on; report(); },
		},
		onFail: (why) => { log(`faceplate stopped: ${why}`, 'error'); $('plain-controls').hidden = false; },
		onLog: (text) => log(`[faceplate] ${text}`),
	});
	state.faceplate = fp;
	$('faceplate').append(fp.element);
}

function buildPlainControls() {
	const p = plugin();
	const values = valuesOf(p.name);
	const rows = p.params.filter(visible).map((param) => {
		const out = h('output', {}, '');
		let control;
		if (param.flags & FLAGS.TRIGGER) {
			control = h('button', { class: 'btn', onclick: () => state.node?.port.postMessage({ trigger: param.name }) }, 'Fire');
		} else if (param.flags & FLAGS.READONLY) {
			control = h('span', { class: 'meta' }, 'read-only');
			out.dataset.readonly = param.name;
		} else if (param.flags & FLAGS.ENUM || (param.flags & FLAGS.STEPPED && param.max - param.min <= 24)) {
			control = h('select', { onchange: () => { setParam(param.name, Number(control.value)); out.textContent = textFor(param, Number(control.value)); } },
				...Array.from({ length: param.max - param.min + 1 }, (_, i) => h('option', { value: param.min + i }, textFor(param, param.min + i))));
			control.value = values.get(param.name);
		} else {
			control = h('input', { type: 'range', min: param.min, max: param.max, step: param.flags & FLAGS.STEPPED ? 1 : (param.max - param.min) / 1000,
				oninput: () => { setParam(param.name, Number(control.value)); out.textContent = textFor(param, Number(control.value)); },
				ondblclick: () => { control.value = param.default; control.dispatchEvent(new Event('input')); } });
			control.value = values.get(param.name);
		}
		if (values.has(param.name)) out.textContent = textFor(param, values.get(param.name));
		return h('label', { class: 'control', title: `${param.name}: ${param.min} to ${param.max}, default ${param.default}` },
			h('span', { class: 'name' }, param.module ? `${param.module} / ${param.name}` : param.name), control, out);
	});
	$('plain-controls').replaceChildren(...rows);
}

function setParam(name, value) {
	valuesOf(state.pluginName).set(name, value);
	state.node?.port.postMessage({ set: name, value });
}

// The worklet for the plugin, with the values set so far; replaced on a reload
async function connectNode() {
	if (!state.ctx) return;
	const p = plugin();
	state.node?.disconnect();
	state.node?.port.close();
	const feed = $('feed').value === 'all' ? Infinity : Number($('feed').value);
	const settings = Object.fromEntries([...valuesOf(p.name)].filter(([n]) => settable(p.params.find((q) => q.name === n))));
	const node = new AudioWorkletNode(state.ctx, 'metalhead-unit', {
		numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [Math.max(1, Math.min(2, p.outputs))],
		processorOptions: { module: state.unit.module, plugin: p.name, settings, feed, files: state.files.map((f) => ({ path: f.path, bytes: f.bytes })) },
	});
	node.port.onmessage = ({ data }) => {
		if (data.log) log(`[unit] ${data.log}`);
		if (data.error) log(data.error, 'error');
		if (data.midi) log(`MIDI out ${data.midi.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);
		if (data.meters) {
			state.faceplate?.meters(data.meters.inputs, data.meters.outputs);
			drawMeters(data.meters.outputs);
		}
		if (data.values) {
			for (const [name, value] of Object.entries(data.values)) {
				if (value === undefined) continue;
				const param = p.params.find((q) => q.name === name);
				state.faceplate?.param(name, value, textFor(param, value));
				const out = $('plain-controls').querySelector(`[data-readonly="${CSS.escape(name)}"]`);
				if (out) out.textContent = textFor(param, value);
			}
		}
	};
	node.onprocessorerror = () => log('the unit stopped with an error in the audio thread', 'error');
	state.node = node;
	state.source?.connect(node);
	node.connect(state.out);
	sendTransport();
	report();
}

// Levels always (the output meters), read-only values while there are any
// The transport the unit sees: tempo and playing from the bar; position from the frames played
function sendTransport() {
	const tempo = Math.min(400, Math.max(20, Number($('tempo').value) || 120));
	state.node?.port.postMessage({ transport: { playing: $('playing').checked, tempo, numerator: 4 } });
}

function report() {
	const p = plugin();
	state.node?.port.postMessage({ report: { meters: true, values: p ? p.params.filter((q) => q.flags & FLAGS.READONLY).map((q) => q.name) : [] } });
}

function drawMeters(outputs) {
	const box = $('out-meters');
	if (box.children.length !== outputs.length) box.replaceChildren(...outputs.map(() => h('i')));
	outputs.forEach((db, i) => {
		const n = db === null ? 0 : Math.max(0, Math.min(1, (db + 60) / 66));
		box.children[i].style.setProperty('--level', n.toFixed(3));
		box.children[i].classList.toggle('clip', db !== null && db > -0.1);
	});
}

// --- Audio ----------------------------------------------------------------------------------

async function startAudio() {
	if (state.ctx) {
		await state.ctx.close();
		state.ctx = state.node = state.source = null;
		$('audio').textContent = 'Start audio';
		$('audio').classList.add('primary');
		return;
	}
	state.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
	await state.ctx.audioWorklet.addModule('/worklet.js');
	state.out = new GainNode(state.ctx, { gain: Number($('volume').value) });
	state.out.connect(state.ctx.destination);
	$('audio').textContent = 'Stop audio';
	$('audio').classList.remove('primary');
	log(`audio at ${state.ctx.sampleRate} Hz, ${Math.round((state.ctx.baseLatency + (state.ctx.outputLatency || 0)) * 1000)} ms output latency`);
	await setSource();
	await connectNode();
}

let patternTimer = null;
async function setSource() {
	clearInterval(patternTimer);
	state.source?.disconnect();
	state.source = null;
	if (!state.ctx) return;
	const kind = $('source').value;
	if (kind === 'drone') {
		const osc = new OscillatorNode(state.ctx, { type: 'sawtooth', frequency: 110 });
		state.source = new GainNode(state.ctx, { gain: 0.3 });
		osc.connect(state.source);
		osc.start();
	} else if (kind === 'mic') {
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
			state.source = new MediaStreamAudioSourceNode(state.ctx, { mediaStream: stream });
		} catch (e) {
			log(`no microphone: ${e.message} (it needs https or localhost)`, 'error');
		}
	} else if (kind === 'pattern') {
		// As unittest's render: C3 E3 G3 C4, a note every half second for 0.3 s, a plucked
		// sawtooth at the same pitch into the input and the notes into the unit's MIDI
		const osc = new OscillatorNode(state.ctx, { type: 'sawtooth' });
		const env = new GainNode(state.ctx, { gain: 0 });
		osc.connect(env);
		osc.start();
		state.source = env;
		const notes = [48, 52, 55, 60];
		let n = 0, next = state.ctx.currentTime + 0.1;
		const schedule = () => {
			while (next < state.ctx.currentTime + 0.2) {
				const note = notes[n++ % 4];
				osc.frequency.setValueAtTime(440 * 2 ** ((note - 69) / 12), next);
				env.gain.setValueAtTime(0.5, next);
				env.gain.setTargetAtTime(0, next, 0.1);
				const delay = (next - state.ctx.currentTime) * 1000;
				setTimeout(() => state.node?.port.postMessage({ midi: [0x90, note, 100] }), delay);
				setTimeout(() => state.node?.port.postMessage({ midi: [0x80, note, 0] }), delay + 300);
				next += 0.5;
			}
		};
		schedule();
		patternTimer = setInterval(schedule, 50);
	}
	if (state.source && state.node) state.source.connect(state.node);
}

// --- Keys and MIDI --------------------------------------------------------------------------

const KEYS = 'zsxdcvgbhnjm,l.;/q2w3er5t6y7ui9o0p[=]';
function buildKeys() {
	const box = $('keys');
	box.replaceChildren();
	for (let i = 0; i < 24; i++) {
		const note = state.octave * 12 + i;
		const black = [1, 3, 6, 8, 10].includes(i % 12);
		const key = h('button', { class: 'key' + (black ? ' black' : ''), 'data-note': note, title: noteName(note),
			onpointerdown: (e) => { e.preventDefault(); key.setPointerCapture(e.pointerId); noteOn(note); },
			onpointerup: () => noteOff(note), onpointercancel: () => noteOff(note) }, i % 12 === 0 ? noteName(note) : '');
		box.append(key);
	}
	$('octave').textContent = `C${state.octave - 1}`;
}
const noteName = (n) => ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][n % 12] + (Math.floor(n / 12) - 1);
function noteOn(note, velocity = 100) {
	state.held.add(note);
	state.node?.port.postMessage({ midi: [0x90, note, velocity] });
	document.querySelector(`.key[data-note="${note}"]`)?.classList.add('down');
}
function noteOff(note) {
	if (!state.held.delete(note)) return;
	state.node?.port.postMessage({ midi: [0x80, note, 0] });
	document.querySelector(`.key[data-note="${note}"]`)?.classList.remove('down');
}
const keyNote = (e) => {
	const i = KEYS.indexOf(e.key.toLowerCase());
	return i < 0 || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) ? null : state.octave * 12 + (i < 17 ? i : i - 17 + 12);
};
addEventListener('keydown', (e) => { const n = keyNote(e); if (n !== null && !e.repeat) { noteOn(n); e.preventDefault(); } });
addEventListener('keyup', (e) => { const n = keyNote(e); if (n !== null) noteOff(n); });

async function connectMidi() {
	if (!navigator.requestMIDIAccess) { $('midi-state').textContent = 'no Web MIDI in this browser'; return; }
	try {
		const access = await navigator.requestMIDIAccess();
		const hook = () => {
			const ins = [...access.inputs.values()];
			for (const input of ins) input.onmidimessage = (m) => { if (m.data.length <= 3 && m.data[0] < 0xf0) state.node?.port.postMessage({ midi: [...m.data] }); };
			$('midi-state').textContent = ins.length ? `Web MIDI: ${ins.map((i) => i.name).join(', ')}` : 'Web MIDI: no inputs';
		};
		access.onstatechange = hook;
		hook();
	} catch (e) {
		$('midi-state').textContent = `Web MIDI: ${e.message}`;
	}
}

// --- Rebuilds -------------------------------------------------------------------------------

function listenForBuilds() {
	const events = new EventSource('/events');
	events.onmessage = async (e) => {
		const ev = JSON.parse(e.data);
		const pill = $('build');
		pill.className = 'pill ' + ev.type;
		if (ev.type === 'building') pill.textContent = 'building…';
		if (ev.type === 'failed') { pill.textContent = 'build failed'; log(ev.output.trim(), 'error'); }
		if (ev.type === 'built') {
			pill.textContent = ev.ms ? `built in ${(ev.ms / 1000).toFixed(1)} s` : 'up to date';
			if (ev.at > state.loadedAt && state.unit) await loadUnit().catch((err) => log(`reload failed: ${err.message}`, 'error'));
		}
	};
	events.onerror = () => { $('build').className = 'pill failed'; $('build').textContent = 'dev server gone'; };
}

// --- Start ----------------------------------------------------------------------------------

$('plugin').addEventListener('change', () => { state.pluginName = $('plugin').value; showPlugin(); });
$('plain').addEventListener('change', () => buildFaceplate());
$('audio').addEventListener('click', () => startAudio().catch((e) => log(e.message, 'error')));
$('source').addEventListener('change', () => setSource());
$('feed').addEventListener('change', () => connectNode());
$('tempo').addEventListener('change', sendTransport);
$('playing').addEventListener('change', sendTransport);
$('volume').addEventListener('input', () => { if (state.out) state.out.gain.value = Number($('volume').value); });
$('oct-down').addEventListener('click', () => { state.octave = Math.max(1, state.octave - 1); buildKeys(); });
$('oct-up').addEventListener('click', () => { state.octave = Math.min(8, state.octave + 1); buildKeys(); });
$('clear').addEventListener('click', () => $('log').replaceChildren());

buildKeys();
connectMidi();
try {
	await loadSd();
	await loadUnit();
} catch (e) {
	log(`could not load the unit: ${e.message}`, 'error');
}
listenForBuilds();
window.dev = state;     // for the console, and the test
