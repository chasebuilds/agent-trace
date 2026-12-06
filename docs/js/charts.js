// Small SVG line charts with a hover readout. Points are reduced to at most a few per
// pixel column (first, min, max, last) so a 50,000-point series draws as fast as a short one.
import { s, clear } from './dom.js';
import { niceStep } from './format.js';

/** Keep the first, lowest, highest and last point of every pixel column, in x order. */
export function m4(points, x0, x1, width) {
  if (points.length <= width * 4) return points;
  const out = [];
  const span = (x1 - x0) || 1;
  let col = -1;
  let bucket = [];
  const flush = () => {
    if (!bucket.length) return;
    let lo = bucket[0];
    let hi = bucket[0];
    for (const p of bucket) { if (p[1] < lo[1]) lo = p; if (p[1] > hi[1]) hi = p; }
    const keep = [bucket[0], lo, hi, bucket[bucket.length - 1]].sort((a, b) => a[0] - b[0]);
    for (const p of keep) if (out[out.length - 1] !== p) out.push(p);
    bucket = [];
  };
  for (const p of points) {
    const c = Math.floor(((p[0] - x0) / span) * width);
    if (c !== col) { flush(); col = c; }
    bucket.push(p);
  }
  flush();
  return out;
}

/** A round y step (1, 2, 2.5 or 5 times a power of ten) giving at most `count` intervals up to v. */
export function niceYStep(v, count = 4) {
  if (!(v > 0)) return 0.25;
  const raw = v / count;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

/** Value of a step series at x: the last point at or before x. */
function valueAt(points, x) {
  let lo = 0;
  let hi = points.length - 1;
  if (hi < 0 || x < points[0][0]) return null;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (points[mid][0] <= x) lo = mid; else hi = mid - 1;
  }
  return points[lo];
}

/**
 * @param {SVGSVGElement} svg
 * @param {{series: {name:string, color:string, points:number[][], area?:boolean}[], xMax:number, xFmt:(x:number)=>string, yFmt:(y:number)=>string, onPick?:(x:number)=>void}} opt
 */
export function lineChart(svg, opt) {
  clear(svg);
  const r = svg.getBoundingClientRect();
  const W = Math.max(200, Math.round(r.width));
  const H = Math.max(120, Math.round(r.height));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const L = 56;
  const R = 12;
  const T = 10;
  const B = 24;
  const pw = W - L - R;
  const ph = H - T - B;
  const xMax = opt.xMax || 1;
  let yMaxRaw = 0;
  for (const se of opt.series) for (const p of se.points) if (p[1] > yMaxRaw) yMaxRaw = p[1];
  // round gridlines: $0.05 steps, 5k steps, never 0.0375
  const yStep = niceYStep(yMaxRaw * 1.05);
  const yTicks = Math.max(1, Math.ceil((yMaxRaw * 1.05) / yStep));
  const yMax = yStep * yTicks;
  const X = (x) => L + (x / xMax) * pw;
  const Y = (y) => T + ph - (y / yMax) * ph;
  const yAxis = opt.yTick ?? opt.yFmt;

  const g = s('g');
  for (let k = 0; k <= yTicks; k++) {
    const y = yStep * k;
    g.append(s('line', { class: 'grid', x1: L, x2: W - R, y1: Y(y), y2: Y(y) }));
    g.append(s('text', { class: 'axis', x: L - 8, y: Y(y) + 3.5, 'text-anchor': 'end' }, yAxis(y, yStep)));
  }
  // x is time: ticks on round time steps, as on the timeline axis
  const xStep = niceStep(xMax, Math.max(2, Math.floor(pw / 90)));
  for (let x = 0; x <= xMax + 1e-9; x += xStep) {
    const px = X(x);
    const anchor = x === 0 ? 'start' : px > W - R - 20 ? 'end' : 'middle';
    g.append(s('text', { class: 'axis', x: px, y: H - 6, 'text-anchor': anchor }, opt.xFmt(x, xStep)));
  }
  svg.append(g);

  const drawn = [];
  for (const se of opt.series) {
    if (!se.points.length) continue;
    const pts = m4(se.points, 0, xMax, pw);
    // step line: a value holds until the next point
    // a series with a known starting value (a running total) begins at x = 0; any other
    // series begins at its first point, so an agent is not drawn before it existed
    let d = se.start != null ? `M${X(0).toFixed(1)},${Y(se.start).toFixed(1)}` : `M${X(pts[0][0]).toFixed(1)},${Y(pts[0][1]).toFixed(1)}`;
    for (const [x, y] of pts) d += `H${X(x).toFixed(1)}V${Y(y).toFixed(1)}`;
    d += `H${X(opt.extend === false ? pts[pts.length - 1][0] : xMax).toFixed(1)}`;
    if (se.area) svg.append(s('path', { class: 'area', d: `${d}V${Y(0)}H${X(se.start != null ? 0 : pts[0][0])}Z`, style: `fill: ${se.color}; fill-opacity: .16` }));
    svg.append(s('path', { class: 'line', d, style: `stroke: ${se.color}` }));
    drawn.push({ ...se, full: se.points });
  }

  // hover readout
  const cross = s('line', { class: 'cross', y1: T, y2: T + ph, visibility: 'hidden' });
  const box = s('g', { visibility: 'hidden' });
  const bg = s('rect', { class: 'readout-bg', rx: 6, height: 18 + 15 * drawn.length });
  box.append(bg);
  const lines = [s('text', { class: 'readout', x: 8, y: 13 })];
  drawn.forEach((se, i) => lines.push(s('text', { class: 'readout', x: 8, y: 28 + 15 * i, style: `fill: ${se.color}` })));
  lines.forEach((t) => box.append(t));
  const dots = drawn.map((se) => s('circle', { class: 'dot', r: 3.5, style: `fill: ${se.color}`, visibility: 'hidden' }));
  svg.append(cross, ...dots, box);
  const hit = s('rect', { x: L, y: T, width: pw, height: ph, fill: 'transparent' });
  svg.append(hit);
  const hide = () => { cross.setAttribute('visibility', 'hidden'); box.setAttribute('visibility', 'hidden'); dots.forEach((d) => d.setAttribute('visibility', 'hidden')); };
  const toX = (ev) => {
    const rr = svg.getBoundingClientRect();
    return Math.max(0, Math.min(xMax, (((ev.clientX - rr.left) * (W / rr.width)) - L) / pw * xMax));
  };
  hit.addEventListener('pointermove', (ev) => {
    const x = toX(ev);
    const px = X(x);
    cross.setAttribute('x1', px);
    cross.setAttribute('x2', px);
    cross.setAttribute('visibility', 'visible');
    lines[0].textContent = opt.xFmt(x);
    let wmax = lines[0].textContent.length;
    drawn.forEach((se, i) => {
      const p = valueAt(se.full, x);
      const y = p ? p[1] : se.start ?? null;
      lines[i + 1].textContent = `${se.name}: ${y == null ? 'not started' : opt.yFmt(y)}`;
      wmax = Math.max(wmax, lines[i + 1].textContent.length);
      dots[i].setAttribute('cx', px);
      dots[i].setAttribute('cy', Y(y ?? 0));
      dots[i].setAttribute('visibility', y == null ? 'hidden' : 'visible');
    });
    const bw = wmax * 6.7 + 16;
    bg.setAttribute('width', bw);
    const bx = px + 12 + bw > W - R ? px - 12 - bw : px + 12;
    box.setAttribute('transform', `translate(${bx},${T + 4})`);
    box.setAttribute('visibility', 'visible');
  });
  hit.addEventListener('pointerleave', hide);
  if (opt.onPick) {
    hit.style.cursor = 'pointer';
    hit.addEventListener('click', (ev) => opt.onPick(toX(ev)));
  }
}

/** A tiny area sparkline in a fixed viewBox with a marker at x = now. */
export function sparkline(svg, points, xMax, now) {
  clear(svg);
  if (!points.length) return;
  const W = 240;
  const H = 70;
  let yMax = 0;
  for (const p of points) if (p[1] > yMax) yMax = p[1];
  yMax = yMax || 1;
  const X = (x) => (x / (xMax || 1)) * W;
  const Y = (y) => H - 4 - (y / yMax) * (H - 10);
  const pts = m4(points, 0, xMax, W);
  let d = `M0,${Y(0)}`;
  for (const [x, y] of pts) d += `H${X(x).toFixed(1)}V${Y(y).toFixed(1)}`;
  svg.append(s('path', { class: 'area', d: `${d}V${H}H0Z` }), s('path', { class: 'line', d }));
  if (now != null) svg.append(s('line', { class: 'now', x1: X(now), x2: X(now), y1: 0, y2: H }));
}

/** Decimals needed to print every multiple of a step exactly: 0.025 needs 3, 5000 needs 0. */
export function stepDecimals(step) {
  let d = 0;
  while (d < 6 && Math.abs(Math.round(step * 10 ** d) - step * 10 ** d) > 1e-6) d++;
  return d;
}
