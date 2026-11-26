#!/usr/bin/env node
// devserver.mjs — the WebAssembly dev page (`make dev`, wasm/README.md): hear a unit, play it,
// see its faceplate drive the real code, and have it rebuilt and reloaded on every save.
//
//   node tools/devserver.mjs --wasm build/wasm/stock.wasm [--watch .] [--make "make wasm"]
//                            [--configui <dir>] [--sd <folder>] [--port 8090] [--host 127.0.0.1]
//
// Serves the page (wasm/dev/), unit-host.js and worklet.js, the unit (/unit.wasm), configui's
// unit-ui.js and unit-frame.html for faceplates (--configui, metalhead-firmware's host/configui
// next to the unit's or the SDK's repository, else the copy in wasm/dev/configui), a folder as the SD card
// (--sd, else $METALHEAD_SD_ROOT, else ~/Music/metalhead, as the DAW plugins). Watches --watch
// for changed sources and faceplates, runs --make, and tells the page over /events: building,
// built (it reloads the unit, keeping its values) or failed (with the compiler's output).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const SDK = path.resolve(import.meta.dirname, '..');
const opts = { watch: '.', make: 'make wasm', port: 8090, host: '127.0.0.1' };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
	const key = argv[i].replace(/^--/, '');
	if (!['wasm', 'watch', 'make', 'configui', 'sd', 'port', 'host'].includes(key)) usage();
	opts[key] = argv[++i];
}
function usage() {
	console.error('usage: devserver.mjs --wasm <unit.wasm> [--watch <dir>] [--make <command>] [--configui <dir>] [--sd <folder>] [--port 8090] [--host 127.0.0.1]');
	process.exit(2);
}
if (!opts.wasm) usage();
const wasmFile = path.resolve(opts.wasm);
const watchDir = path.resolve(opts.watch);
const configui = [opts.configui, process.env.CONFIGUI_ROOT,
	path.join(watchDir, '../metalhead-firmware/host/configui'), path.join(SDK, '../metalhead-firmware/host/configui'), path.join(SDK, 'wasm/dev/configui')]
	.filter(Boolean).map((d) => path.resolve(d)).find((d) => fs.existsSync(path.join(d, 'unit-frame.html')));
const sd = [opts.sd, process.env.METALHEAD_SD_ROOT, path.join(os.homedir(), 'Music/metalhead')]
	.filter(Boolean).map((d) => path.resolve(d)).find((d) => fs.existsSync(d));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
	'.wasm': 'application/wasm', '.json': 'application/json', '.wav': 'audio/wav', '.svg': 'image/svg+xml' };
const SD_LIMIT = 64 * 1024 * 1024;     // what the page loads into the unit's memory at most

// The SD card folder as a list of files, for the page to load (secrets left out, as on the device)
function sdFiles() {
	if (!sd) return [];
	const out = [];
	let total = 0;
	const walk = (dir, rel) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			if (e.name.startsWith('.') || /\.key$|^connect-pair\.txt$|^wifi\.txt$/.test(e.name)) continue;
			const full = path.join(dir, e.name), r = `${rel}/${e.name}`;
			if (e.isDirectory()) walk(full, r);
			else if (e.isFile()) {
				const size = fs.statSync(full).size;
				if (total + size > SD_LIMIT) continue;
				total += size;
				out.push({ path: r, size });
			}
		}
	};
	walk(sd, '');
	return out;
}

// Server-sent events to every open page
const pages = new Set();
let lastEvent = { type: 'built', at: 0 };
function tell(event) {
	lastEvent = event;
	for (const res of pages) res.write(`data: ${JSON.stringify(event)}\n\n`);
}

function send(res, file, extra = {}) {
	if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404).end('not found'); return; }
	res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store', ...extra });
	fs.createReadStream(file).pipe(res);
}
const inside = (root, rel) => { const f = path.resolve(root, '.' + path.posix.normalize('/' + rel)); return f.startsWith(root + path.sep) ? f : null; };

const server = http.createServer((req, res) => {
	const url = decodeURIComponent(new URL(req.url, 'http://x').pathname);
	if (url === '/') return send(res, path.join(SDK, 'wasm/dev/index.html'));
	if (url.startsWith('/dev/')) return send(res, inside(path.join(SDK, 'wasm/dev'), url.slice(4)));
	if (url === '/unit-host.js' || url === '/worklet.js') return send(res, path.join(SDK, 'wasm', url));
	if (url === '/unit.wasm') return send(res, wasmFile);
	if (url === '/configui/unit-ui.js' || url === '/configui/unit-frame.html') {
		// as metalhead-connect serves the frame: its own sandbox, no network for the faceplate
		const frame = url.endsWith('.html') ? { 'content-security-policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:" } : {};
		return send(res, configui && path.join(configui, url.slice(10)), frame);
	}
	if (url === '/sd.json') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); return res.end(JSON.stringify({ root: sd ?? null, files: sdFiles() })); }
	if (url.startsWith('/sd/')) return send(res, sd && inside(sd, url.slice(3)));
	if (url === '/info.json') {
		res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
		return res.end(JSON.stringify({ wasm: path.relative(process.cwd(), wasmFile), watch: watchDir, make: opts.make, configui: configui ?? null, sd: sd ?? null }));
	}
	if (url === '/events') {
		res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
		res.write(`data: ${JSON.stringify(lastEvent)}\n\n`);
		pages.add(res);
		req.on('close', () => pages.delete(res));
		return;
	}
	res.writeHead(404).end('not found');
});

// Rebuild on a saved source or faceplate; a build already running gets one more after it
let building = false, again = false, timer = null;
function build() {
	if (building) { again = true; return; }
	building = true;
	tell({ type: 'building' });
	const started = Date.now();
	const child = spawn(opts.make, { shell: true, cwd: process.cwd() });
	let output = '';
	child.stdout.on('data', (d) => { output += d; });
	child.stderr.on('data', (d) => { output += d; });
	child.on('close', (code) => {
		building = false;
		const ms = Date.now() - started;
		if (code === 0) { console.log(`built in ${ms} ms`); tell({ type: 'built', at: Date.now(), ms }); }
		else { console.log(`build failed (${code})\n${output.slice(-4000)}`); tell({ type: 'failed', output: output.slice(-8000) }); }
		if (again) { again = false; build(); }
	});
}
const SOURCE = /\.(c|cc|cpp|h|hpp|html|css|js|mk)$|(^|\/)Makefile$/;
fs.watch(watchDir, { recursive: true }, (_event, name) => {
	if (!name || /(^|\/)(build[^/]*|node_modules|\.git)\//.test(name) || !SOURCE.test(name)) return;
	clearTimeout(timer);
	timer = setTimeout(build, 250);
});

server.listen(Number(opts.port), opts.host, () => {
	console.log(`unit dev page: http://${opts.host}:${opts.port}/   (${path.relative(process.cwd(), wasmFile)})`);
	console.log(`  rebuilds with "${opts.make}" when ${watchDir} changes`);
	console.log(`  faceplates: ${configui ?? 'no configui found (--configui): plain controls'}`);
	console.log(`  SD card: ${sd ?? 'none (--sd <folder>)'}`);
});
