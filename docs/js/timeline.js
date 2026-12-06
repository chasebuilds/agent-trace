// Canvas swimlane timeline: one lane per agent, model and tool calls as bars, spawn and
// return links between lanes, an overview strip with the visible window, zoom and pan.
//
// Drawing cost is bounded by pixels, not events: each lane draws only the spans that
// overlap the view (binary search by start time, bounded by the lane's longest span),
// and spans that land in the same pixel column are merged into one rectangle.
import { visibleSpans, isError } from './model.js';
import { fmtClock, fmtTokens, niceStep } from './format.js';
import { cssVar } from './dom.js';

const AXIS = 30;
const PAD_R = 14;
const MARK_TYPES = new Set(['user_message', 'run_end']);

export function createTimeline({ canvas, overview, onHover, onSelect, onView }) {
  const ctx = canvas.getContext('2d');
  const octx = overview.getContext('2d');
  let run = null;
  let W = 0;
  let H = 0;
  let OW = 0;
  let OH = 0;
  let dpr = 1;
  let t0 = 0;
  let t1 = 1;
  let scrollY = 0;
  let highlight = null;
  let selected = null;
  let playhead = null;
  let hover = null;
  let C = {};
  let raf = 0;
  let LANE = 40;
  const fitLanes = () => { LANE = Math.max(40, Math.min(64, Math.floor((H - AXIS - 6 - 130) / Math.max(1, lanes().length)))); };
  const trackTop = () => AXIS + lanes().length * LANE + 6;
  const trackH = () => Math.max(110, Math.min(300, H - (AXIS + lanes().length * LANE) - 12));
  const barH = (e) => (e.type === 'model_call' ? Math.round(LANE * 0.62) : Math.round(LANE * 0.4));
  let density = null;
  const stats = { ms: 0, rects: 0, frames: 0 };

  const gutter = () => (W < 560 ? 112 : 176);
  const plotW = () => Math.max(10, W - gutter() - PAD_R);
  const X = (t) => gutter() + ((t - t0) / (t1 - t0)) * plotW();
  const T = (x) => t0 + ((x - gutter()) / plotW()) * (t1 - t0);
  const dur = () => Math.max(run?.duration ?? 1, 1);
  const lanes = () => run?.lanes ?? [];
  const maxScroll = () => Math.max(0, trackTop() + trackH() + 4 - H);

  function readColors() {
    const v = (n) => cssVar(n);
    C = {
      model: v('--model'), tool: v('--tool'), bad: v('--bad'), user: v('--user'), spawn: v('--spawn'),
      ink: v('--ink'), ink2: v('--ink-2'), ink3: v('--ink-3'), track: v('--track'), solid: v('--solid'),
      focus: v('--focus'), me: v('--me'), good: v('--good'), warn: v('--warn'), wall2: v('--wall-2'),
      font: v('--f-ui'), mono: v('--f-num'),
    };
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const r = canvas.parentElement.getBoundingClientRect();
    W = Math.round(r.width);
    H = Math.round(r.height);
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    const o = overview.parentElement.getBoundingClientRect();
    OW = Math.round(o.width);
    OH = Math.round(o.height);
    overview.width = Math.round(OW * dpr);
    overview.height = Math.round(OH * dpr);
    density = null;
    fitLanes();
    scrollY = Math.min(scrollY, maxScroll());
    draw();
  }

  function setRange(a, b, notify = true) {
    const d = dur();
    const lo = -0.03 * d;
    const hi = d * 1.03;
    const minSpan = Math.min(20, d);
    let span = Math.max(minSpan, Math.min(b - a, hi - lo));
    if (!Number.isFinite(span)) span = hi - lo;
    let start = a;
    if (start < lo) start = lo;
    if (start + span > hi) start = hi - span;
    t0 = start;
    t1 = start + span;
    schedule();
    if (notify) onView?.(t0, t1);
  }

  const schedule = () => { if (!raf) raf = requestAnimationFrame(draw); };

  function rrect(c, x, y, w, h, r) {
    if (w < 2 * r + 1 || !c.roundRect) c.rect(x, y, w, h);
    else c.roundRect(x, y, w, h, r);
  }

  function draw() {
    raf = 0;
    if (!W || !H) return;
    const start = performance.now();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (!run) return;
    const G = gutter();
    const ls = lanes();
    const first = Math.max(0, Math.floor(scrollY / LANE));
    const last = Math.min(ls.length - 1, Math.floor((scrollY + H - AXIS) / LANE));
    const laneY = (i) => AXIS + i * LANE - scrollY;
    const step = niceStep(t1 - t0, Math.max(3, plotW() / 95));
    let rects = 0;

    // lane stripes, grid, out-of-run shading
    ctx.save();
    ctx.beginPath();
    ctx.rect(G, AXIS, W - G, H - AXIS);
    ctx.clip();
    for (let i = first; i <= last; i++) {
      if (i % 2) { ctx.fillStyle = C.track; ctx.globalAlpha = 0.35; ctx.fillRect(G, laneY(i), W - G, LANE); ctx.globalAlpha = 1; }
    }
    ctx.strokeStyle = C.track;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
      const x = Math.round(X(t)) + 0.5;
      ctx.moveTo(x, AXIS);
      ctx.lineTo(x, H);
    }
    ctx.stroke();
    ctx.fillStyle = C.track;
    if (t0 < 0) ctx.fillRect(G, AXIS, X(0) - G, H - AXIS);
    if (t1 > dur()) ctx.fillRect(X(dur()), AXIS, W - X(dur()), H - AXIS);

    // subagent lifetimes and spawn and return links
    for (let i = first; i <= last; i++) {
      const a = ls[i];
      if (!a.parent) continue;
      const x0 = Math.max(G - 2, X(a.start));
      const x1 = Math.min(W + 2, X(a.end));
      if (x1 > x0) {
        ctx.globalAlpha = highlight ? 0.06 : 0.12;
        ctx.fillStyle = C.spawn;
        ctx.beginPath();
        rrect(ctx, x0, laneY(i) + 4, x1 - x0, LANE - 8, 8);
        ctx.fill();
        ctx.globalAlpha = 1;
      }
    }
    ctx.strokeStyle = C.spawn;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([3, 3]);
    ctx.globalAlpha = highlight ? 0.3 : 0.85;
    for (const a of ls) {
      if (!a.parent || !run.agents.has(a.parent)) continue;
      const p = run.agents.get(a.parent);
      const yp = laneY(p.lane) + LANE / 2;
      const yc = laneY(a.lane) + LANE / 2;
      if (Math.max(yp, yc) < AXIS || Math.min(yp, yc) > H) continue;
      for (const t of [a.start, a.status ? a.end : null]) {
        if (t == null) continue;
        const x = Math.round(X(t)) + 0.5;
        if (x < G - 4 || x > W + 4) continue;
        ctx.beginPath();
        ctx.moveTo(x, yp);
        ctx.lineTo(x, yc);
        ctx.stroke();
        ctx.fillStyle = C.spawn;
        for (const y of [yp, yc]) { ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI * 2); ctx.fill(); }
      }
    }
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // spans: merged per pixel column, batched per style
    const batches = new Map();
    const labels = [];
    const push = (key, x, y, w, h) => {
      let b = batches.get(key);
      if (!b) batches.set(key, (b = []));
      b.push(x, y, w, h);
    };
    for (let i = first; i <= last; i++) {
      const lane = ls[i];
      const y = laneY(i);
      const pending = {};
      const flush = (key) => {
        const p = pending[key];
        if (p) { push(key, p.x0, p.y, Math.max(1.5, p.x1 - p.x0), p.h); rects++; pending[key] = null; }
      };
      for (const e of visibleSpans(lane, t0, t1)) {
        const err = isError(e);
        const kind = err ? 'bad' : e.type === 'model_call' ? 'model' : 'tool';
        const dim = highlight && !highlight.has(e.id);
        const key = `${kind}${dim ? ':dim' : ''}`;
        const x0 = Math.max(G - 4, X(e.start));
        const x1 = Math.min(W + 4, X(e.end));
        const h = barH(e);
        const yy = y + (LANE - h) / 2;
        const p = pending[key];
        if (p && x0 <= p.x1 + 1 && p.y === yy) { if (x1 > p.x1) p.x1 = x1; continue; }
        flush(key);
        pending[key] = { x0, x1, y: yy, h };
        if (x1 - x0 > 54) labels.push([e, x0, x1, yy, h, dim]);
      }
      for (const key of Object.keys(pending)) flush(key);
    }
    for (const [key, b] of batches) {
      const [kind, dim] = key.split(':');
      ctx.fillStyle = C[kind];
      ctx.globalAlpha = dim ? 0.18 : 1;
      ctx.beginPath();
      for (let k = 0; k < b.length; k += 4) rrect(ctx, b[k], b[k + 1], b[k + 2], b[k + 3], 4);
      ctx.fill();
      if (kind === 'bad' && !dim) {
        // hatch errors so they read without color too
        ctx.save();
        ctx.clip();
        ctx.strokeStyle = 'rgba(255,255,255,.35)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let k = 0; k < b.length; k += 4) {
          for (let x = b[k] - b[k + 3]; x < b[k] + b[k + 2]; x += 7) { ctx.moveTo(x, b[k + 1] + b[k + 3]); ctx.lineTo(x + b[k + 3], b[k + 1]); }
        }
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.globalAlpha = 1;
    ctx.font = `600 11px ${C.font}`;
    ctx.textBaseline = 'middle';
    for (const [e, x0, x1, yy, h, dim] of labels) {
      const text = e.type === 'model_call' ? e.model : e.name;
      const xs = Math.max(x0, G) + 7;
      const room = Math.min(x1, W) - xs - 5;
      if (room < 24) continue;
      ctx.globalAlpha = dim ? 0.35 : 0.95;
      ctx.fillStyle = '#fff';
      ctx.fillText(fit(ctx, text, room), xs, yy + h / 2 + 0.5);
    }
    ctx.globalAlpha = 1;

    // context track: input tokens of every model call, cached share lighter
    const ty = trackTop() - scrollY;
    const th = trackH();
    if (ty < H && ty + th > AXIS) {
      ctx.fillStyle = C.track;
      ctx.globalAlpha = 0.5;
      ctx.fillRect(G, ty, W - G, 1);
      ctx.globalAlpha = 1;
      const maxIn = run.maxInput || 1;
      const base = ty + th - 6;
      const scale = (th - 22) / maxIn;
      const cached = [];
      const plain = [];
      const bad = [];
      for (const lane of ls) {
        let lastX = -1;
        for (const e of visibleSpans(lane, t0, t1)) {
          if (e.type !== 'model_call') continue;
          const x0 = Math.max(G, X(e.start));
          const w = Math.max(2, Math.min(W, X(e.end)) - x0 - 1);
          if (x0 + w < lastX) continue;
          lastX = x0 + 1;
          const dim = highlight && !highlight.has(e.id);
          const hTot = e.input_tokens * scale;
          const hC = (e.cache_read_tokens ?? 0) * scale;
          (dim ? cached : isError(e) ? bad : plain).push(x0, base - hTot, w, hTot - hC);
          cached.push(x0, base - hC, w, hC);
        }
      }
      for (const [list, color, alpha] of [[cached, C.model, 0.3], [plain, C.model, 0.95], [bad, C.bad, 0.95]]) {
        ctx.fillStyle = color;
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        for (let k = 0; k < list.length; k += 4) if (list[k + 3] > 0) ctx.rect(list[k], list[k + 1], list[k + 2], list[k + 3]);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = C.track;
      ctx.beginPath();
      ctx.moveTo(G, base + 0.5);
      ctx.lineTo(W, base + 0.5);
      ctx.stroke();
    }

    // instant marks: user messages and run end
    for (let i = first; i <= last; i++) {
      const lane = ls[i];
      for (const e of lane.marks ?? []) {
        const x = X(e.start);
        if (x < G - 8 || x > W + 8) continue;
        const cy = laneY(i) + LANE / 2;
        ctx.globalAlpha = highlight && !highlight.has(e.id) ? 0.25 : 1;
        if (e.type === 'user_message') {
          ctx.fillStyle = C.user;
          ctx.beginPath();
          ctx.moveTo(x, cy - 8); ctx.lineTo(x + 7, cy); ctx.lineTo(x, cy + 8); ctx.lineTo(x - 7, cy); ctx.closePath();
          ctx.fill();
        } else {
          ctx.fillStyle = e.status === 'success' ? C.good : C.bad;
          ctx.fillRect(x - 1, laneY(i) + 4, 2.5, LANE - 8);
          ctx.beginPath();
          ctx.moveTo(x + 1, laneY(i) + 4); ctx.lineTo(x + 11, laneY(i) + 8.5); ctx.lineTo(x + 1, laneY(i) + 13); ctx.fill();
        }
      }
    }
    ctx.globalAlpha = 1;

    // outlines: highlighted, hovered, selected
    const outline = (e, color, width) => {
      if (!e) return;
      const lane = run.agents.get(e.agent);
      if (!lane || lane.lane < first || lane.lane > last) return;
      const y = laneY(lane.lane);
      const isSpan = e.type === 'model_call' || e.type === 'tool_call';
      const h = isSpan ? barH(e) : LANE - 8;
      const x0 = X(e.start) - (isSpan ? 0 : 8);
      const x1 = isSpan ? Math.max(X(e.end), x0 + 2) : X(e.start) + 8;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      rrect(ctx, x0 - width / 2 - 1, y + (LANE - h) / 2 - width / 2 - 1, x1 - x0 + width + 2, h + width + 2, 5);
      ctx.stroke();
    };
    if (highlight && highlight.size <= 400) for (const id of highlight) outline(run.byId.get(id), C.focus, 2);
    outline(hover, C.ink3, 2);
    outline(selected && run.byId.get(selected), C.ink, 2.5);

    if (playhead != null) {
      const x = X(playhead);
      if (x >= G && x <= W) {
        ctx.strokeStyle = C.me;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(x, AXIS);
        ctx.lineTo(x, H);
        ctx.stroke();
      }
    }
    ctx.restore();

    // gutter with lane labels
    ctx.fillStyle = C.solid;
    ctx.fillRect(0, AXIS, G, H - AXIS);
    ctx.strokeStyle = C.track;
    ctx.beginPath();
    ctx.moveTo(G - 0.5, 0);
    ctx.lineTo(G - 0.5, H);
    ctx.stroke();
    ctx.textBaseline = 'alphabetic';
    const narrow = G < 150;
    for (let i = first; i <= last; i++) {
      const a = ls[i];
      const y = laneY(i);
      const indent = narrow ? 8 + Math.min(a.depth, 4) * 6 : 12 + Math.min(a.depth, 4) * 12;
      if (a.depth) {
        ctx.strokeStyle = C.ink3;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(indent - (narrow ? 4 : 7), y + 4);
        ctx.lineTo(indent - (narrow ? 4 : 7), y + LANE / 2 - 4.5);
        ctx.lineTo(indent - 2, y + LANE / 2 - 4.5);
        ctx.stroke();
      }
      const dot = a.status === 'failure' || a.status === 'cancelled' ? C.bad : a.status === 'success' ? C.good : null;
      let x = indent;
      if (dot) {
        ctx.fillStyle = dot;
        ctx.beginPath();
        ctx.arc(x + 3, y + LANE / 2 - 4.5, 3.2, 0, Math.PI * 2);
        ctx.fill();
        x += narrow ? 9 : 11;
      }
      ctx.fillStyle = C.ink;
      ctx.font = `600 ${narrow ? 11.5 : 12.5}px ${C.font}`;
      ctx.fillText(fit(ctx, a.id, G - x - 8), x, y + LANE / 2);
      ctx.fillStyle = C.ink2;
      ctx.font = `11px ${C.font}`;
      const sub = a.task || (a.id === 'main' ? `${a.spans.length} calls` : '');
      if (sub) ctx.fillText(fit(ctx, sub, G - indent - 8), indent, y + LANE / 2 + 13);
    }

    {
      const ty = trackTop() - scrollY;
      if (ty < H && ty + trackH() > AXIS) {
        ctx.fillStyle = C.ink;
        ctx.font = `600 12.5px ${C.font}`;
        ctx.fillText('Context', 12, ty + 22);
        ctx.fillStyle = C.ink2;
        ctx.font = `11px ${C.font}`;
        ctx.fillText(fit(ctx, 'input tokens per call', G - 20), 12, ty + 37);
        ctx.font = `11px ${C.mono}`;
        ctx.fillText(`max ${fmtTokens(run.maxInput || 0)}`, 12, ty + 52);
        ctx.fillStyle = C.model;
        ctx.globalAlpha = 0.3;
        ctx.fillRect(12, ty + 62, 10, 8);
        ctx.globalAlpha = 1;
        ctx.fillStyle = C.ink2;
        ctx.font = `11px ${C.font}`;
        ctx.fillText('cached', 27, ty + 69.5);
      }
    }

    // time axis
    ctx.fillStyle = C.solid;
    ctx.fillRect(0, 0, W, AXIS);
    ctx.strokeStyle = C.track;
    ctx.beginPath();
    ctx.moveTo(0, AXIS - 0.5);
    ctx.lineTo(W, AXIS - 0.5);
    ctx.stroke();
    ctx.fillStyle = C.ink2;
    ctx.font = `11px ${C.mono}`;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) {
      const x = X(t);
      if (x < G + 14 || x > W - 14) continue;
      ctx.fillText(fmtClock(t, step), x, AXIS / 2);
    }
    ctx.textAlign = 'left';
    ctx.font = `600 10.5px ${C.mono}`;
    ctx.fillText(ls.length === 1 ? 'AGENT' : `${ls.length} AGENTS`, 12, AXIS / 2);
    if (playhead != null) {
      const x = X(playhead);
      if (x >= G && x <= W) {
        ctx.fillStyle = C.me;
        ctx.beginPath();
        ctx.moveTo(x - 6, AXIS - 9); ctx.lineTo(x + 6, AXIS - 9); ctx.lineTo(x, AXIS - 1); ctx.fill();
      }
    }

    drawOverview();
    stats.ms = performance.now() - start;
    stats.rects = rects;
    stats.frames++;
  }

  // the overview is a minimap of every lane, one kind code per pixel column
  // (0 idle, 1 tool, 2 model, 3 error); computed once per run and width
  function computeDensity() {
    const cols = Math.max(1, OW);
    const ls = lanes();
    const grid = new Uint8Array(ls.length * cols);
    const per = dur() / cols;
    ls.forEach((lane, li) => {
      const row = li * cols;
      for (const e of lane.spans) {
        const code = isError(e) ? 3 : e.type === 'model_call' ? 2 : 1;
        const c0 = Math.max(0, Math.floor(e.start / per));
        const c1 = Math.min(cols - 1, Math.floor(e.end / per));
        for (let c = c0; c <= c1; c++) if (grid[row + c] < code) grid[row + c] = code;
      }
    });
    density = { grid, cols, rows: ls.length };
  }

  function drawOverview() {
    octx.setTransform(dpr, 0, 0, dpr, 0, 0);
    octx.clearRect(0, 0, OW, OH);
    if (!run || !OW) return;
    if (!density || density.cols !== Math.max(1, OW)) computeDensity();
    const { grid, cols, rows } = density;
    const top = 5;
    const rh = (OH - 10) / rows;
    const h = Math.max(1, rh - (rh > 4 ? 1.5 : 0));
    for (const [code, color] of [[1, C.tool], [2, C.model], [3, C.bad]]) {
      octx.fillStyle = color;
      octx.beginPath();
      for (let r = 0; r < rows; r++) {
        const y = top + r * rh;
        let run0 = -1;
        for (let c = 0; c <= cols; c++) {
          const hit = c < cols && grid[r * cols + c] === code;
          if (hit && run0 < 0) run0 = c;
          else if (!hit && run0 >= 0) { octx.rect(run0, y, c - run0, h); run0 = -1; }
        }
      }
      octx.fill();
    }
    const d = dur();
    const x0 = (Math.max(0, t0) / d) * OW;
    const x1 = (Math.min(d, t1) / d) * OW;
    octx.fillStyle = C.ink;
    octx.globalAlpha = 0.1;
    octx.fillRect(0, 0, x0, OH);
    octx.fillRect(x1, 0, OW - x1, OH);
    octx.globalAlpha = 1;
    octx.strokeStyle = C.ink;
    octx.lineWidth = 1.5;
    octx.beginPath();
    rrect(octx, x0 + 0.75, 1, Math.max(4, x1 - x0 - 1.5), OH - 2, 6);
    octx.stroke();
    if (playhead != null) {
      octx.fillStyle = C.me;
      octx.fillRect((playhead / d) * OW - 1, 0, 2, OH);
    }
  }


  function nearestCall(t, tol) {
    let best = null;
    let bestD = Infinity;
    for (const lane of lanes()) {
      for (const e of visibleSpans(lane, t - tol, t + tol)) {
        if (e.type !== 'model_call') continue;
        const d = t < e.start ? e.start - t : t > e.end ? t - e.end : 0;
        if (d < bestD) { best = e; bestD = d; }
      }
    }
    return best;
  }

  function hitTest(x, y) {
    if (!run || y < AXIS || x < gutter()) return null;
    if (y + scrollY >= trackTop()) return nearestCall(T(x), (6 / plotW()) * (t1 - t0));
    const i = Math.floor((y - AXIS + scrollY) / LANE);
    const lane = lanes()[i];
    if (!lane) return null;
    const tol = (6 / plotW()) * (t1 - t0);
    const t = T(x);
    let best = null;
    let bestD = Infinity;
    for (const m of lane.marks ?? []) {
      const d = Math.abs(m.start - t);
      if (d <= tol * 1.4 && d < bestD) { best = m; bestD = d; }
    }
    if (best) return best;
    for (const e of visibleSpans(lane, t - tol, t + tol)) {
      const d = t < e.start ? e.start - t : t > e.end ? t - e.end : -1 / (1 + e.dur);
      if (d < bestD) { best = e; bestD = d; }
    }
    return best;
  }

  // pointer input: drag to pan (both axes), pinch to zoom, click to select
  const pointers = new Map();
  let drag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    canvas.setPointerCapture(ev.pointerId);
    pointers.set(ev.pointerId, { x: ev.offsetX, y: ev.offsetY });
    drag = { x: ev.offsetX, y: ev.offsetY, t0, t1, sy: scrollY, moved: false, pinch: pointers.size === 2 ? pinchState() : null };
  });
  function pinchState() {
    const [a, b] = [...pointers.values()];
    return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, mid: (a.x + b.x) / 2, t0, t1 };
  }
  canvas.addEventListener('pointermove', (ev) => {
    if (pointers.has(ev.pointerId)) pointers.set(ev.pointerId, { x: ev.offsetX, y: ev.offsetY });
    if (drag && pointers.size) {
      if (drag.pinch && pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        const f = drag.pinch.dist / (Math.hypot(a.x - b.x, a.y - b.y) || 1);
        const anchor = drag.pinch.t0 + ((drag.pinch.mid - gutter()) / plotW()) * (drag.pinch.t1 - drag.pinch.t0);
        setRange(anchor - (anchor - drag.pinch.t0) * f, anchor + (drag.pinch.t1 - anchor) * f);
        drag.moved = true;
        return;
      }
      const dx = ev.offsetX - drag.x;
      const dy = ev.offsetY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 4) drag.moved = true;
      if (drag.moved) {
        canvas.classList.add('dragging');
        const dt = (-dx / plotW()) * (drag.t1 - drag.t0);
        setRange(drag.t0 + dt, drag.t1 + dt);
        scrollY = Math.max(0, Math.min(maxScroll(), drag.sy - dy));
        onHover?.(null);
      }
      return;
    }
    const e = hitTest(ev.offsetX, ev.offsetY);
    if (e !== hover) { hover = e; schedule(); }
    onHover?.(e, ev.clientX, ev.clientY);
  });
  const end = (ev) => {
    pointers.delete(ev.pointerId);
    canvas.classList.remove('dragging');
    if (drag && !drag.moved && !pointers.size && ev.type === 'pointerup') onSelect?.(hitTest(ev.offsetX, ev.offsetY));
    if (!pointers.size) drag = null;
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('pointerleave', () => { if (!drag && hover) { hover = null; schedule(); } onHover?.(null); });
  canvas.addEventListener('wheel', (ev) => {
    if (!run) return;
    ev.preventDefault();
    const scale = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? H : 1;
    const dx = ev.deltaX * scale;
    const dy = ev.deltaY * scale;
    if (ev.offsetX < gutter() && !ev.ctrlKey) {
      scrollY = Math.max(0, Math.min(maxScroll(), scrollY + dy));
      schedule();
    } else if (ev.shiftKey || Math.abs(dx) > Math.abs(dy)) {
      pan((ev.shiftKey ? dy || dx : dx));
    } else {
      zoomAt(Math.exp(dy * 0.0016), ev.offsetX);
    }
    onHover?.(null);
  }, { passive: false });
  canvas.addEventListener('dblclick', (ev) => zoomAt(0.4, ev.offsetX));

  // overview: drag the window, or click elsewhere to center it there
  let odrag = null;
  overview.addEventListener('pointerdown', (ev) => {
    if (!run) return;
    overview.setPointerCapture(ev.pointerId);
    const d = dur();
    const t = (ev.offsetX / OW) * d;
    const span = t1 - t0;
    if (t < t0 || t > t1) setRange(t - span / 2, t + span / 2);
    odrag = { x: ev.offsetX, t0 };
  });
  overview.addEventListener('pointermove', (ev) => {
    if (!odrag) return;
    const dt = ((ev.offsetX - odrag.x) / OW) * dur();
    const span = t1 - t0;
    setRange(odrag.t0 + dt, odrag.t0 + dt + span);
  });
  const oend = () => { odrag = null; };
  overview.addEventListener('pointerup', oend);
  overview.addEventListener('pointercancel', oend);

  function zoomAt(f, x = gutter() + plotW() / 2) {
    const anchor = T(x);
    setRange(anchor - (anchor - t0) * f, anchor + (t1 - anchor) * f);
  }
  function pan(px) {
    const dt = (px / plotW()) * (t1 - t0);
    setRange(t0 + dt, t1 + dt);
  }

  new ResizeObserver(resize).observe(canvas.parentElement);
  new ResizeObserver(resize).observe(overview.parentElement);
  readColors();

  return {
    stats,
    setRun(r) {
      run = r;
      hover = null;
      selected = null;
      highlight = null;
      playhead = null;
      scrollY = 0;
      density = null;
      for (const lane of run.lanes) lane.marks = lane.events.filter((e) => MARK_TYPES.has(e.type));
      run.maxInput = run.events.reduce((m, e) => (e.type === 'model_call' && e.input_tokens > m ? e.input_tokens : m), 0);
      fitLanes();
      this.fit();
    },
    fit() { const d = dur(); setRange(-0.015 * d, d * 1.015); },
    zoom(f) { zoomAt(f); },
    pan(frac) { pan(frac * plotW()); },
    scrollLanes(dy) { scrollY = Math.max(0, Math.min(maxScroll(), scrollY + dy)); schedule(); },
    zoomTo(a, b) {
      const pad = Math.max((b - a) * 0.12, 30);
      setRange(a - pad, b + pad);
    },
    /** Bring an event into view (keeps the zoom when it fits). */
    reveal(e) {
      if (!e || !run) return;
      const span = t1 - t0;
      if (e.end - e.start > span * 0.9) this.zoomTo(e.start, e.end);
      else if (e.start < t0 + span * 0.05 || e.end > t1 - span * 0.05) setRange(e.start - span / 2 + e.dur / 2, e.start + span / 2 + e.dur / 2);
      const lane = run.agents.get(e.agent);
      if (lane) {
        const y = lane.lane * LANE;
        if (y < scrollY) scrollY = y;
        else if (y + LANE > scrollY + H - AXIS) scrollY = Math.min(maxScroll(), y + LANE - (H - AXIS));
      }
      schedule();
    },
    setHighlight(ids) { highlight = ids && ids.size ? ids : null; schedule(); },
    setSelected(id) { selected = id; schedule(); },
    setPlayhead(t) { playhead = t; schedule(); },
    theme() { readColors(); density = null; schedule(); },
    redraw: draw,
    resize,
    get view() { return { t0, t1, scrollY, lane: LANE, gutter: gutter() }; },
    hitTest,
  };
}

/** Truncate text with an ellipsis to fit a pixel width. */
function fit(c, text, max) {
  if (max <= 8) return '';
  if (c.measureText(text).width <= max) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (c.measureText(`${text.slice(0, mid)}...`).width <= max) lo = mid; else hi = mid - 1;
  }
  return lo ? `${text.slice(0, lo)}...` : '';
}
