// The faceplate kit: controls bound to a unit's parameters through `metalhead` (the bridge
// configui gives every faceplate; see the SDK's doc/faceplates.md). Inlined into each faceplate
// by tools/build-store.py.
//
//   <mh-knob param="cutoff" label="Cutoff" taper="log"></mh-knob>   drag up/down (or sideways),
//        arrow keys, double-tap or double-click for the default; bipolar ranges draw from zero;
//        format="percent" shows a 0..1 parameter as a percentage
//   <mh-switch param="bypass" label="Bypass" accent="sunny"></mh-switch>     min / max
//   <mh-select param="mode" labels="LP,BP,HP,Notch"></mh-select>             one button per step
//   <mh-meter source="out" channel="1"></mh-meter>      a level (in, out), or source="param" param="gr"
//   <mh-value param="gr"></mh-value>                   the value as the unit writes it
//
// MH.value(name), MH.set(name, v), MH.hold(name, on) around a gesture of your own,
// MH.onChange(fn(name)), MH.display(selector, draw(ctx, w, h))
// for curves; MH.levels has the latest meters. Changes made here show at once and go to the
// device at most once per frame; values from elsewhere don't move a control while it's held.
(() => {
  'use strict';
  const mh = window.metalhead;
  const local = new Map();          // name -> value set here, not yet confirmed
  const holding = new Set();        // names under a finger
  const others = new Set();         // names someone else is touching
  const pending = new Map();        // name -> value to send on the next frame
  const changeListeners = new Set();
  const displays = [];
  const controls = new Set();
  let levels = { inputs: [], outputs: [] };
  let wantMeters = false;
  let sendScheduled = false;

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const param = (name) => mh.param(name);

  function value(name) {
    if (local.has(name)) return local.get(name);
    const v = mh.value(name);
    if (v && Number.isFinite(v.value)) return v.value;
    const p = param(name);
    return p ? p.default : 0;
  }

  // The unit's own text for the value, while the reported value is the one shown
  function text(name) {
    const v = mh.value(name);
    if (!v) return null;
    if (!local.has(name)) return v.text;
    const l = local.get(name);
    return Math.abs(v.value - l) <= 1e-6 * Math.max(1, Math.abs(l)) ? v.text : null;
  }

  function changed(name) {
    for (const c of controls) if (!name || c.param === name) c.update();
    for (const fn of changeListeners) {
      try { fn(name); } catch (e) { console.error(e); }
    }
    redraw();
  }

  function flush() {
    sendScheduled = false;
    for (const [name, v] of pending) mh.set(name, v);
    pending.clear();
  }

  function set(name, v) {
    const p = param(name);
    if (!p || !mh.enabled) return;
    v = clamp(v, p.min, p.max);
    if (p.flags & (mh.flags.STEPPED | mh.flags.ENUM)) v = Math.round(v);
    if (v === value(name)) return;
    local.set(name, v);
    pending.set(name, v);
    if (!sendScheduled) {
      sendScheduled = true;
      requestAnimationFrame(flush);
    }
    changed(name);
  }

  function hold(name, on) {
    if (on) holding.add(name); else holding.delete(name);
    mh.touch(name, on);
    // Let go after the unit already confirmed the last value: show its value (and text) again
    if (!on && !pending.has(name) && local.has(name) && text(name) !== null) {
      local.delete(name);
      changed(name);
    }
  }

  // 0..1 along the control for a value, and back. Log tapers for frequencies and times.
  function norm(p, v, taper) {
    if (p.max === p.min) return 0;
    if (taper === 'log' && p.min > 0) return Math.log(v / p.min) / Math.log(p.max / p.min);
    return (v - p.min) / (p.max - p.min);
  }
  function denorm(p, x, taper) {
    x = clamp(x, 0, 1);
    if (taper === 'log' && p.min > 0) return p.min * Math.pow(p.max / p.min, x);
    return p.min + x * (p.max - p.min);
  }

  // A plain fallback text when the unit's own isn't known (a value set here, or the demo)
  function plainText(p, v) {
    if (!p) return '';
    const a = Math.abs(v);
    return String(+(a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : v.toFixed(2)));
  }

  // --- Displays ---------------------------------------------------------------------------

  let redrawScheduled = false;
  function redraw() {
    if (redrawScheduled) return;
    redrawScheduled = true;
    requestAnimationFrame(() => {
      redrawScheduled = false;
      for (const d of displays) d.paint();
    });
  }

  function display(target, draw) {
    const host = typeof target === 'string' ? document.querySelector(target) : target;
    if (!host) return null;
    const canvas = document.createElement('canvas');
    host.append(canvas);
    const d = {
      paint() {
        const w = host.clientWidth;
        const h = host.clientHeight;
        if (!w || !h) return;
        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
          canvas.width = Math.round(w * dpr);
          canvas.height = Math.round(h * dpr);
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);
        draw(ctx, w, h);
      },
    };
    displays.push(d);
    new ResizeObserver(() => d.paint()).observe(host);
    return d;
  }

  // A frequency axis: x position for a frequency between 20 Hz and 20 kHz, and grid lines
  const LOG_SPAN = Math.log(20000 / 20);
  const freqX = (f, w) => (Math.log(f / 20) / LOG_SPAN) * w;
  function frequencyGrid(ctx, w, h, { dbRange = 0, dbStep = 6 } = {}) {
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,255,255,.06)';
    ctx.fillStyle = 'rgba(255,255,255,.28)';
    ctx.font = '9px ' + getComputedStyle(document.body).fontFamily;
    for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
      const x = Math.round(freqX(f, w)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
      if (w > 260 || [100, 1000, 10000].includes(f)) ctx.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), x + 3, h - 4);
    }
    if (dbRange) {
      for (let db = -dbRange; db <= dbRange; db += dbStep) {
        const y = Math.round(h / 2 - (db / dbRange) * (h / 2 - 6)) + 0.5;
        ctx.strokeStyle = db === 0 ? 'rgba(255,255,255,.16)' : 'rgba(255,255,255,.06)';
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      }
    }
  }

  // A curve from y(x) over the display, stroked in `color` with a soft fill towards `baseY`
  function curve(ctx, w, h, yOf, color, baseY) {
    ctx.beginPath();
    for (let x = 0; x <= w; x += 2) {
      const y = yOf(x);
      if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.lineWidth = 2;
    ctx.strokeStyle = color;
    ctx.stroke();
    if (baseY !== undefined) {
      ctx.lineTo(w, baseY);
      ctx.lineTo(0, baseY);
      ctx.closePath();
      ctx.globalAlpha = 0.12;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  }

  const cssColor = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#3ccf9a';

  // --- Controls ---------------------------------------------------------------------------

  const ANGLE = 135;                 // the knob sweeps -135..135 degrees
  const polar = (a, r) => {
    const rad = ((a - 90) * Math.PI) / 180;
    return [50 + r * Math.cos(rad), 50 + r * Math.sin(rad)];
  };
  const arcPath = (from, to, r) => {
    if (Math.abs(to - from) < 0.01) return '';
    const [x1, y1] = polar(from, r);
    const [x2, y2] = polar(to, r);
    return `M${x1.toFixed(2)} ${y1.toFixed(2)} A${r} ${r} 0 ${Math.abs(to - from) > 180 ? 1 : 0} ${to > from ? 1 : 0} ${x2.toFixed(2)} ${y2.toFixed(2)}`;
  };
  const SVG = 'http://www.w3.org/2000/svg';
  const svgEl = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  };

  class Knob extends HTMLElement {
    connectedCallback() {
      if (this.built) return;
      this.built = true;
      this.param = this.getAttribute('param');
      this.taper = this.getAttribute('taper') || 'lin';
      this.setAttribute('tabindex', '0');
      this.setAttribute('role', 'slider');
      const svg = svgEl('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' });
      // A finger on the dial turns it and never scrolls the page: the dial cancels its own touches
      // (kit.css says why not touch-action). Anywhere else the faceplate scrolls as usual.
      const own = (e) => { if (e.cancelable) e.preventDefault(); };
      svg.addEventListener('touchstart', own, { passive: false });
      svg.addEventListener('touchmove', own, { passive: false });
      svg.append(svgEl('path', { class: 'track', d: arcPath(-ANGLE, ANGLE, 40) }));
      this.arc = svgEl('path', { class: 'arc', d: '' });
      svg.append(this.arc);
      svg.append(svgEl('circle', { class: 'cap', cx: 50, cy: 50, r: 29 }));
      this.tick = svgEl('line', { class: 'tick', x1: 50, y1: 50, x2: 50, y2: 26 });
      svg.append(this.tick);
      this.label = document.createElement('span');
      this.label.className = 'mh-label';
      this.label.textContent = this.getAttribute('label') || this.param;
      this.text = document.createElement('span');
      this.text.className = 'mh-text';
      this.append(svg, this.label, this.text);
      this.setAttribute('aria-label', this.label.textContent);

      let start = null;
      let lastTap = 0;
      this.addEventListener('pointerdown', (e) => {
        const p = param(this.param);
        if (!p || !mh.enabled || e.button > 0) return;
        if (e.pointerType !== 'mouse' && !e.target.closest('svg')) return;   // beside the dial: a scroll
        e.preventDefault();
        this.focus({ preventScroll: true });
        this.setPointerCapture(e.pointerId);
        start = { x: e.clientX, y: e.clientY, n: norm(p, value(this.param), this.taper), moved: false };
        this.classList.add('active');
        hold(this.param, true);
      });
      // A drag ends however the button comes up: released here, released elsewhere (lost
      // capture), or a move with no button held (the release went outside this frame).
      this.addEventListener('pointermove', (e) => {
        if (!start) return;
        if (e.pointerType === 'mouse' && !(e.buttons & 1)) return end(e);
        const p = param(this.param);
        const d = (start.y - e.clientY) + (e.clientX - start.x);
        if (Math.abs(d) > 2) start.moved = true;
        // 200 px for the whole range; shift (or a second finger) for fine
        const span = e.shiftKey ? 1000 : 200;
        set(this.param, denorm(p, start.n + d / span, this.taper));
      });
      const end = (e) => {
        if (!start) return;
        const now = performance.now();
        if (!start.moved && e.type === 'pointerup') {
          if (now - lastTap < 350) this.reset();
          lastTap = now;
        }
        start = null;
        this.classList.remove('active');
        hold(this.param, false);
      };
      this.addEventListener('pointerup', end);
      this.addEventListener('pointercancel', end);
      this.addEventListener('lostpointercapture', end);
      this.addEventListener('keydown', (e) => {
        const p = param(this.param);
        if (!p) return;
        const stepped = p.flags & (mh.flags.STEPPED | mh.flags.ENUM);
        const n = norm(p, value(this.param), this.taper);
        const step = stepped ? 1 / Math.max(1, p.max - p.min) : 0.01;
        const moves = { ArrowUp: step, ArrowRight: step, ArrowDown: -step, ArrowLeft: -step, PageUp: 0.1, PageDown: -0.1, Home: -1, End: 1 };
        if (!(e.key in moves)) return;
        e.preventDefault();
        set(this.param, denorm(p, n + moves[e.key], this.taper));
      });
      // The wheel only while focused, so scrolling the page past a knob doesn't turn it
      this.addEventListener('wheel', (e) => {
        if (document.activeElement !== this) return;
        const p = param(this.param);
        if (!p) return;
        e.preventDefault();
        set(this.param, denorm(p, norm(p, value(this.param), this.taper) - e.deltaY / 1500, this.taper));
      }, { passive: false });
      controls.add(this);
      this.update();
    }

    reset() {
      const p = param(this.param);
      if (p) set(this.param, p.default);
    }

    update() {
      const p = param(this.param);
      if (!p) return;
      const v = value(this.param);
      const n = clamp(norm(p, v, this.taper), 0, 1);
      const a = -ANGLE + n * 2 * ANGLE;
      const zero = p.min < 0 && p.max > 0 ? -ANGLE + clamp(norm(p, 0, this.taper), 0, 1) * 2 * ANGLE : -ANGLE;
      this.arc.setAttribute('d', a >= zero ? arcPath(zero, a, 40) : arcPath(a, zero, 40));
      this.tick.setAttribute('transform', `rotate(${a.toFixed(1)} 50 50)`);
      // format="percent": a 0..1 parameter as 0..100 %, for units that print plain numbers
      const t = this.getAttribute('format') === 'percent' ? Math.round(v * 100) + ' %' : text(this.param) || plainText(p, v);
      this.text.textContent = t;
      this.classList.toggle('others', others.has(this.param));
      this.setAttribute('aria-valuemin', p.min);
      this.setAttribute('aria-valuemax', p.max);
      this.setAttribute('aria-valuenow', v);
      this.setAttribute('aria-valuetext', t);
    }
  }

  class Switch extends HTMLElement {
    connectedCallback() {
      if (this.built) return;
      this.built = true;
      this.param = this.getAttribute('param');
      this.setAttribute('role', 'switch');
      this.setAttribute('tabindex', '0');
      const led = document.createElement('span');
      led.className = 'mh-led';
      this.prepend(led);
      if (!this.textContent.trim()) this.append(this.getAttribute('label') || this.param);
      const toggle = () => {
        const p = param(this.param);
        if (!p || !mh.enabled) return;
        set(this.param, value(this.param) > p.min ? p.min : p.max);
      };
      this.addEventListener('click', toggle);
      this.addEventListener('keydown', (e) => {
        if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(); }
      });
      controls.add(this);
      this.update();
    }

    update() {
      const p = param(this.param);
      const on = !!p && value(this.param) > p.min;
      this.classList.toggle('on', on);
      this.setAttribute('aria-checked', on);
    }
  }

  class Select extends HTMLElement {
    connectedCallback() {
      if (this.built) return;
      this.built = true;
      this.param = this.getAttribute('param');
      this.setAttribute('role', 'radiogroup');
      this.labels = (this.getAttribute('labels') || '').split(',').map((s) => s.trim()).filter(Boolean);
      controls.add(this);
      this.update();
    }

    build(p) {
      this.replaceChildren();
      this.buttons = [];
      for (let v = p.min; v <= p.max; v++) {
        const b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('role', 'radio');
        const led = document.createElement('span');
        led.className = 'mh-led';
        b.append(led, this.labels[v - p.min] || String(v));
        b.addEventListener('click', () => set(this.param, v));
        this.append(b);
        this.buttons.push(b);
      }
    }

    update() {
      const p = param(this.param);
      if (!p) return;
      if (!this.buttons) this.build(p);
      const v = Math.round(value(this.param));
      this.buttons.forEach((b, i) => {
        b.classList.toggle('on', p.min + i === v);
        b.setAttribute('aria-checked', p.min + i === v);
      });
    }
  }

  // dBFS to 0..1 on a meter: -60 at the bottom, +6 at the top, linear in dB
  const meterPosition = (db) => (db === null || !Number.isFinite(db) ? 0 : clamp((db + 60) / 66, 0, 1));

  class Meter extends HTMLElement {
    connectedCallback() {
      if (this.built) return;
      this.built = true;
      this.source = this.getAttribute('source') || 'out';
      this.channel = Math.max(1, parseInt(this.getAttribute('channel') || '1', 10)) - 1;
      this.param = this.source === 'param' ? this.getAttribute('param') : null;
      this.bar = document.createElement('i');
      this.append(this.bar);
      this.shown = 0;
      if (this.source !== 'param') {
        wantMeters = true;
        if (mhReady) mh.meters(true);
      }
      controls.add(this);
      this.update();
    }

    update() {
      let n;
      if (this.param) {
        const p = param(this.param);
        n = p ? clamp(norm(p, value(this.param)), 0, 1) : 0;
      } else {
        const list = this.source === 'in' ? levels.inputs : levels.outputs;
        n = meterPosition(list[this.channel] ?? null);
      }
      // falls back slowly, rises at once
      this.shown = n >= this.shown ? n : this.shown + (n - this.shown) * 0.25;
      const horizontal = this.getAttribute('orientation') === 'horizontal';
      this.bar.style[horizontal ? 'width' : 'height'] = (this.shown * 100).toFixed(1) + '%';
    }
  }

  class Value extends HTMLElement {
    connectedCallback() {
      if (this.built) return;
      this.built = true;
      this.param = this.getAttribute('param');
      controls.add(this);
      this.update();
    }

    update() {
      const p = param(this.param);
      this.textContent = p ? text(this.param) || plainText(p, value(this.param)) : '';
    }
  }

  // The knob cap's shading, once per page
  const defs = svgEl('svg', { width: 0, height: 0, style: 'position:absolute', 'aria-hidden': 'true' });
  const gradient = svgEl('radialGradient', { id: 'mh-cap', cx: '40%', cy: '30%', r: '75%' });
  gradient.append(svgEl('stop', { offset: '0%', 'stop-color': '#4a4b51' }), svgEl('stop', { offset: '100%', 'stop-color': '#1d1e21' }));
  defs.append(svgEl('defs', {}));
  defs.firstChild.append(gradient);
  document.body.prepend(defs);

  let mhReady = false;
  mh.ready.then(() => {
    mhReady = true;
    if (wantMeters) mh.meters(true);
    changed(null);
  });
  mh.on('param', (name) => {
    // While a finger is on it the control shows what is set here (a confirmation brings the
    // unit's text); after that, the value the unit reports.
    if (!holding.has(name) && !pending.has(name)) local.delete(name);
    changed(name);
  });
  mh.on('touch', (name, on) => {
    if (on) others.add(name); else others.delete(name);
    changed(name);
  });
  mh.on('state', () => changed(null));
  mh.on('meters', (m) => {
    levels = m;
    for (const c of controls) if (c instanceof Meter) c.update();
    for (const fn of meterListeners) fn(m);
  });
  const meterListeners = new Set();

  customElements.define('mh-knob', Knob);
  customElements.define('mh-switch', Switch);
  customElements.define('mh-select', Select);
  customElements.define('mh-meter', Meter);
  customElements.define('mh-value', Value);

  window.MH = Object.freeze({
    value, text, set, hold, param, norm, denorm, display, redraw, frequencyGrid, curve, freqX, cssColor,
    get levels() { return levels; },
    onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
    onMeters(fn) {
      meterListeners.add(fn);
      if (!wantMeters) { wantMeters = true; if (mhReady) mh.meters(true); }
      return () => meterListeners.delete(fn);
    },
  });
})();
