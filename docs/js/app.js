// agent-trace web app: loading, views, inspector, keyboard, URL state.
import { loadTrace } from './adapters.js';
import { toJSONL } from './schema.js';
import { buildRun, labelOf, isError, tokensOf, eventAt } from './model.js';
import { diagnose } from './diagnose.js';
import { costBreakdown, contextSeries, callCost, PLACEHOLDER_PRICES, PRICE_FIELDS, checkPrices, priceFor } from './cost.js';
import { diffRuns } from './diff.js';
import { EXAMPLES, stressRun } from './synth.js';
import { createTimeline } from './timeline.js';
import { lineChart, sparkline, stepDecimals } from './charts.js';
import { createVList } from './vlist.js';
import { h, $, clear } from './dom.js';
import { fmtDuration, fmtClock, fmtTokens, fmtMoney, fmtBytes, fmtPct, fmtDelta } from './format.js';
import { encodeState, decodeState, VIEWS } from './state.js';

const STRESS = { id: 'stress-50k', label: 'Stress test: 50,000 events', n: 50000 };
const PRICE_KEY = 'agent-trace:prices';
const THEME_KEY = 'agent-trace:theme';
const ROW_H = 62;
const DETAIL_H = 236;
const DIFF_ROW_H = 40;

const S = {
  entries: new Map(),
  cur: null,
  cmp: null,
  view: 'timeline',
  prices: loadPrices(),
  selected: null,
  highlight: null, // { id, ids: Set, label }
  playhead: 0,
  playing: false,
  expanded: new Set(),
  fileCount: 0,
  priceVersion: 0,
};

// ---------- small utilities ----------

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } },
};

function loadPrices() {
  try {
    const p = JSON.parse(store.get(PRICE_KEY) ?? 'null');
    if (p && !checkPrices(p) && Object.keys(p).length) return p;
  } catch { /* fall through */ }
  return structuredClone(PLACEHOLDER_PRICES);
}

let toastTimer = 0;
function toast(msg, action) {
  const t = $('toast');
  clear(t).append(msg);
  if (action) t.append(h('button', { type: 'button', onclick: action.run }, action.label));
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), action ? 6000 : 2800);
}

const tip = $('tip');
function showTip(nodes, x, y) {
  if (!nodes) { tip.hidden = true; return; }
  clear(tip).append(...nodes);
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  const left = x + 16 + r.width > innerWidth - 8 ? x - 16 - r.width : x + 16;
  const top = Math.min(innerHeight - r.height - 8, Math.max(8, y + 14));
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${top}px`;
}
// data-tip tooltips for static UI
document.addEventListener('pointerover', (ev) => {
  const el = ev.target.closest?.('[data-tip]');
  if (!el) return;
  const r = el.getBoundingClientRect();
  showTip([el.dataset.tip], r.left, r.bottom);
  el.addEventListener('pointerleave', () => showTip(null), { once: true });
});

const cur = () => S.entries.get(S.cur);
const stamp = (ms, total) => (total < 60000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(1).padStart(4, '0')}`);
const argSummary = (args) => {
  const parts = Object.entries(args ?? {}).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  return parts.join(', ').replace(/\s+/g, ' ');
};
const oneLine = (s, n = 160) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 3)}...` : t; };

// ---------- loading ----------

function derive(entry) {
  const t0 = performance.now();
  const run = buildRun(entry.events, { name: entry.label });
  const t1 = performance.now();
  const diag = diagnose(run);
  const t2 = performance.now();
  const n = run.events.length;
  const tokens = new Float64Array(n + 1);
  const tools = new Uint32Array(n + 1);
  const errs = new Uint32Array(n + 1);
  for (let i = 0; i < n; i++) {
    const e = run.events[i];
    tokens[i + 1] = tokens[i] + tokensOf(e);
    tools[i + 1] = tools[i] + (e.type === 'tool_call' ? 1 : 0);
    errs[i + 1] = errs[i] + (isError(e) ? 1 : 0);
  }
  const byEvent = new Map();
  for (const f of diag.findings) for (const id of f.eventIds) {
    let l = byEvent.get(id);
    if (!l) byEvent.set(id, (l = []));
    l.push(f);
  }
  Object.assign(entry, { run, diag, prefix: { tokens, tools, errs }, byEvent, ctx: contextSeries(run), timing: { ...entry.timing, buildMs: t1 - t0, diagMs: t2 - t1 } });
  priceEntry(entry);
  delete entry.events;
  return entry;
}

// price-dependent numbers, recomputed when the table changes
function priceEntry(entry) {
  const run = entry.run;
  entry.cost = costBreakdown(run, S.prices);
  const pc = new Float64Array(run.events.length + 1);
  for (let i = 0; i < run.events.length; i++) pc[i + 1] = pc[i] + callCost(run.events[i], S.prices);
  entry.prefix.cost = pc;
  entry.wastedCost = entry.diag.wastedModelCalls.reduce((sum, id) => sum + callCost(run.byId.get(id), S.prices), 0);
  entry.priceVersion = S.priceVersion;
}

function ingest(text, meta) {
  const t0 = performance.now();
  const loaded = loadTrace(text);
  const parseMs = performance.now() - t0;
  if (!loaded.events.length) {
    const first = loaded.errors[0];
    const expect = 'agent-trace reads its own JSONL events, or an OpenAI-style or Anthropic-style chat log (JSON or JSONL).';
    throw new Error(first ? `No valid events. Line ${first.line}: ${first.message}. ${expect}` : `No events found. ${expect}`);
  }
  const entry = { ...meta, format: loaded.format, errors: loaded.errors, warnings: loaded.warnings, events: loaded.events, timing: { parseMs, bytes: text.length } };
  derive(entry);
  S.entries.set(entry.id, entry);
  return entry;
}

async function ensureEntry(id) {
  if (S.entries.has(id)) return S.entries.get(id);
  const ex = EXAMPLES.find((e) => e.id === id);
  if (ex) {
    const res = await fetch(`examples/${id}.jsonl`);
    if (!res.ok) throw new Error(`could not load examples/${id}.jsonl (${res.status})`);
    return ingest(await res.text(), { id, label: ex.label, group: 'Examples', source: 'example' });
  }
  if (id === STRESS.id) {
    busy(`Generating ${STRESS.n.toLocaleString('en-US')} events`);
    await new Promise((r) => setTimeout(r, 30));
    const tg = performance.now();
    const text = toJSONL(stressRun(STRESS.n));
    const genMs = performance.now() - tg;
    const entry = ingest(text, { id, label: STRESS.label, group: 'Generated', source: 'stress' });
    entry.timing.genMs = genMs;
    return entry;
  }
  throw new Error(`unknown run "${id}"`);
}

function busy(msg) {
  const m = $('stageMsg');
  clear(m).append(h('div', { class: 'box' }, h('div', { class: 'spin', 'aria-hidden': 'true' }), h('p', null, msg)));
  m.hidden = false;
}
function stageError(title, detail) {
  const m = $('stageMsg');
  clear(m).append(h('div', { class: 'box' },
    h('h2', null, title), h('p', { class: 'small' }, detail),
    h('div', { class: 'row-actions', style: { justifyContent: 'center' } },
      h('button', { class: 'pill primary', type: 'button', onclick: () => $('fileInput').click() }, 'Open another file'),
      S.cur ? h('button', { class: 'pill ghost', type: 'button', onclick: () => { m.hidden = true; } }, 'Back to the current run') : null)));
  m.hidden = false;
}

async function selectRun(id, { view, ev, cmp, find } = {}) {
  stopPlay();
  let entry;
  try {
    entry = await ensureEntry(id);
  } catch (e) {
    stageError('That run could not be opened', e.message);
    return;
  }
  $('stageMsg').hidden = true;
  if (entry.priceVersion !== S.priceVersion) priceEntry(entry);
  S.cur = id;
  S.selected = null;
  S.highlight = null;
  S.playhead = 0;
  S.expanded.clear();
  closeInspector(false);
  if (cmp && cmp !== id) S.cmp = cmp;
  if (!S.cmp || S.cmp === id) S.cmp = defaultCmp(id);
  timeline.setRun(entry.run);
  renderPicker();
  renderTiles();
  replay.reset();
  dirty = new Set(VIEWS);
  showView(view ?? S.view, { keepHash: true });
  if (find) highlightFinding(find, { show: S.view === 'timeline' });
  if (ev && entry.run.byId.has(ev)) openEvent(ev);
  writeHash();
  announce(entry);
  document.documentElement.dataset.ready = '1';
}

function defaultCmp(id) {
  if (id === 'diff-before') return 'diff-after';
  if (id === 'diff-after') return 'diff-before';
  const others = [...S.entries.keys(), ...EXAMPLES.map((e) => e.id)].filter((x) => x !== id && x !== STRESS.id);
  return others.includes('diff-after') && id.startsWith('diff') ? 'diff-after' : others[0] ?? null;
}

function announce(entry) {
  const { errors, warnings, timing, run } = entry;
  const n = run.events.length;
  if (errors.length || warnings.some((w) => w.line > 0)) {
    toast(`Loaded ${n.toLocaleString('en-US')} events; ${errors.length} bad lines skipped, ${warnings.filter((w) => w.line > 0).length} warnings`, { label: 'Details', run: showIssues });
  } else if (entry.format !== 'native') {
    toast(`Converted from an ${entry.format === 'openai' ? 'OpenAI' : 'Anthropic'}-style log (best effort)`);
  } else if (n > 5000) {
    const ms = timing.parseMs + timing.buildMs + timing.diagMs;
    toast(`Parsed, indexed and analyzed ${n.toLocaleString('en-US')} events in ${Math.round(ms)} ms`);
  }
}

function showIssues() {
  const entry = cur();
  const list = clear($('issuesList'));
  for (const e of entry.errors.slice(0, 200)) list.append(h('li', null, h('b', { class: 'e' }, `line ${e.line}: `), e.message));
  for (const w of entry.warnings.slice(0, 100)) list.append(h('li', null, h('b', { class: 'w' }, w.line ? `line ${w.line}: ` : 'note: '), w.message));
  if (entry.errors.length > 200) list.append(h('li', null, `and ${entry.errors.length - 200} more errors`));
  $('issuesDlg').showModal();
}

// Opened files stay in the picker, but each holds a full indexed run (about 50 MB for 50k
// events), so only the most recent few are kept; the current and compared runs are never dropped.
const MAX_FILES = 6;
function evictOldFiles(keep) {
  const files = [...S.entries.values()].filter((e) => e.source === 'file');
  for (const e of files.slice(0, Math.max(0, files.length - keep))) {
    if (e.id !== S.cur && e.id !== S.cmp) S.entries.delete(e.id);
  }
}

async function loadFiles(files) {
  const list = [...files].slice(0, 2);
  const ids = [];
  evictOldFiles(MAX_FILES - list.length);
  for (const f of list) {
    try {
      const text = await f.text();
      const id = `file-${++S.fileCount}`;
      ingest(text, { id, label: f.name, group: 'Opened files', source: 'file' });
      ids.push(id);
    } catch (e) {
      stageError(`Could not open ${f.name}`, e.message);
      return;
    }
  }
  if (!ids.length) return;
  if (ids.length === 2) {
    S.cmp = ids[1];
    await selectRun(ids[0], { view: 'diff', cmp: ids[1] });
  } else await selectRun(ids[0]);
}

// ---------- picker, tiles ----------

function renderPicker() {
  for (const sel of [$('runSelect'), $('cmpSelect')]) {
    const isCmp = sel.id === 'cmpSelect';
    const groups = new Map();
    const add = (group, id, label) => {
      if (isCmp && id === S.cur) return;
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(h('option', { value: id }, label));
    };
    for (const ex of EXAMPLES) add('Examples', ex.id, ex.label);
    for (const e of S.entries.values()) if (e.source === 'file') add('Opened files', e.id, e.label);
    add('Generated', STRESS.id, STRESS.label);
    clear(sel);
    for (const [g, opts] of groups) sel.append(h('optgroup', { label: g }, opts));
    sel.value = isCmp ? S.cmp ?? '' : S.cur;
  }
}

function renderTiles() {
  const { run, diag, cost } = cur();
  const t = run.totals;
  const ok = run.status === 'success';
  const tile = (label, value, extra = {}) => h('div', { class: `tile ${extra.cls ?? ''}`, ...(extra.attrs ?? {}) }, h('dt', null, label), h('dd', null, value));
  const high = diag.metrics.high;
  clear($('tiles')).append(h('dl', { style: { display: 'contents' } },
    tile('Outcome', h('span', { class: ok ? 'good' : run.status ? 'bad' : '' }, run.status ?? 'unknown'), { cls: 'dark', attrs: { title: run.summary || run.name } }),
    tile('Duration', fmtDuration(run.duration)),
    tile('Est. cost', [fmtMoney(cost.total), h('small', null, 'placeholder')], { attrs: { 'data-tip': 'Estimated from the price table in the Cost view. The bundled prices are placeholders, not list prices.' } }),
    tile('Tokens', [fmtTokens(t.input + t.output), h('small', null, `${fmtTokens(t.output)} out`)]),
    tile('Cache hits', fmtPct(diag.metrics.cacheHitRate)),
    tile('Model calls', String(t.modelCalls)),
    tile('Tool calls', [String(t.toolCalls), t.errors ? h('small', { class: 'bad' }, `${t.errors} failed`) : null]),
    tile('Findings', [String(diag.findings.filter((f) => f.severity !== 'info').length), high ? h('small', { class: 'bad' }, `${high} high`) : null], { cls: 'link', attrs: { role: 'button', tabindex: '0', title: 'Open diagnostics (4)', onclick: () => showView('diag'), onkeydown: (e) => { if (e.key === 'Enter') showView('diag'); } } }),
  ));
  const c = $('diagCount');
  c.textContent = String(high);
  c.hidden = !high;
}

// ---------- views ----------

let dirty = new Set(VIEWS);
function showView(name, { keepHash = false } = {}) {
  if (!VIEWS.includes(name)) name = 'timeline';
  S.view = name;
  for (const v of VIEWS) {
    $(`view-${v}`).hidden = v !== name;
    const tab = $(`tab-${v}`);
    tab.setAttribute('aria-selected', String(v === name));
    tab.tabIndex = v === name ? 0 : -1;
  }
  if (name !== 'replay') stopPlay();
  if (cur() && dirty.has(name)) {
    dirty.delete(name);
    ({ timeline: () => timeline.resize(), replay: () => replay.render(), cost: renderCost, diag: renderDiag, diff: renderDiff })[name]();
  } else if (name === 'timeline') timeline.resize();
  if (!keepHash) writeHash();
}

// timeline
const timeline = createTimeline({
  canvas: $('tlCanvas'),
  overview: $('tlOverview'),
  onHover(e, x, y) {
    if (!e) { showTip(null); return; }
    showTip(tipFor(e), x, y);
  },
  onSelect(e) { if (e) openEvent(e.id); },
});

function tipFor(e) {
  const entry = cur();
  const lines = [h('b', null, labelOf(e)), h('div', { class: 'k' }, `${e.agent} · ${e.type.replace('_', ' ')} · at ${fmtClock(e.start, 100)}`)];
  if (e.type === 'model_call') {
    lines.push(h('div', null, `${fmtDuration(e.dur)} · ${fmtTokens(e.input_tokens)} in, ${fmtTokens(e.output_tokens)} out · ${fmtMoney(callCost(e, S.prices))}`));
    if (e.text) lines.push(h('div', { class: 'k' }, oneLine(e.text, 110)));
  } else if (e.type === 'tool_call') {
    lines.push(h('div', null, `${fmtDuration(e.dur)}${e.result_size != null ? ` · ${fmtBytes(e.result_size)} result` : ''}`));
    const a = argSummary(e.args);
    if (a) lines.push(h('div', { class: 'k' }, oneLine(a, 110)));
  } else if (e.type === 'user_message') lines.push(h('div', { class: 'k' }, oneLine(e.text, 140)));
  else if (e.type === 'run_end') lines.push(h('div', null, e.summary ?? ''));
  if (isError(e)) lines.push(h('div', { class: 'e' }, oneLine(e.error, 140)));
  const fs = entry.byEvent.get(e.id);
  if (fs) lines.push(h('div', { class: 'e' }, `${fs.length} finding${fs.length > 1 ? 's' : ''}: ${fs[0].title}`));
  return lines;
}

$('zoomIn').onclick = () => timeline.zoom(0.6);
$('zoomOut').onclick = () => timeline.zoom(1 / 0.6);
$('zoomFit').onclick = () => timeline.fit();
$('hlClear').onclick = () => clearHighlight();

function highlightFinding(fid, { show = true } = {}) {
  const entry = cur();
  const f = entry.diag.findings.find((x) => x.id === fid);
  if (!f) return;
  S.highlight = { id: f.id, ids: new Set(f.eventIds), label: f.title };
  timeline.setHighlight(S.highlight.ids);
  const chip = $('hlClear');
  chip.textContent = f.title;
  chip.hidden = false;
  if (show) {
    showView('timeline', { keepHash: true });
    const evs = f.eventIds.map((id) => entry.run.byId.get(id)).filter(Boolean);
    if (f.gaps?.length) timeline.zoomTo(Math.min(...f.gaps.map((g) => g.from)), Math.max(...f.gaps.map((g) => g.to)));
    else if (evs.length) timeline.zoomTo(Math.min(...evs.map((e) => e.start)), Math.max(...evs.map((e) => e.end)));
    if (evs[0]) timeline.reveal(evs[0]);
  }
  document.querySelectorAll('.finding').forEach((el) => el.classList.toggle('active', el.dataset.id === fid));
  replay.refresh();
  writeHash();
}

function clearHighlight() {
  S.highlight = null;
  timeline.setHighlight(null);
  $('hlClear').hidden = true;
  document.querySelectorAll('.finding.active').forEach((el) => el.classList.remove('active'));
  replay.refresh();
  writeHash();
}

// replay
const replay = (() => {
  let list = null;
  let timer = 0;
  const scrub = $('rpScrub');
  const expandable = (e) => e.type === 'model_call' || e.type === 'tool_call' || (e.type === 'user_message' && e.text.length > 80) || e.type === 'subagent_start' || e.type === 'subagent_end';

  function row(i) {
    const entry = cur();
    const e = entry.run.events[i];
    const multi = entry.run.lanes.length > 1;
    const err = isError(e);
    let sub = '';
    if (err) sub = e.error;
    else if (e.type === 'model_call') sub = e.text ? oneLine(e.text) : `${fmtTokens(e.input_tokens)} in, ${fmtTokens(e.output_tokens)} out, stop: ${e.stop_reason ?? '-'}`;
    else if (e.type === 'tool_call') sub = argSummary(e.args) || 'no arguments';
    else if (e.type === 'user_message') sub = oneLine(e.text);
    else if (e.type === 'subagent_start') sub = e.task ?? `spawned by ${e.parent}`;
    else if (e.type === 'subagent_end' || e.type === 'run_end') sub = e.summary ?? e.status;
    else if (e.type === 'run_start') sub = entry.run.name;
    const open = S.expanded.has(i);
    const cls = ['ev', i === S.playhead ? 'current' : '', i > S.playhead ? 'future' : '', e.id === S.selected ? 'selected' : '', S.highlight?.ids.has(e.id) ? 'hl' : ''].join(' ');
    const main = h('div', { class: cls, onclick: () => { setPlayhead(i); openEvent(e.id, { from: 'replay' }); } },
      h('span', { class: 'time' }, stamp(e.start, entry.run.duration)),
      h('span', { class: `dot ${e.type}${err ? ' err' : ''}`, 'aria-hidden': 'true' }),
      h('span', { class: 'title' }, multi ? h('span', { class: 'agent' }, e.agent) : null, labelOf(e)),
      h('span', { class: `sub${err ? ' err' : ''}` }, sub),
      h('span', { class: 'meta' },
        e.dur ? h('span', null, fmtDuration(e.dur)) : null,
        e.type === 'model_call' ? h('span', { class: 'tok' }, fmtTokens(e.input_tokens + e.output_tokens)) : null,
        expandable(e) ? h('button', { class: 'toggle', type: 'button', 'aria-expanded': String(open), 'aria-label': open ? 'Collapse' : 'Expand', onclick: (ev) => { ev.stopPropagation(); toggle(i); } },
          h('span', { 'aria-hidden': 'true' }, chevron())) : null));
    if (!open) return main;
    return h('div', { class: 'ev-wrap' }, main, h('div', { class: 'ev-detail' }, detailOf(e)));
  }

  function detailOf(e) {
    const out = [];
    if (isError(e)) out.push(h('h4', null, 'Error'), h('pre', { class: 'err' }, e.error));
    if (e.type === 'tool_call') {
      out.push(h('h4', null, 'Arguments'), h('pre', null, JSON.stringify(e.args ?? {}, null, 2)));
      out.push(h('h4', null, `Result${e.result_size != null ? ` (${fmtBytes(e.result_size)})` : ''}`), h('pre', null, e.result ?? 'No result preview in the trace.'));
    } else if (e.type === 'model_call') {
      out.push(h('h4', null, 'Tokens'), h('pre', null, `input ${e.input_tokens} (cache read ${e.cache_read_tokens ?? 0}, cache write ${e.cache_write_tokens ?? 0})\noutput ${e.output_tokens}\nstop ${e.stop_reason ?? '-'}\nest. cost ${fmtMoney(callCost(e, S.prices))}`));
      if (e.text) out.push(h('h4', null, 'Text'), h('pre', null, e.text));
    } else if (e.type === 'user_message') out.push(h('h4', null, 'Message'), h('pre', null, e.text));
    else out.push(h('pre', null, [e.task && `task: ${e.task}`, e.parent && `parent: ${e.parent}`, e.status && `status: ${e.status}`, e.summary && `summary: ${e.summary}`].filter(Boolean).join('\n')));
    return out;
  }

  function toggle(i) {
    if (S.expanded.has(i)) S.expanded.delete(i); else S.expanded.add(i);
    list.reset(cur().run.events.length);
  }

  function stats() {
    const entry = cur();
    const { run, prefix } = entry;
    const i = S.playhead;
    const e = run.events[i];
    const k = i + 1;
    const lane = entry.ctx.get(e.agent) ?? [];
    let ctxNow = 0;
    for (const p of lane) if (p[0] <= e.start) ctxNow = p[1];
    const kv = (a, b) => [h('dt', null, a), h('dd', null, b)];
    clear($('rpStats')).append(
      ...kv('Elapsed', fmtDuration(e.start)),
      ...kv('Agent', e.agent),
      ...kv('Tokens so far', fmtTokens(prefix.tokens[k])),
      ...kv('Cost so far', fmtMoney(prefix.cost[k])),
      ...kv('Tool calls', String(prefix.tools[k])),
      ...kv('Errors', String(prefix.errs[k])),
      ...kv('Context now', fmtTokens(ctxNow)),
    );
    sparkline($('rpSpark'), lane, run.duration, e.start);
  }

  function sync(scroll = true) {
    const entry = cur();
    const n = entry.run.events.length;
    scrub.max = String(Math.max(0, n - 1));
    scrub.value = String(S.playhead);
    scrub.style.setProperty('--pct', `${n > 1 ? (S.playhead / (n - 1)) * 100 : 0}%`);
    $('rpPos').textContent = `${(S.playhead + 1).toLocaleString('en-US')} / ${n.toLocaleString('en-US')} · ${fmtClock(entry.run.events[S.playhead].start, 100)}`;
    list?.refresh();
    if (scroll) list?.scrollTo(S.playhead, 'center');
    stats();
  }

  function tick() {
    const entry = cur();
    const ev = entry.run.events;
    if (S.playhead >= ev.length - 1) { stopPlay(); return; }
    const gap = ev[S.playhead + 1].start - ev[S.playhead].start;
    setPlayhead(S.playhead + 1);
    const speed = Number($('rpSpeed').value);
    timer = setTimeout(tick, Math.max(70, Math.min(1400, gap / speed)));
  }

  scrub.addEventListener('input', () => setPlayhead(Number(scrub.value)));
  $('rpPrev').onclick = () => setPlayhead(S.playhead - 1);
  $('rpNext').onclick = () => setPlayhead(S.playhead + 1);
  $('rpPlay').onclick = () => (S.playing ? stopPlay() : startPlay());

  return {
    render() {
      const n = cur().run.events.length;
      if (!list) list = createVList($('rpList'), { count: n, heightOf: (i) => (S.expanded.has(i) ? ROW_H + DETAIL_H : ROW_H), render: row });
      else list.reset(n);
      sync();
    },
    reset() { if (list) list.reset(0); },
    refresh() { if (list && S.view === 'replay') list.refresh(); },
    sync,
    start() {
      if (S.playhead >= cur().run.events.length - 1) setPlayhead(0);
      clearTimeout(timer);
      timer = setTimeout(tick, 200);
    },
    stop() { clearTimeout(timer); },
  };
})();

function chevron() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', 'M6 9l6 6 6-6');
  svg.append(p);
  return svg;
}

function setPlayhead(i) {
  const entry = cur();
  if (!entry) return;
  const n = entry.run.events.length;
  S.playhead = Math.max(0, Math.min(n - 1, i));
  timeline.setPlayhead(entry.run.events[S.playhead].start);
  if (S.view === 'replay') replay.sync();
  else dirty.add('replay');
}
function startPlay() {
  if (!cur()) return;
  S.playing = true;
  $('rpPlay').setAttribute('aria-pressed', 'true');
  $('rpPlayLabel').textContent = 'Pause';
  replay.start();
}
function stopPlay() {
  S.playing = false;
  $('rpPlay').setAttribute('aria-pressed', 'false');
  $('rpPlayLabel').textContent = 'Play';
  replay.stop();
}

// cost
const PALETTE = ['var(--model)', 'var(--tool)', 'var(--user)', 'var(--spawn)', 'var(--good)', 'var(--warn)', 'var(--bad)', 'var(--ink-2)'];

function renderCost() {
  const entry = cur();
  const { run, cost } = entry;
  $('costTotal').textContent = fmtMoney(cost.total);
  const th = (...c) => h('tr', null, c.map((x, i) => h('th', { class: i ? 'n' : null }, x)));
  const td = (...c) => h('tr', null, c.map((x, i) => h('td', { class: i ? 'n' : null }, x)));
  const t = run.totals;
  clear($('modelTable')).append(
    h('thead', null, th('Model', 'Calls', 'Input', 'Cached', 'Output', 'Cost')),
    h('tbody', null, cost.byModel.map((m) => td(m.model, String(m.calls), fmtTokens(m.input), fmtPct(m.input ? m.cacheRead / m.input : 0), fmtTokens(m.output), fmtMoney(m.cost)))),
    h('tfoot', null, td('Total', String(t.modelCalls), fmtTokens(t.input), fmtPct(t.input ? t.cacheRead / t.input : 0), fmtTokens(t.output), fmtMoney(cost.total))));
  clear($('agentTable')).append(
    h('thead', null, th('Agent', 'Model calls', 'Tokens', 'Cost', 'Status')),
    h('tbody', null, run.lanes.slice(0, 200).map((a) => td(`${'  '.repeat(Math.min(a.depth, 4))}${a.id}`, String(a.spans.filter((e) => e.type === 'model_call').length), fmtTokens(a.tokens), fmtMoney(cost.byAgent.get(a.id) ?? 0), a.status ?? (a.parent ? '-' : run.status ?? '-')))));
  renderPrices();
  drawCostCharts();
}

// axis labels: tick values are round, so print them without the padding fmtTokens and fmtMoney use for readouts
const clockTick = (x, step) => fmtClock(x, step ?? 100);
const moneyTick = (y, step) => `$${y.toFixed(Math.max(2, stepDecimals(step)))}`;
const tokenTick = (y) => (y >= 1e6 ? `${+(y / 1e6).toFixed(2)}M` : y >= 1000 ? `${+(y / 1000).toFixed(1)}k` : String(Math.round(y)));

// charts last, once the tables have settled the layout; redrawn when their boxes resize
function drawCostCharts() {
  const entry = cur();
  if (!entry) return;
  const { run, cost } = entry;
  const pick = (x) => {
    const calls = run.events.filter((e) => e.type === 'model_call');
    if (!calls.length) return;
    const near = calls.reduce((b, e) => (Math.abs(e.end - x) < Math.abs(b.end - x) ? e : b));
    openEvent(near.id);
  };
  lineChart($('costChart'), { series: [{ name: 'cost', color: 'var(--model)', points: cost.series, area: true, start: 0 }], xMax: run.duration, xFmt: clockTick, yFmt: fmtMoney, yTick: moneyTick, onPick: pick });
  const lanes = [...entry.ctx.entries()];
  const shown = lanes.slice(0, PALETTE.length);
  lineChart($('ctxChart'), {
    series: shown.map(([id, pts], i) => ({ name: id, color: PALETTE[i], points: pts })),
    xMax: run.duration, xFmt: clockTick, yFmt: fmtTokens, yTick: tokenTick, onPick: pick, extend: false,
  });
  clear($('ctxLegend')).append(...shown.map(([id], i) => h('span', null, h('i', { class: 'sw', style: { background: PALETTE[i] } }), id)),
    ...(lanes.length > shown.length ? [h('span', null, `+${lanes.length - shown.length} more`)] : []));

}
let chartRaf = 0;
const chartRO = new ResizeObserver(() => {
  if (S.view !== 'cost' || chartRaf) return;
  chartRaf = requestAnimationFrame(() => { chartRaf = 0; drawCostCharts(); });
});
document.querySelectorAll('.chart-box').forEach((el) => chartRO.observe(el));

function renderPrices() {
  const tbl = clear($('priceTable'));
  const head = h('tr', null, h('th', null, 'Model'), ...['Input', 'Output', 'Cache read', 'Cache write'].map((x) => h('th', { class: 'n' }, x)), h('th', null, h('span', { class: 'sr' }, 'Remove')));
  const keys = Object.keys(S.prices).sort((a, b) => (a === '*' ? 1 : b === '*' ? -1 : a.localeCompare(b)));
  const rows = keys.map((k) => {
    const row = S.prices[k];
    const name = h('input', { class: 'model', value: k, 'aria-label': 'Model name or prefix*', readonly: k === '*' ? true : null });
    name.addEventListener('change', () => {
      const nk = name.value.trim();
      if (!nk || nk === k || Object.hasOwn(S.prices, nk)) { name.value = k; return; }
      const next = {};
      for (const [kk, vv] of Object.entries(S.prices)) next[kk === k ? nk : kk] = vv;
      commitPrices(next);
    });
    const cells = PRICE_FIELDS.map((f) => {
      const inp = h('input', { type: 'number', min: '0', step: 'any', inputmode: 'decimal', value: String(row[f] ?? 0), 'aria-label': `${k} ${f.replace('_', ' ')} price per million tokens` });
      inp.addEventListener('change', () => {
        const v = Number(inp.value);
        if (inp.value === '' || !Number.isFinite(v) || v < 0) { inp.setAttribute('aria-invalid', 'true'); return; }
        inp.removeAttribute('aria-invalid');
        commitPrices({ ...S.prices, [k]: { ...S.prices[k], [f]: v } });
      });
      return h('td', { class: 'n' }, inp);
    });
    const rm = k === '*' ? h('td') : h('td', null, h('button', { class: 'icon-btn rm', type: 'button', title: `Remove ${k}`, onclick: () => { const next = { ...S.prices }; delete next[k]; commitPrices(next); } }, '×'));
    return h('tr', null, h('td', null, name), ...cells, rm);
  });
  tbl.append(h('thead', null, head), h('tbody', null, rows));
  const models = [...new Set(cur().run.events.filter((e) => e.type === 'model_call').map((e) => e.model))];
  const unmatched = models.filter((m) => !Object.hasOwn(S.prices, m) && priceFor(m, S.prices) === S.prices['*']);
  $('priceNote').textContent = unmatched.length
    ? `${unmatched.slice(0, 3).join(', ')}${unmatched.length > 3 ? ' and others' : ''} use the * row. The bundled prices are placeholders: edit them to match your rates.`
    : 'Estimates use the price table below. The bundled prices are placeholders: edit them to match your rates.';
}

function commitPrices(next) {
  if (checkPrices(next)) return;
  S.prices = next;
  S.priceVersion++;
  store.set(PRICE_KEY, JSON.stringify(next));
  priceEntry(cur());
  renderTiles();
  dirty = new Set(VIEWS);
  dirty.delete('cost');
  renderCost();
}
$('priceReset').onclick = () => { store.set(PRICE_KEY, null); commitPrices(structuredClone(PLACEHOLDER_PRICES)); toast('Prices reset to the placeholders'); };
$('priceAdd').onclick = () => {
  const models = [...new Set(cur().run.events.filter((e) => e.type === 'model_call').map((e) => e.model))];
  let name = models.find((m) => !Object.hasOwn(S.prices, m)) ?? 'new-model';
  for (let k = 2; Object.hasOwn(S.prices, name); k++) name = `new-model-${k}`;
  commitPrices({ ...S.prices, [name]: { ...S.prices['*'] } });
};

// diagnostics
function renderDiag() {
  const entry = cur();
  const { diag, run } = entry;
  const m = diag.metrics;
  const metric = (label, value, small) => h('div', { class: 'metric' }, h('dt', null, label), h('dd', null, value, small ? h('small', null, small) : null));
  clear($('diagMetrics')).append(h('dl', { style: { display: 'contents' } },
    metric('Findings', String(diag.findings.filter((f) => f.severity !== 'info').length), m.high ? `${m.high} high` : 'none high'),
    metric('Wasted tokens', fmtTokens(m.wastedTokens), fmtMoney(entry.wastedCost)),
    metric('Cache hit rate', fmtPct(m.cacheHitRate)),
    metric('Idle time', fmtDuration(m.idleMs), run.duration ? fmtPct(m.idleMs / run.duration) : null),
    metric('Errors', String(m.errors), `of ${run.totals.toolCalls + run.totals.modelCalls} calls`)));
  const list = clear($('findings'));
  if (!diag.findings.length) { list.append(h('li', { class: 'empty' }, 'Nothing to report. This run looks clean.')); return; }
  for (const f of diag.findings) {
    const links = f.eventIds.slice(0, 12).map((id) => {
      const e = run.byId.get(id);
      return h('button', { class: 'evlink', type: 'button', title: `Open ${id}`, onclick: (ev) => { ev.stopPropagation(); openEvent(id); } }, `${id} ${e ? labelOf(e) : ''}`);
    });
    if (f.eventIds.length > 12) links.push(h('span', { class: 'evlink more' }, `+${f.eventIds.length - 12} more`));
    const go = () => highlightFinding(f.id);
    list.append(h('li', { class: `finding ${f.severity}${S.highlight?.id === f.id ? ' active' : ''}`, dataset: { id: f.id }, tabindex: '0', role: 'button', 'aria-label': `${f.severity} finding: ${f.title}. Show on timeline.`, onclick: go, onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); } } },
      h('span', { class: 'bar-sev', 'aria-hidden': 'true' }),
      h('h3', null, f.title),
      h('span', { class: 'sev' }, f.severity),
      h('p', null, f.detail),
      h('div', { class: 'evlinks' }, links)));
  }
}

function nextFinding() {
  const fs = cur()?.diag.findings.filter((f) => f.severity !== 'info');
  if (!fs?.length) return;
  const i = fs.findIndex((f) => f.id === S.highlight?.id);
  highlightFinding(fs[(i + 1) % fs.length].id);
}

// diff
let diffState = null;
let diffList = null;
async function renderDiff() {
  const entry = cur();
  renderPicker();
  $('diffA').textContent = entry.run.name;
  $('diffA').title = entry.run.name;
  if (!S.cmp) { $('verdict').textContent = 'Open or pick a second run to compare.'; return; }
  let other;
  try { other = await ensureEntry(S.cmp); } catch (e) { $('verdict').textContent = e.message; return; }
  $('stageMsg').hidden = true;
  if (S.view !== 'diff' || cur() !== entry) { dirty.add('diff'); return; }
  const d = diffRuns(entry.run, other.run, S.prices);
  diffState = { d, a: entry, b: other };
  $('verdict').textContent = d.verdict;
  const row = (label, a, b, fmt, lower = true) => {
    const cls = a === b ? '' : (b < a) === lower ? 'better' : 'worse';
    return h('tr', null, h('td', null, label), h('td', { class: 'n' }, fmt(a)), h('td', { class: 'n' }, fmt(b)), h('td', { class: `n ${cls}` }, a === b ? '=' : fmtDelta(a, b)));
  };
  const statusRank = (x) => (x === 'success' ? 0 : 1);
  clear($('compareTable')).append(
    h('thead', null, h('tr', null, h('th', null, 'Metric'), h('th', { class: 'n' }, 'A'), h('th', { class: 'n' }, 'B'), h('th', { class: 'n' }, 'Change'))),
    h('tbody', null,
      h('tr', null, h('td', null, 'Outcome'), h('td', { class: 'n' }, d.a.status), h('td', { class: 'n' }, d.b.status), h('td', { class: `n ${d.a.status === d.b.status ? '' : statusRank(d.b.status) < statusRank(d.a.status) ? 'better' : 'worse'}` }, d.a.status === d.b.status ? '=' : 'changed')),
      row('Duration', d.a.duration, d.b.duration, fmtDuration),
      row('Est. cost', d.a.cost, d.b.cost, fmtMoney),
      row('Tokens', d.a.tokens, d.b.tokens, fmtTokens),
      row('Model calls', d.a.modelCalls, d.b.modelCalls, String),
      row('Tool calls', d.a.toolCalls, d.b.toolCalls, String),
      row('Errors', d.a.errors, d.b.errors, String)));
  drawRibbon();
  const render = (i) => {
    const r = d.rows[i];
    const cell = (e, side) => {
      if (!e) return h('div', { class: 'cell empty-cell', 'aria-label': `no step in ${side}` });
      const err = isError(e);
      const what = e.type === 'tool_call' ? `${e.name}  ${oneLine(argSummary(e.args), 70)}` : e.type === 'model_call' ? e.model : labelOf(e);
      const meta = e.type === 'model_call' ? `${fmtTokens(e.input_tokens + e.output_tokens)} tok` : e.dur ? fmtDuration(e.dur) : '';
      return h('div', { class: 'cell', title: what, onclick: () => openEvent(e.id, { entry: side === 'A' ? diffState.a : diffState.b }) },
        h('span', { class: `dot ${e.type}${err ? ' err' : ''}`, style: { width: '10px', height: '10px', borderRadius: e.type === 'tool_call' ? '50%' : '3px', flex: 'none', background: err ? 'var(--bad)' : e.type === 'model_call' ? 'var(--model)' : e.type === 'tool_call' ? 'var(--tool)' : 'var(--ink-3)' } }),
        h('span', { class: `t${err ? ' err' : ''}` }, what), h('span', { class: 'm' }, meta));
    };
    return h('div', { class: `drow ${r.kind}${i === d.divergeAt ? ' diverge' : ''}` }, h('span', { class: 'ix' }, String(i + 1)), cell(r.a, 'A'), cell(r.b, 'B'));
  };
  diffState.render = render;
  if (!diffList) diffList = createVList($('diffList'), { count: d.rows.length, heightOf: () => DIFF_ROW_H, render: (i) => diffState.render(i) });
  diffList.reset(d.rows.length);
  $('jumpDiverge').disabled = d.divergeAt < 0;
}

function drawRibbon() {
  if (!diffState) return;
  const { d } = diffState;
  const c = $('ribbon');
  const r = c.getBoundingClientRect();
  const dpr = Math.min(devicePixelRatio || 1, 2.5);
  c.width = Math.round(r.width * dpr);
  c.height = Math.round(r.height * dpr);
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const css = getComputedStyle(document.documentElement);
  const col = { same: css.getPropertyValue('--track'), changed: css.getPropertyValue('--warn'), 'only-a': css.getPropertyValue('--bad'), 'only-b': css.getPropertyValue('--good') };
  const n = d.rows.length || 1;
  const w = r.width / n;
  const H = r.height;
  d.rows.forEach((row, i) => {
    g.fillStyle = col[row.kind];
    const x = i * w;
    const ww = Math.max(1, w - (w > 4 ? 1 : 0));
    if (row.kind === 'only-a') g.fillRect(x, 4, ww, H / 2 - 5);
    else if (row.kind === 'only-b') g.fillRect(x, H / 2 + 1, ww, H / 2 - 5);
    else g.fillRect(x, 4, ww, H - 8);
  });
  if (d.divergeAt >= 0) {
    g.fillStyle = css.getPropertyValue('--ink');
    g.fillRect(d.divergeAt * w - 1, 0, 2, H);
  }
}
$('ribbon').addEventListener('click', (ev) => {
  if (!diffState) return;
  const r = ev.currentTarget.getBoundingClientRect();
  diffList.scrollTo(Math.floor(((ev.clientX - r.left) / r.width) * diffState.d.rows.length), 'center');
});
function jumpDiverge() {
  if (diffState && diffState.d.divergeAt >= 0) diffList.scrollTo(diffState.d.divergeAt, 'center');
}
$('jumpDiverge').onclick = jumpDiverge;
$('cmpSelect').addEventListener('change', (e) => { S.cmp = e.target.value; writeHash(); renderDiff(); });
$('diffSwap').onclick = () => {
  if (!S.cmp) return;
  const a = S.cur;
  const b = S.cmp;
  S.cmp = a;
  selectRun(b, { view: 'diff', cmp: a });
};

// ---------- inspector ----------

function openEvent(id, { entry = cur(), from } = {}) {
  const e = entry.run.byId.get(id);
  if (!e) return;
  const isCur = entry === cur();
  if (isCur) {
    S.selected = id;
    timeline.setSelected(id);
    if (S.view === 'timeline') timeline.reveal(e);
    if (from !== 'replay') {
      S.playhead = e.idx;
      timeline.setPlayhead(e.start);
      if (S.view === 'replay') replay.sync(); else dirty.add('replay');
    } else replay.refresh();
  }
  const err = isError(e);
  clear($('inspTitle')).append(
    h('span', { class: `kind ${err ? 'err' : e.type}` }, e.type.replace('_', ' ')),
    h('h2', null, labelOf(e)),
    h('div', { class: 'sub' }, `${e.id} · ${e.agent}${isCur ? '' : ` · in ${entry.run.name}`}`));
  const body = clear($('inspBody'));
  const kv = (pairs) => h('dl', { class: 'kv' }, pairs.filter(Boolean).flatMap(([a, b]) => [h('dt', null, a), h('dd', null, b)]));
  const sec = (title, ...kids) => h('section', null, h('h3', null, title), ...kids);
  if (err) body.append(sec('Error', h('div', { class: 'errbox' }, e.error)));
  const timing = [['Starts', fmtClock(e.start, 100)], e.dur ? ['Duration', fmtDuration(e.dur)] : null, e.dur ? ['Ends', fmtClock(e.end, 100)] : null, ['Line', String(e.line)]];
  if (e.type === 'model_call') {
    body.append(sec('Model call', kv([
      ['Model', e.model], ['Input', `${e.input_tokens.toLocaleString('en-US')} tokens`], ['Cache read', (e.cache_read_tokens ?? 0).toLocaleString('en-US')],
      ['Cache write', (e.cache_write_tokens ?? 0).toLocaleString('en-US')], ['Output', `${e.output_tokens.toLocaleString('en-US')} tokens`],
      ['Stop reason', e.stop_reason ?? '-'], ['Est. cost', fmtMoney(callCost(e, S.prices))], ...timing])));
    if (e.text) body.append(sec('Text', h('div', { class: 'text' }, e.text)));
  } else if (e.type === 'tool_call') {
    body.append(sec('Tool call', kv([['Tool', e.name], ['Result size', e.result_size != null ? fmtBytes(e.result_size) : '-'], ...timing])));
    body.append(sec('Arguments', h('pre', null, JSON.stringify(e.args ?? {}, null, 2))));
    if (e.result) body.append(sec('Result preview', h('pre', null, e.result)));
  } else if (e.type === 'user_message') {
    body.append(sec('Message', h('div', { class: 'text' }, e.text)), sec('Timing', kv(timing)));
  } else {
    body.append(sec('Details', kv([['Agent', e.agent], e.parent ? ['Parent', e.parent] : null, e.task ? ['Task', e.task] : null, e.status ? ['Status', e.status] : null, e.summary ? ['Summary', e.summary] : null, ...timing])));
  }
  const related = [];
  if (e.parent_id && entry.run.byId.has(e.parent_id)) related.push(['Requested by', entry.run.byId.get(e.parent_id)]);
  for (const c of entry.run.children.get(e.id) ?? []) related.push(['Requested', c]);
  if (related.length) {
    body.append(sec('Related', ...related.map(([why, r]) => h('button', { class: 'flink', type: 'button', onclick: () => openEvent(r.id, { entry }) }, `${why}: ${r.id} ${labelOf(r)}${isError(r) ? ' (failed)' : ''}`))));
  }
  const fs = entry.byEvent.get(e.id);
  if (fs && isCur) {
    body.append(sec('Findings', ...fs.map((f) => h('button', { class: 'flink', type: 'button', onclick: () => highlightFinding(f.id) }, h('span', { class: `sevdot ${f.severity}`, 'aria-hidden': 'true' }), f.title))));
  }
  if (isCur) {
    body.append(h('section', { class: 'insp-actions' },
      h('button', { class: 'pill ghost', type: 'button', onclick: () => { showView('timeline'); timeline.reveal(e); } }, 'Show on timeline'),
      h('button', { class: 'pill ghost', type: 'button', onclick: () => { showView('replay'); setPlayhead(e.idx); } }, 'Replay from here')));
  }
  const { t, line, idx, start, end, dur, marks, ...raw } = e;
  body.append(h('section', null, h('details', null, h('summary', null, 'Raw event'), h('pre', null, JSON.stringify(raw, null, 2)))));
  const insp = $('inspector');
  const wasHidden = insp.hidden;
  insp.hidden = false;
  $('app').classList.add('with-insp');
  body.scrollTop = 0;
  if (wasHidden) requestAnimationFrame(() => { timeline.resize(); if (S.view === 'diff') drawRibbon(); });
  if (isCur) writeHash();
}

function closeInspector(write = true) {
  const insp = $('inspector');
  if (insp.hidden) return;
  insp.hidden = true;
  $('app').classList.remove('with-insp');
  S.selected = null;
  timeline.setSelected(null);
  replay.refresh();
  requestAnimationFrame(() => timeline.resize());
  if (write) writeHash();
}
$('inspClose').onclick = () => closeInspector();

function stepEvent(delta) {
  const entry = cur();
  if (!entry) return;
  const n = entry.run.events.length;
  const base = S.selected ? entry.run.byId.get(S.selected).idx : S.playhead - delta;
  const i = Math.max(0, Math.min(n - 1, base + delta));
  openEvent(entry.run.events[i].id);
}

// ---------- hash, theme, input ----------

function writeHash() {
  const entry = cur();
  if (!entry) return;
  const shareable = entry.source !== 'file';
  const cmpEntry = S.cmp && (S.entries.get(S.cmp) ?? { source: 'example' });
  const hash = shareable ? encodeState({
    run: S.cur, view: S.view, ev: S.selected,
    cmp: S.view === 'diff' && cmpEntry?.source !== 'file' ? S.cmp : null,
    find: S.highlight?.id,
  }) : '';
  const url = `${location.pathname}${location.search}${hash}`;
  if (url !== `${location.pathname}${location.search}${location.hash}`) history.replaceState(null, '', url);
}

window.addEventListener('hashchange', () => {
  const st = decodeState(location.hash);
  if (st.run && st.run !== S.cur) selectRun(st.run, st);
  else {
    if (st.view !== S.view) showView(st.view);
    if (st.ev && st.ev !== S.selected) openEvent(st.ev);
  }
});

function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  timeline.theme();
  dirty = new Set(VIEWS);
  dirty.delete(S.view);
  if (cur()) ({ timeline: () => {}, replay: () => replay.render(), cost: renderCost, diag: () => {}, diff: drawRibbon })[S.view]();
}
function toggleTheme() {
  const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  const next = dark ? 'light' : 'dark';
  store.set(THEME_KEY, next);
  applyTheme(next);
}
$('themeBtn').onclick = toggleTheme;
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (!document.documentElement.dataset.theme) applyTheme(null); });

$('helpBtn').onclick = () => $('helpDlg').showModal();
$('openBtn').onclick = () => $('fileInput').click();
$('fileInput').addEventListener('change', (e) => { if (e.target.files.length) loadFiles(e.target.files); e.target.value = ''; });
$('runSelect').addEventListener('change', (e) => selectRun(e.target.value));
document.querySelectorAll('.dock button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
document.querySelector('.dock').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  const i = VIEWS.indexOf(S.view) + (e.key === 'ArrowRight' ? 1 : -1);
  showView(VIEWS[(i + VIEWS.length) % VIEWS.length]);
  $(`tab-${S.view}`).focus();
  e.stopPropagation();
});

// drag and drop anywhere
const drop = $('drop');
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; drop.hidden = false; });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) drop.hidden = true; });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  drop.hidden = true;
  if (e.dataTransfer.files.length) loadFiles(e.dataTransfer.files);
});

document.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const tag = e.target.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') {
    if (!$('inspector').hidden) closeInspector();
    else if (S.highlight) clearHighlight();
    if (typing) e.target.blur();
    return;
  }
  if (typing && !(tag === 'INPUT' && e.target.type === 'range' && e.key === ' ')) return;
  const k = e.key;
  const handled = () => e.preventDefault();
  if (k >= '1' && k <= '5') { showView(VIEWS[Number(k) - 1]); return handled(); }
  switch (k) {
    case '?': $('helpDlg').showModal(); return handled();
    case 'o': case 'O': $('fileInput').click(); return handled();
    case 't': case 'T': toggleTheme(); return handled();
    case 'j': case 'J': stepEvent(1); return handled();
    case 'k': case 'K': stepEvent(-1); return handled();
    case 'n': case 'N': nextFinding(); return handled();
    case 'd': case 'D': if (S.view === 'diff') jumpDiverge(); else showView('diff'); return handled();
    default: break;
  }
  if (S.view === 'timeline') {
    if (k === '+' || k === '=') { timeline.zoom(0.6); return handled(); }
    if (k === '-' || k === '_') { timeline.zoom(1 / 0.6); return handled(); }
    if (k === '0' || k === 'f') { timeline.fit(); return handled(); }
    if (k === 'ArrowLeft') { timeline.pan(-0.2); return handled(); }
    if (k === 'ArrowRight') { timeline.pan(0.2); return handled(); }
    if (k === 'ArrowUp' && e.target === $('tlCanvas')) { timeline.scrollLanes(-40); return handled(); }
    if (k === 'ArrowDown' && e.target === $('tlCanvas')) { timeline.scrollLanes(40); return handled(); }
  }
  if (S.view === 'replay') {
    if (k === ' ') { if (S.playing) stopPlay(); else startPlay(); return handled(); }
    if (k === 'ArrowLeft') { setPlayhead(S.playhead - 1); return handled(); }
    if (k === 'ArrowRight') { setPlayhead(S.playhead + 1); return handled(); }
    if (k === 'Home') { setPlayhead(0); return handled(); }
    if (k === 'End') { setPlayhead(Infinity); return handled(); }
  }
  return undefined;
});

window.addEventListener('resize', () => { if (S.view === 'diff') drawRibbon(); });

// ---------- start ----------

applyTheme(store.get(THEME_KEY));
const initial = decodeState(location.hash);
selectRun(initial.run ?? 'parallel-research', initial);

// hooks for the capture script and for poking around in devtools
window.__trace = {
  S, timeline, selectRun, showView, openEvent, closeInspector, highlightFinding, clearHighlight, setPlayhead, startPlay, stopPlay,
  entry: () => cur(), jumpDiverge, eventAt: (t) => eventAt(cur().run, t),
};
