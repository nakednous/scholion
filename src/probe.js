/**
 * @file The probe transport — one headless Chromium over CDP, and the check runner.
 * @license AGPL-3.0-only
 *
 * A site's browser probe needs three things from this package and nothing else:
 * a Chromium at device scale factor 1 with its own profile and no extensions, a
 * session over Node's own WebSocket with the calls a page needs — evaluate,
 * navigate, wait for, and real keyboard and pointer input — and a results list
 * that prints one line a check. What a site asserts stays in that site's probe:
 * this file carries no claim about any page, and nothing here imports the
 * generator or needs a GPU.
 *
 * The flags are the site's: `launch({ flags: ['--enable-unsafe-webgpu'] })` adds
 * what a WebGPU site needs, and a p5 site keeps the SwiftShader default.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Wait, in milliseconds. */
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Bytes, for a report line. */
export const k = (n) => `${(n / 1024).toFixed(1)} kB`;

/** A `--name value` option from this process's arguments. */
export const opt = (name, fallback = null) => {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const CANDIDATES = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'chrome'];

/** The browser binary: `CHROME_BIN` if set, else the first one on PATH. */
export function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const bin of CANDIDATES) {
    const r = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (!r.error && r.status === 0) return bin;
  }
  return null;
}

/** The recording seam every page gets before its own scripts run. */
export const PROBE_SCRIPT = `
  window.__probe = { editorAt: null, editors: 0, seen: 0, errors: [], console: [] };
  addEventListener('error', (e) => window.__probe.errors.push(String((e && e.message) || e)));
  addEventListener('unhandledrejection', (e) => window.__probe.errors.push('rejection: ' + ((e.reason && e.reason.message) || e.reason)));
  const tick = () => {
    const n = document.querySelectorAll('.cm-editor').length;
    if (n) {
      if (window.__probe.editorAt === null) window.__probe.editorAt = performance.now();
      window.__probe.editors = n;
      window.__probe.seen = Math.max(window.__probe.seen, n);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // The /__broken/ prefix: the editor's insertion throws, so the adapter's own
  // failure path runs and the runner has to carry its marker up to the figure.
  if (location.pathname.startsWith('/__broken/')) {
    for (const name of ['appendChild', 'insertBefore']) {
      const original = Node.prototype[name];
      Node.prototype[name] = function (node, ...rest) {
        const intoEditor = this.closest && this.closest('.editor');
        if (intoEditor && node instanceof Element) throw new Error('forced mount failure');
        return original.call(this, node, ...rest);
      };
    }
  }
`;

/**
 * A headless browser at device scale factor 1, its own profile, extensions off.
 * @param {{ flags?: string[], profilePrefix?: string, width?: number, height?: number }} [options]
 *        flags: the site's own Chromium flags, added to the transport's.
 * @returns {Promise<object>} evaluate, navigate, waitFor, key, type, click,
 *          screenshot, settle, close, KEYS, events.
 */
export async function launch({ flags = [], profilePrefix = 'scholion-probe-', width = 1400, height = 1000 } = {}) {
  const bin = findChrome();
  if (!bin) throw new Error('[probe] no Chromium found — set CHROME_BIN to one.');
  const profile = mkdtempSync(join(tmpdir(), profilePrefix));
  const proc = spawn(bin, [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--enable-unsafe-swiftshader',
    '--disable-extensions',
    ...flags,
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--force-device-scale-factor=1', `--window-size=${width},${height}`,
    '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });

  const file = join(profile, 'DevToolsActivePort');
  let lines = null;
  for (let i = 0; i < 200 && !lines; i++) {
    await sleep(50);
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf8').split('\n');
      if (text[0] && text[1]) lines = text;
    }
  }
  if (!lines) { proc.kill(); throw new Error('[probe] Chromium did not open its debugging port.'); }

  const ws = new WebSocket(`ws://127.0.0.1:${lines[0]}${lines[1]}`);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('[probe] the CDP socket refused.')); });

  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onmessage = (message) => {
    const msg = JSON.parse(message.data);
    if (!msg.id) { events.push(msg); return; }
    if (!pending.has(msg.id)) return;
    const { ok, fail } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? fail(new Error(JSON.stringify(msg.error))) : ok(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, fail) => {
    const n = ++id;
    pending.set(n, { ok, fail });
    ws.send(JSON.stringify(sessionId ? { id: n, method, params, sessionId } : { id: n, method, params }));
  });

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const at$ = (method, params) => send(method, params, sessionId);
  await at$('Page.enable');
  await at$('Runtime.enable');
  await at$('Page.addScriptToEvaluateOnNewDocument', { source: PROBE_SCRIPT });

  /** Evaluate a page expression and return its JSON value. */
  async function evaluate(expression) {
    const r = await at$('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || 'evaluation failed');
    return r.result.value;
  }

  /** Navigate and wait for the page's load event. */
  async function navigate(url, timeout = 15000) {
    await at$('Page.navigate', { url });
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate('document.readyState').catch(() => 'loading') === 'complete') return;
      await sleep(40);
    }
    throw new Error(`[probe] ${url} did not load`);
  }

  /** Poll an expression until it is truthy, or throw. */
  async function waitFor(expression, description, timeout = 8000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await evaluate(expression).catch(() => false)) return;
      await sleep(40);
    }
    throw new Error(`[probe] timed out waiting for ${description}`);
  }

  const MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8 };

  /** A real key press: down, then up, with the modifier bits Chromium expects. */
  async function key({ key: name, code, vk, modifiers = [], text }) {
    const mask = modifiers.reduce((m, one) => m | (MODIFIERS[one] ?? 0), 0);
    const base = { key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: mask };
    await at$('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) });
    await at$('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  const KEYS = {
    enter: { key: 'Enter', code: 'Enter', vk: 13 },
    tab: { key: 'Tab', code: 'Tab', vk: 9 },
    a: { key: 'a', code: 'KeyA', vk: 65 },
    y: { key: 'y', code: 'KeyY', vk: 89 },
    z: { key: 'z', code: 'KeyZ', vk: 90 },
    home: { key: 'Home', code: 'Home', vk: 36 },
    escape: { key: 'Escape', code: 'Escape', vk: 27 },
  };

  /** One printable character through the keyboard, the way a browser types it. */
  const type = (char) => key({
    key: char, code: `Key${char.toUpperCase()}`, vk: char.toUpperCase().charCodeAt(0),
    text: char, modifiers: char === char.toUpperCase() ? ['shift'] : [],
  });

  /** Click an element by dispatching a real mouse press and release on it. */
  async function click(selector, index = 0) {
    const found = await evaluate(`(() => {
      const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}];
      if (!el) return { error: 'missing' };
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return { error: 'no box' };
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      const hit = document.elementFromPoint(x, y);
      return { x, y, hit: Boolean(hit && (hit === el || el.contains(hit))),
               tag: el.tagName + '.' + el.className, hitTag: hit ? hit.tagName + '.' + hit.className : 'none',
               box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)] };
    })()`);
    if (found.error) throw new Error(`[probe] ${selector}[${index}]: ${found.error}`);
    if (!found.hit) {
      throw new Error(`[probe] ${selector}[${index}] is at [${found.box}] but ${found.hitTag} is on top of it`);
    }
    const point = { x: found.x, y: found.y, button: 'left', clickCount: 1 };
    await at$('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
    await at$('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    await at$('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  }

  async function screenshot(path) {
    const { data } = await at$('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path, Buffer.from(data, 'base64'));
  }

  /** Give the engine the frames it needs to settle. */
  async function settle(frames = 3) {
    await evaluate(`new Promise((done) => {
      let n = 0;
      const step = () => (++n >= ${frames} ? done(true) : requestAnimationFrame(step));
      requestAnimationFrame(step);
    })`);
  }

  async function close() {
    try { ws.close(); } catch (_) { /* already gone */ }
    proc.kill();
    await sleep(100);
    try { rmSync(profile, { recursive: true, force: true }); } catch (_) { /* a busy profile is the OS's */ }
  }

  return { evaluate, navigate, waitFor, key, type, click, screenshot, settle, close, KEYS, events };
}

// ── The check runner ────────────────────────────────────────────────────────

/** Every check this process ran, in order. */
export const results = [];

/** Record one check and print its line. */
export function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? '✔' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
}

/** The checks that failed. */
export const failed = () => results.filter((r) => !r.ok);
