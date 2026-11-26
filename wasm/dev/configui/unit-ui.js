// unit-ui.js — runs a unit's own user interface (its faceplate: responsive HTML/JS) in a
// sandboxed frame, and is the only way it reaches anything. Used by configui's Parameters panel
// and by metalhead.link's store (which drives it with a demo instead of a device).
//
// The faceplate runs in unit-frame.html inside <iframe sandbox="allow-scripts">: an opaque
// origin without cookies, storage, popups, forms, modals or top navigation, and (served by
// metalhead-connect) a Content-Security-Policy without any network access. It talks to this
// page over one MessagePort. Everything that comes in is checked here: known messages only,
// parameters of this unit only, values in range, a rate limit, a size limit; a faceplate that
// floods, doesn't start or stops answering is removed and onFail() says why, so the page can
// fall back to its generic controls.
//
// The sandbox can't stop every way out (WebRTC isn't covered by CSP), so a faceplate is only
// given what is already its own: its parameters, values and levels. Never the account, the
// room, the device, the config or other units.
//
// Protocol on the port (api 1), page -> faceplate:
//   hello {api, unit, params, values, enabled, reason, theme, demo}   param {name, value, text, remote}
//   state {enabled, reason}   touch {name, on}   meters {inputs, outputs}   theme {theme}   ping {n}
// faceplate -> page:
//   ready {api}   set {name, value}   trigger {name, value}   touch {name, on}   meters {on}
//   resize {height}   log {text}   pong {n}
(function (exports) {
  'use strict';

  const FLAGS = { STEPPED: 1 << 0, HIDDEN: 1 << 2, READONLY: 1 << 3, ENUM: 1 << 16, TRIGGER: 1 << 24 };
  const READY_TIMEOUT_MS = 8000;      // no 'ready' by then: it didn't start
  const PING_MS = 2000;
  const PONG_TIMEOUT_MS = 8000;       // while the page is visible
  const RATE = 120;                   // messages a second, sustained
  const BURST = 240;
  const MAX_DROPPED = 2000;           // dropped by the rate limit: a faceplate that floods is removed
  const MIN_HEIGHT = 48;
  const MAX_HEIGHT = 2400;
  const LOG_RATE = 5;                 // log lines a second

  // The rack's colours (configui and the studio share them), as CSS variables --mh-<name> in the frame.
  const THEME = {
    mode: 'dark',
    colors: {
      panel: '#1c1d20', panelHi: '#2b2c30', edge: '#0c0c0d', grid: '#2c2d31',
      ink: '#dedcd4', muted: '#8a8880', faint: '#5d5c57',
      mint: '#3ccf9a', sunny: '#ffb938', coral: '#ff7a5c', blue: '#4fa3ff', ledOff: '#3a3b3f',
      lcdBg: '#0e1912', lcdInk: '#8fe3a0', lcdDim: '#4f7d59', mintInk: '#12352a',
    },
    fonts: [],
  };

  // Fonts go in as bytes: the frame can't fetch anything. Loaded once per page.
  const fontCache = new Map();
  function loadFont(url, family, weight) {
    if (!fontCache.has(url)) {
      fontCache.set(url, fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).then(
        (data) => (data ? { family, weight, data } : null), () => null));
    }
    return fontCache.get(url);
  }

  const isPlain = (m) => m !== null && typeof m === 'object' && !Array.isArray(m);

  class Faceplate {
    // frameUrl: unit-frame.html. html: the faceplate. unit: {name, type, vendor, version,
    // description, inputs, outputs}. params: [{id, name, module, flags, min, max, default}].
    // values: Map or object name -> {value, text}. adapter: {set(name, value), trigger(name,
    // value), touch(name, on), meters(on)}; set and trigger get checked, clamped values.
    constructor({ frameUrl, html, unit, params, values, enabled = true, reason = null, theme = THEME, demo = false, adapter, onFail, onLog }) {
      this.html = html;
      this.unit = { ...unit };
      this.params = params.filter((p) => !(p.flags & FLAGS.HIDDEN)).map((p) => ({
        id: p.id, name: p.name, module: p.module || '', flags: p.flags, min: p.min, max: p.max, default: p.default,
      }));
      this.byName = new Map(this.params.map((p) => [p.name, p]));
      this.values = new Map(values instanceof Map ? values : Object.entries(values || {}));
      this.enabled = enabled;
      this.reason = reason;
      this.theme = theme;
      this.demo = demo;
      this.adapter = adapter;
      this.onFail = onFail || (() => {});
      this.onLog = onLog || (() => {});
      this.port = null;
      this.ready = false;
      this.failed = false;
      this.loads = [];
      this.readyTimer = null;
      this.wantsMeters = false;
      this.touched = new Set();
      this.tokens = BURST;
      this.tokensAt = performance.now();
      this.dropped = 0;
      this.logTokens = LOG_RATE;
      this.resizes = [];
      this.lastPong = 0;
      this.timers = [];

      const f = document.createElement('iframe');
      f.setAttribute('sandbox', 'allow-scripts');
      f.setAttribute('allow', '');
      f.setAttribute('referrerpolicy', 'no-referrer');
      f.setAttribute('title', `${unit.name}: ${unit.type} faceplate`);
      f.className = 'faceplate';
      f.style.cssText = `display:block;width:100%;border:0;height:${MIN_HEIGHT}px;color-scheme:dark;background:transparent`;
      f.addEventListener('load', () => this.loaded());
      f.src = frameUrl;
      this.element = f;
      this.visibility = () => { if (!document.hidden) this.lastPong = performance.now(); };
      document.addEventListener('visibilitychange', this.visibility);
      this.timers.push(setInterval(() => this.heartbeat(), PING_MS));
    }

    // The frame loaded unit-frame.html: (re)start the faceplate in it. Moving the iframe in the
    // page reloads it, and so does the faceplate navigating its frame (CSP only lets it load this
    // same page), so a load is a restart; a frame that keeps reloading is removed.
    loaded() {
      if (this.failed) return;
      const now = performance.now();
      this.loads = (this.loads || []).filter((t) => now - t < 10000);
      if (this.loads.length >= 4) return this.fail('it keeps reloading');
      this.loads.push(now);
      if (this.port) this.port.close();
      this.ready = false;
      clearTimeout(this.readyTimer);
      this.readyTimer = setTimeout(() => { if (!this.ready) this.fail('it didn’t start'); }, READY_TIMEOUT_MS);
      const channel = new MessageChannel();
      this.port = channel.port1;
      this.port.onmessage = (e) => this.receive(e.data);
      this.element.contentWindow.postMessage({ t: 'load', html: this.html }, '*', [channel.port2]);
    }

    post(m) {
      if (this.ready && !this.failed) this.port.postMessage(m);
    }

    // Token bucket over every message the faceplate sends.
    admit() {
      const now = performance.now();
      this.tokens = Math.min(BURST, this.tokens + ((now - this.tokensAt) / 1000) * RATE);
      this.logTokens = Math.min(LOG_RATE, this.logTokens + ((now - this.tokensAt) / 1000) * LOG_RATE);
      this.tokensAt = now;
      if (this.tokens < 1) {
        if (++this.dropped > MAX_DROPPED) this.fail('it sent too many messages');
        return false;
      }
      this.tokens -= 1;
      return true;
    }

    // A value for parameter p: a finite number, in range, whole for stepped parameters
    clamp(p, v) {
      if (typeof v !== 'number' || !Number.isFinite(v)) return null;
      v = Math.min(p.max, Math.max(p.min, v));
      return p.flags & (FLAGS.STEPPED | FLAGS.ENUM) ? Math.round(v) : v;
    }

    receive(m) {
      if (this.failed || !isPlain(m) || typeof m.t !== 'string' || !this.admit()) return;
      const p = typeof m.name === 'string' ? this.byName.get(m.name) : null;
      switch (m.t) {
        case 'ready':
          if (this.ready) return;
          this.ready = true;
          clearTimeout(this.readyTimer);
          this.lastPong = performance.now();
          this.port.postMessage({
            t: 'hello', api: 1, unit: this.unit, params: this.params, values: Object.fromEntries(this.values),
            enabled: this.enabled, reason: this.reason, theme: this.theme, demo: this.demo,
          });
          // A restarted faceplate asks again
          if (this.wantsMeters) { this.wantsMeters = false; this.adapter.meters?.(false); }
          this.releaseTouches();
          break;
        case 'set': {
          if (!this.enabled || !p || p.flags & (FLAGS.READONLY | FLAGS.TRIGGER)) return;
          const v = this.clamp(p, m.value);
          if (v !== null) this.adapter.set(p.name, v);
          break;
        }
        case 'trigger': {
          if (!this.enabled || !p || !(p.flags & FLAGS.TRIGGER)) return;
          const v = this.clamp(p, m.value === null || m.value === undefined ? p.max : m.value);
          if (v !== null) this.adapter.trigger(p.name, v);
          break;
        }
        case 'touch':
          if (!p || p.flags & FLAGS.READONLY) return;
          if (m.on === true && !this.touched.has(p.name)) {
            if (this.touched.size >= 10) return;
            this.touched.add(p.name);
            this.adapter.touch?.(p.name, true);
          } else if (m.on === false && this.touched.delete(p.name)) {
            this.adapter.touch?.(p.name, false);
          }
          break;
        case 'meters':
          if (typeof m.on !== 'boolean' || m.on === this.wantsMeters) return;
          this.wantsMeters = m.on;
          this.adapter.meters?.(m.on);
          break;
        case 'resize': {
          if (typeof m.height !== 'number' || !Number.isFinite(m.height)) return;
          // A faceplate whose height depends on the frame's keeps growing: stop following it.
          const now = performance.now();
          this.resizes = this.resizes.filter((t) => now - t < 1000);
          if (this.resizes.length >= 20) return;
          this.resizes.push(now);
          this.element.style.height = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, m.height))) + 'px';
          break;
        }
        case 'log':
          if (typeof m.text !== 'string' || this.logTokens < 1) return;
          this.logTokens -= 1;
          this.onLog(m.text.slice(0, 200).replace(/[\u0000-\u001f\u007f]/g, ' '));
          break;
        case 'pong':
          this.lastPong = performance.now();
          break;
      }
    }

    heartbeat() {
      if (document.hidden || !this.ready) return;
      if (performance.now() - this.lastPong > PONG_TIMEOUT_MS) return this.fail('it stopped responding');
      this.post({ t: 'ping', n: Date.now() });
    }

    // From the page: a value of this unit changed. remote: not this faceplate's own change.
    param(name, value, text, remote = true) {
      if (!this.byName.has(name)) return;
      this.values.set(name, { value, text });
      this.post({ t: 'param', name, value, text, remote });
    }

    setState(enabled, reason = null) {
      if (enabled === this.enabled && reason === this.reason) return;
      this.enabled = enabled;
      this.reason = reason;
      if (!enabled) this.releaseTouches();
      this.post({ t: 'state', enabled, reason });
    }

    // Someone else's finger on a parameter
    touch(name, on) {
      if (this.byName.has(name)) this.post({ t: 'touch', name, on: !!on });
    }

    // Levels in dBFS (null where unknown), per input and output channel
    meters(inputs, outputs) {
      if (this.wantsMeters) this.post({ t: 'meters', inputs, outputs });
    }

    setTheme(theme) {
      this.theme = theme;
      this.post({ t: 'theme', theme });
    }

    releaseTouches() {
      for (const name of this.touched) this.adapter.touch?.(name, false);
      this.touched.clear();
    }

    fail(reason) {
      if (this.failed) return;
      this.destroy();
      this.failed = true;
      this.onFail(reason);
    }

    destroy() {
      for (const t of this.timers) clearInterval(t);
      this.timers = [];
      clearTimeout(this.readyTimer);
      document.removeEventListener('visibilitychange', this.visibility);
      if (this.wantsMeters) this.adapter.meters?.(false);
      this.wantsMeters = false;
      this.releaseTouches();
      if (this.port) this.port.close();
      this.port = null;
      this.ready = false;
      this.failed = true;
      this.element.remove();
    }
  }

  // Keeps `container`'s children equal to `nodes`, in order, without taking out a node that is
  // already in place: an iframe that is removed and put back reloads.
  function reconcile(container, nodes) {
    const keep = new Set(nodes);
    for (const c of [...container.children]) if (!keep.has(c)) c.remove();
    nodes.forEach((n, i) => {
      if (container.children[i] !== n) container.insertBefore(n, container.children[i] || null);
    });
  }

  exports.UnitUI = { Faceplate, THEME, FLAGS, loadFont, reconcile };
})(typeof module !== 'undefined' ? module.exports : window);
