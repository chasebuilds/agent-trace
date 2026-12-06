// Drive a local headless Edge or Chrome over the DevTools protocol, using only Node
// built-ins (Node 22+ has a global WebSocket). Makes the README media and checks for
// console errors. Not part of the app or the test suite. Serve docs/ first:
//   node tools/serve.mjs 8000
//
// node tools/capture.mjs shot <url> <out.png> [width] [height] [scale]   (env SETUP=js, DARK=1)
// node tools/capture.mjs hero <url> <outdir>                             (frames for the GIF)
// node tools/capture.mjs perf <url>                                      (load and redraw timings)
// node tools/capture.mjs interact <url>                                  (input smoke test)
//
// GIF: hero frames at 1280x720, then ffmpeg at 12 fps:
//   ffmpeg -framerate 12 -i f%04d.png -vf "scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" hero.gif
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const env = process.env;
const BROWSERS = [
  env.BROWSER,
  ...[env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean).flatMap((root) => [
    join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ]),
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch(width, height) {
  const exe = BROWSERS.find((p) => existsSync(p));
  if (!exe) throw new Error('no Chromium-based browser found; set BROWSER');
  const port = 9300 + Math.floor(Math.random() * 500);
  const profile = mkdtempSync(join(tmpdir(), 'trace-cap-'));
  const args = [
    '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
    '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--window-size=${width},${height}`,
    'about:blank',
  ];
  const proc = spawn(exe, args, { stdio: 'ignore' });
  let ws;
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page');
      if (page) { ws = page.webSocketDebuggerUrl; break; }
    } catch { /* not up yet */ }
    await sleep(150);
  }
  if (!ws) { proc.kill(); throw new Error('browser did not start'); }
  const sock = new WebSocket(ws);
  await new Promise((res, rej) => { sock.onopen = res; sock.onerror = rej; });
  let id = 0;
  const pending = new Map();
  const errors = [];
  sock.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message)); else res(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      errors.push(`exception: ${msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text}`);
    } else if (msg.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(msg.params.type)) {
      errors.push(`console.${msg.params.type}: ${msg.params.args.map((a) => a.value ?? a.description).join(' ')}`);
    } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
      errors.push(`log: ${msg.params.entry.text} ${msg.params.entry.url ?? ''}`);
    }
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const mid = ++id;
    pending.set(mid, { res, rej });
    sock.send(JSON.stringify({ id: mid, method, params }));
  });
  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  const close = async () => {
    try { await send('Browser.close'); } catch { /* already gone */ }
    sock.close();
    await sleep(300);
    proc.kill();
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* locked, harmless */ }
  };
  return { send, close, errors };
}

async function open(b, url, width, height, scale = 1) {
  const mobile = width < 600;
  await b.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile });
  if (mobile) await b.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: env.DARK === '1' ? 'dark' : 'light' }] });
  await b.send('Page.navigate', { url });
  for (let i = 0; i < 200; i++) {
    const r = await b.send('Runtime.evaluate', { expression: 'document.documentElement.dataset.ready === "1"', returnByValue: true });
    if (r.result.value) break;
    await sleep(100);
  }
  await sleep(400);
}

const evaluate = async (b, expression) => {
  const r = await b.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
};

async function shot(b, out) {
  const r = await b.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(out, Buffer.from(r.data, 'base64'));
}

const mouse = (b, type, x, y, buttons = 0) => b.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: 1 });
const key = async (b, k) => {
  await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, text: k.length === 1 ? k : undefined });
  await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k });
};
// screen position of an event on the timeline canvas
const eventPoint = (b, id) => evaluate(b, `(() => {
  const t = window.__trace; const e = t.entry().run.byId.get(${JSON.stringify(id)});
  const c = document.getElementById('tlCanvas').getBoundingClientRect();
  const v = t.timeline.view; const G = v.gutter; const pw = c.width - G - 14;
  const x = c.left + G + ((((e.start + e.end) / 2) - v.t0) / (v.t1 - v.t0)) * pw;
  const lane = t.entry().run.agents.get(e.agent).lane;
  return { x, y: c.top + 30 + lane * v.lane + v.lane / 2 - v.scrollY };
})()`);

const [mode, url, ...rest] = process.argv.slice(2);
if (mode === 'shot') {
  const [out, w = '1280', h = '720', scale = '1'] = rest;
  const b = await launch(Number(w), Number(h));
  await open(b, url, Number(w), Number(h), Number(scale));
  if (env.SETUP) { await evaluate(b, env.SETUP); await sleep(Number(env.WAIT ?? 600)); }
  await shot(b, out);
  if (env.EVAL) console.log('eval:', await evaluate(b, env.EVAL));
  console.log(b.errors.length ? b.errors.join('\n') : 'no console errors');
  await b.close();
} else if (mode === 'hero') {
  const [outdir] = rest;
  mkdirSync(outdir, { recursive: true });
  const W = 1280;
  const H = 720;
  const b = await launch(W, H);
  await open(b, url, W, H);
  let k = 0;
  const frame = async (n = 1) => { for (let i = 0; i < n; i++) await shot(b, join(outdir, `f${String(k++).padStart(4, '0')}.png`)); };
  const ease = (x) => (x < 0.5 ? 2 * x * x : 1 - (-2 * x + 2) ** 2 / 2);
  // 1. the parallel run, whole
  await frame(10);
  // 2. load the retry-storm run through the picker
  await evaluate(b, `(() => { const s = document.getElementById('runSelect'); s.value = 'retry-storm'; s.dispatchEvent(new Event('change')); })()`);
  await sleep(700);
  await frame(12);
  // 3. zoom smoothly into the web_fetch retry storm
  const target = await evaluate(b, `(() => { const r = window.__trace.entry().run; const f = r.events.filter(e => e.name === 'web_fetch'); return [f[0].start - 4000, f[f.length - 1].end + 4000, r.duration]; })()`);
  const [a1, b1, dur] = target;
  const from = [-0.015 * dur, dur * 1.015];
  for (let i = 1; i <= 20; i++) {
    const t = ease(i / 20);
    await evaluate(b, `window.__trace.timeline.zoomTo(${from[0] + (a1 - from[0]) * t}, ${from[1] + (b1 - from[1]) * t})`);
    await sleep(40);
    await frame();
  }
  // 4. hover a failed fetch, then click it open
  const failed = await evaluate(b, `window.__trace.entry().run.events.filter(e => e.name === 'web_fetch')[2].id`);
  const p = await eventPoint(b, failed);
  for (let i = 1; i <= 6; i++) { await mouse(b, 'mouseMoved', 700 + (p.x - 700) * (i / 6), 600 + (p.y - 600) * (i / 6)); await sleep(30); await frame(); }
  await frame(6);
  await mouse(b, 'mousePressed', p.x, p.y, 1);
  await mouse(b, 'mouseReleased', p.x, p.y);
  await sleep(400);
  await mouse(b, 'mouseMoved', 40, 700);
  await frame(14);
  // 5. open diagnostics
  await key(b, 'Escape');
  await key(b, '4');
  await sleep(450);
  await frame(16);
  // 6. click the oscillating-edits finding: back on the timeline, highlighted
  await evaluate(b, `(() => { const f = window.__trace.entry().diag.findings.find(f => f.kind === 'oscillation'); document.querySelector('.finding[data-id="' + f.id + '"]').click(); })()`);
  await sleep(600);
  await frame(20);
  console.log(`${k} frames`);
  console.log(b.errors.length ? b.errors.join('\n') : 'no console errors');
  await b.close();
} else if (mode === 'perf') {
  const b = await launch(1280, 720);
  await open(b, url, 1280, 720);
  const res = await evaluate(b, `(async () => {
    const t = window.__trace;
    const t0 = performance.now();
    await t.selectRun('stress-50k');
    const total = performance.now() - t0;
    const e = t.entry();
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const draws = [];
    const tl = t.timeline;
    for (let i = 0; i < 40; i++) { tl.zoom(i < 20 ? 0.8 : 1.25); tl.redraw(); draws.push(tl.stats.ms); }
    tl.fit(); tl.redraw();
    const fitMs = tl.stats.ms;
    t.showView('replay');
    await new Promise((r) => requestAnimationFrame(r));
    const r0 = performance.now();
    for (let i = 0; i < 30; i++) t.setPlayhead(Math.floor(Math.random() * e.run.events.length));
    const replayMs = (performance.now() - r0) / 30;
    const rows = document.querySelectorAll('#rpList .vrow').length;
    t.showView('diag');
    t.showView('cost');
    const c0 = performance.now(); t.showView('timeline'); t.showView('cost');
    draws.sort((a, b) => a - b);
    return JSON.stringify({ events: e.run.events.length, bytes: e.timing.bytes, genMs: Math.round(e.timing.genMs), parseMs: Math.round(e.timing.parseMs), buildMs: Math.round(e.timing.buildMs), diagMs: Math.round(e.timing.diagMs), selectTotalMs: Math.round(total), drawMedianMs: +draws[20].toFixed(2), drawMaxMs: +draws[39].toFixed(2), fitDrawMs: +fitMs.toFixed(2), replayJumpMs: +replayMs.toFixed(2), replayDomRows: rows, heapMB: Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1048576) });
  })()`);
  console.log(res);
  console.log(b.errors.length ? b.errors.join('\n') : 'no console errors');
  await b.close();
} else if (mode === 'interact') {
  // real mouse and keyboard input across every view, then check health
  const b = await launch(1280, 720);
  await open(b, url, 1280, 720);
  const r = JSON.parse(await evaluate(b, "JSON.stringify(document.getElementById('tlCanvas').getBoundingClientRect())"));
  const at = (fx, fy) => [r.left + r.width * fx, r.top + r.height * fy];
  const drag = async (from, to) => {
    await mouse(b, 'mousePressed', ...at(...from), 1);
    for (let i = 1; i <= 10; i++) { await mouse(b, 'mouseMoved', ...at(from[0] + ((to[0] - from[0]) * i) / 10, from[1] + ((to[1] - from[1]) * i) / 10), 1); await sleep(16); }
    await mouse(b, 'mouseReleased', ...at(...to));
  };
  await drag([0.6, 0.3], [0.4, 0.35]);
  await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at(0.5, 0.3)[0], y: at(0.5, 0.3)[1], deltaX: 0, deltaY: -400 });
  for (const k of ['+', '+', '-', 'ArrowLeft', 'ArrowRight', '0', 'j', 'j', 'k', 'Escape', '2', ' ', 'ArrowRight']) { await key(b, k); await sleep(60); }
  await sleep(1200);
  for (const k of [' ', '3', '4', 'n', 'n', '5', 'd', '1', 't', 't', 'Escape']) { await key(b, k); await sleep(150); }
  await evaluate(b, `(() => { const i = document.querySelector('#priceTable input[type=number]'); if (i) { i.value = '9'; i.dispatchEvent(new Event('change')); } })()`);
  await key(b, '3');
  await sleep(300);
  const state = await evaluate(b, `JSON.stringify({ hash: location.hash, view: window.__trace.S.view, findings: document.querySelectorAll('.finding').length, rows: document.querySelectorAll('.vrow').length })`);
  console.log('state:', state);
  console.log(b.errors.length ? b.errors.join('\n') : 'no console errors');
  await b.close();
} else {
  console.error('usage: capture.mjs shot|hero|perf|interact <url> ...');
  process.exit(2);
}
