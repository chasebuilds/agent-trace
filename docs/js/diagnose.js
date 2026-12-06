// Detectors that turn a run into findings. Pure.
// Each finding: { id, kind, severity, title, detail, eventIds, metric }
// severity: 'high' | 'medium' | 'low' | 'info'

import { isError } from './model.js';

export const DEFAULTS = Object.freeze({
  loopRepeats: 3, // same tool and args at least this many times...
  loopWindow: 8, // ...each within this many tool calls of the previous one
  stormLength: 3, // consecutive failing calls of one tool
  idleMs: 5000, // gaps with nothing running anywhere
  slowTop: 5,
  slowMs: 10000, // a slow call this long that dominates tool time is a medium finding...
  slowOutlier: 3, // ...one this many times the median call of the same tool is a low one
  lowCacheRate: 0.2,
  lowCacheMinCalls: 5,
});

const SEVERITY_RANK = { high: 0, medium: 1, low: 2, info: 3 };
const EDIT_TOOL = /edit|write|patch|replace|apply|str_replace|insert/i;

/** JSON with sorted keys, so {a,b} and {b,a} compare equal. */
export function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

export const callKey = (e) => `${e.name}|${stableStringify(e.args ?? {})}`;
const editTarget = (args = {}) => args.path ?? args.file ?? args.file_path ?? args.filename ?? args.target ?? null;
const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
const fmtK = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 1e5 ? 0 : 1)}k` : String(n));
const fmtS = (ms) => (ms >= 60000 ? `${Math.floor(ms / 60000)}m ${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

/** The model call that led to a tool call: its parent_id, else the latest model call in the same agent before it. */
function causeOf(run, tool, lastModel) {
  return (tool.parent_id && run.byId.get(tool.parent_id)) || lastModel.get(tool.idx) || null;
}

// Tool calls per agent in order, with the model call that preceded each.
function toolSequences(run) {
  const seqs = new Map();
  const lastModel = new Map();
  for (const lane of run.lanes) {
    const seq = [];
    let model = null;
    for (const e of lane.events) {
      if (e.type === 'model_call') model = e;
      else if (e.type === 'tool_call') {
        seq.push(e);
        if (model) lastModel.set(e.idx, model);
      }
    }
    seqs.set(lane.id, seq);
  }
  return { seqs, lastModel };
}

/** Consecutive failing calls of the same tool in one agent. */
export function findRetryStorms(run, opts = DEFAULTS, ctx = toolSequences(run)) {
  const out = [];
  for (const [agent, seq] of ctx.seqs) {
    let i = 0;
    while (i < seq.length) {
      let j = i;
      while (j + 1 < seq.length && seq[j + 1].name === seq[i].name && isError(seq[j])) j++;
      const run_ = seq.slice(i, j + 1);
      const failed = run_.filter(isError).length;
      // only the last call may succeed: that is the retry that finally got through
      if (failed >= opts.stormLength && failed >= run_.length - 1) {
        const models = new Set();
        for (const t of run_.slice(1)) { const m = causeOf(run, t, ctx.lastModel); if (m) models.add(m); }
        const wasted = [...models].reduce((s, m) => s + m.input_tokens + m.output_tokens, 0);
        const span = run_[run_.length - 1].end - run_[0].start;
        const recovered = !isError(run_[run_.length - 1]);
        out.push({
          kind: 'retry-storm', severity: run_.length >= 5 ? 'high' : 'medium',
          title: `Retry storm: ${run_[0].name} failed ${plural(failed, 'time')} in a row`,
          detail: `${agent} called ${run_[0].name} ${plural(run_.length, 'time')} in ${fmtS(span)}, ${recovered ? 'succeeding only on the last try' : 'never succeeding'}. First error: ${run_.find(isError).error}. The retries cost ${fmtK(wasted)} tokens of model calls.`,
          eventIds: run_.map((e) => e.id), metric: { calls: run_.length, failed, wastedTokens: wasted, spanMs: span },
          _tools: new Set(run_.map((e) => e.id)), _models: models,
        });
      }
      i = j + 1;
    }
  }
  return out;
}

/** The same tool called with the same arguments again and again. */
export function findLoops(run, opts = DEFAULTS, ctx = toolSequences(run), storms = []) {
  const inStorm = new Set();
  for (const s of storms) for (const id of s._tools) inStorm.add(id);
  const out = [];
  for (const [agent, seq] of ctx.seqs) {
    const pos = new Map();
    seq.forEach((e, k) => {
      const key = callKey(e);
      let list = pos.get(key);
      if (!list) pos.set(key, (list = []));
      list.push(k);
    });
    for (const [key, ks] of pos) {
      // split occurrences into clusters where each repeat is within the window
      let cluster = [ks[0]];
      const flush = () => {
        if (cluster.length >= opts.loopRepeats) {
          const evs = cluster.map((k) => seq[k]);
          if (evs.every((e) => inStorm.has(e.id))) return;
          const models = new Set();
          for (const t of evs.slice(1)) { const m = causeOf(run, t, ctx.lastModel); if (m) models.add(m); }
          const wasted = [...models].reduce((s, m) => s + m.input_tokens + m.output_tokens, 0);
          const args = key.slice(key.indexOf('|') + 1);
          const failed = evs.filter(isError).length;
          const outcome = (e) => (isError(e) ? `error:${e.error}` : `ok:${e.result ?? ''}:${e.result_size ?? ''}`);
          const sameOutcome = evs.every((e) => outcome(e) === outcome(evs[0]));
          out.push({
            kind: 'loop', severity: evs.length >= 5 ? 'high' : 'medium',
            title: `Loop: ${evs[0].name} called ${plural(evs.length, 'time')} with identical arguments`,
            detail: `${agent} repeated ${evs[0].name}(${args.length > 80 ? `${args.slice(0, 77)}...` : args})${failed === evs.length ? ', failing every time' : failed ? `, ${failed} of them failing` : ''}. Repeats after the first spent ${fmtK(wasted)} tokens of model calls${sameOutcome ? ' and got the same result every time' : ''}.`,
            eventIds: evs.map((e) => e.id), metric: { repeats: evs.length, wastedTokens: wasted },
            _models: models,
          });
        }
      };
      for (let n = 1; n < ks.length; n++) {
        if (ks[n] - ks[n - 1] <= opts.loopWindow) cluster.push(ks[n]);
        else { flush(); cluster = [ks[n]]; }
      }
      flush();
    }
  }
  return out;
}

/** Edits to one file that keep returning to a version that was already tried. */
export function findOscillations(run, opts = DEFAULTS, ctx = toolSequences(run)) {
  const out = [];
  for (const [agent, seq] of ctx.seqs) {
    const byTarget = new Map();
    for (const e of seq) {
      if (!EDIT_TOOL.test(e.name)) continue;
      const target = editTarget(e.args);
      if (target == null) continue;
      const { path, file, file_path, filename, target: _t, ...rest } = e.args ?? {};
      let list = byTarget.get(target);
      if (!list) byTarget.set(target, (list = []));
      list.push({ e, h: stableStringify(rest) });
    }
    for (const [target, list] of byTarget) {
      const reverts = [];
      for (let i = 2; i < list.length; i++) {
        if (list[i].h !== list[i - 1].h && list.slice(0, i - 1).some((x) => x.h === list[i].h)) reverts.push(list[i].e);
      }
      if (reverts.length) {
        const versions = new Set(list.map((x) => x.h)).size;
        out.push({
          kind: 'oscillation', severity: reverts.length >= 2 ? 'high' : 'medium',
          title: `Oscillating edits to ${target}`,
          detail: `${agent} edited ${target} ${plural(list.length, 'time')} but only produced ${plural(versions, 'distinct version')}; it went back to an earlier version ${plural(reverts.length, 'time')}. The agent is flip-flopping between fixes instead of converging.`,
          eventIds: list.map((x) => x.e.id), metric: { edits: list.length, versions, reverts: reverts.length },
        });
      }
    }
  }
  return out;
}

/** Errors grouped by tool (or model), with the distinct messages counted. */
export function findErrors(run) {
  const groups = new Map();
  for (const e of run.events) {
    if (!isError(e)) continue;
    const who = e.type === 'tool_call' ? e.name : e.model;
    const key = `${e.type}|${who}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { who, type: e.type, msgs: new Map(), evs: [] }));
    const msg = e.error.split('\n')[0].slice(0, 160);
    g.msgs.set(msg, (g.msgs.get(msg) ?? 0) + 1);
    g.evs.push(e);
  }
  return [...groups.values()].map((g) => {
    const msgs = [...g.msgs].sort((x, y) => y[1] - x[1]);
    const shown = msgs.slice(0, 3).map(([m, c]) => (c > 1 ? `${m} (x${c})` : m)).join('; ');
    return {
      kind: 'error', severity: g.evs.length >= 3 ? 'medium' : 'low',
      title: `${g.who} ${g.type === 'model_call' ? 'model call' : 'call'} failed ${plural(g.evs.length, 'time')}`,
      detail: `${g.evs.length === 1 ? 'Error' : msgs.length === 1 ? 'Every time' : plural(msgs.length, 'distinct error')}: ${shown}${msgs.length > 3 ? `; and ${msgs.length - 3} more` : ''}.`,
      eventIds: g.evs.map((e) => e.id), metric: { count: g.evs.length, distinct: msgs.length },
    };
  });
}

/** Subagents that ended in failure, and what they spent. */
export function findFailedBranches(run) {
  const out = [];
  const subtree = (a) => [a, ...a.children.flatMap(subtree)];
  for (const a of run.lanes) {
    if (a.status !== 'failure' && a.status !== 'cancelled') continue;
    const lanes = subtree(a);
    const models = lanes.flatMap((l) => l.spans.filter((e) => e.type === 'model_call'));
    const tokens = models.reduce((s, m) => s + m.input_tokens + m.output_tokens, 0);
    const end = a.events.find((e) => e.type === 'subagent_end');
    out.push({
      kind: 'failed-branch', severity: tokens > 20000 ? 'high' : 'medium',
      title: `Subagent ${a.id} ${a.status === 'failure' ? 'failed' : 'was cancelled'} after ${fmtK(tokens)} tokens`,
      detail: `${a.task ? `Task: ${a.task}. ` : ''}${a.summary ? `Returned: ${a.summary}. ` : ''}Everything it spent (${plural(models.length, 'model call')}, ${fmtS(a.end - a.start)}) produced no usable result.`,
      eventIds: [...(end ? [end.id] : []), ...models.map((m) => m.id)], metric: { wastedTokens: tokens, modelCalls: models.length },
      _models: new Set(models),
    });
  }
  return out;
}

/** The slowest tool calls, compared with the typical duration of the same tool. */
export function findSlowTools(run, opts = DEFAULTS) {
  const tools = run.events.filter((e) => e.type === 'tool_call');
  if (tools.length < 2) return [];
  const byName = new Map();
  for (const t of tools) {
    let l = byName.get(t.name);
    if (!l) byName.set(t.name, (l = []));
    l.push(t.dur);
  }
  const median = (l) => { const s = l.slice().sort((a, b) => a - b); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
  const med = new Map([...byName].map(([k, l]) => [k, median(l)]));
  const top = tools.slice().sort((a, b) => b.dur - a.dur || a.idx - b.idx).slice(0, opts.slowTop);
  const total = tools.reduce((s, t) => s + t.dur, 0);
  const share = top.reduce((s, t) => s + t.dur, 0) / (total || 1);
  const worst = top[0];
  const ratio = worst.dur / (med.get(worst.name) || 1);
  const peers = byName.get(worst.name).length > 1;
  // long and dominant is worth a look; a clear outlier for its own tool is a hint; anything else is context
  const severity = share > 0.5 && worst.dur > opts.slowMs ? 'medium' : peers && ratio >= opts.slowOutlier && worst.dur > 1000 ? 'low' : 'info';
  return [{
    kind: 'slow-tools', severity,
    title: `Slowest tool calls: ${worst.name} took ${fmtS(worst.dur)}`,
    detail: `${top.map((t) => `${t.name} ${fmtS(t.dur)}`).join(', ')}. These ${top.length} calls are ${Math.round(share * 100)}% of all tool time${peers && ratio >= 1.5 ? `; the slowest is ${ratio.toFixed(1)}x the median ${worst.name} call` : ''}.`,
    eventIds: top.map((t) => t.id), metric: { slowestMs: worst.dur, share },
  }];
}

/** Gaps where no model or tool call is running in any agent. */
export function findIdleGaps(run, opts = DEFAULTS) {
  const spans = run.events.filter((e) => e.type === 'model_call' || e.type === 'tool_call');
  if (spans.length < 2) return [];
  spans.sort((a, b) => a.start - b.start);
  const gaps = [];
  let busyEnd = spans[0].end;
  let before = spans[0];
  for (let i = 1; i < spans.length; i++) {
    const s = spans[i];
    if (s.start - busyEnd >= opts.idleMs) gaps.push({ from: busyEnd, to: s.start, before, after: s });
    if (s.end > busyEnd) { busyEnd = s.end; before = s; }
  }
  if (!gaps.length) return [];
  const idle = gaps.reduce((t, g) => t + g.to - g.from, 0);
  gaps.sort((a, b) => b.to - b.from - (a.to - a.from));
  const share = idle / (run.duration || 1);
  return [{
    kind: 'idle', severity: share > 0.2 ? 'medium' : 'low',
    title: `${fmtS(idle)} idle in ${plural(gaps.length, 'gap')}`,
    detail: `Nothing was running for ${Math.round(share * 100)}% of the run. Longest gap: ${fmtS(gaps[0].to - gaps[0].from)} after ${gaps[0].before.type === 'tool_call' ? gaps[0].before.name : gaps[0].before.model}. Idle gaps usually mean backoff sleeps, waiting on a human or a slow queue.`,
    eventIds: gaps.slice(0, 5).flatMap((g) => [g.before.id, g.after.id]), metric: { idleMs: idle, gaps: gaps.length, share },
    gaps: gaps.map((g) => ({ from: g.from, to: g.to })),
  }];
}

/** Prompt cache hit rate across model calls. */
export function cacheStats(run) {
  let input = 0;
  let read = 0;
  let calls = 0;
  let recorded = 0;
  const byModel = new Map();
  for (const e of run.events) {
    if (e.type !== 'model_call') continue;
    calls++;
    if (e.cache_read_tokens !== undefined || e.cache_write_tokens !== undefined) recorded++;
    input += e.input_tokens;
    read += e.cache_read_tokens ?? 0;
    const m = byModel.get(e.model) ?? { input: 0, read: 0 };
    m.input += e.input_tokens;
    m.read += e.cache_read_tokens ?? 0;
    byModel.set(e.model, m);
  }
  return { calls, recorded, input, read, rate: input && recorded ? read / input : null, byModel };
}

export function findCache(run, opts = DEFAULTS) {
  const s = cacheStats(run);
  if (!s.calls) return [];
  // a trace that never mentions the cache is not evidence of a cold cache
  if (!s.recorded) {
    return [{
      kind: 'cache', severity: 'info', title: 'No prompt cache data in this trace',
      detail: 'No model call has cache_read_tokens or cache_write_tokens, so the cache hit rate is unknown rather than zero.',
      eventIds: [], metric: { rate: null, read: 0, input: s.input },
    }];
  }
  const low = s.rate < opts.lowCacheRate && s.calls >= opts.lowCacheMinCalls;
  const misses = run.events.filter((e) => e.type === 'model_call' && !(e.cache_read_tokens > 0)).sort((a, b) => b.input_tokens - a.input_tokens).slice(0, 6);
  const per = [...s.byModel].map(([m, v]) => `${m} ${Math.round((v.read / (v.input || 1)) * 100)}%`).join(', ');
  return [{
    kind: 'cache', severity: low ? 'medium' : 'info',
    title: `Prompt cache hit rate ${Math.round(s.rate * 100)}%${low ? ' (low)' : ''}`,
    detail: `${fmtK(s.read)} of ${fmtK(s.input)} input tokens came from cache (${per}).${low ? ' Long, repeated prompts without cache reads usually mean the prompt prefix changes between calls.' : ''}${misses.length ? ` Largest uncached calls are linked.` : ''}`,
    eventIds: misses.map((e) => e.id), metric: { rate: s.rate, read: s.read, input: s.input },
  }];
}

/**
 * Run every detector. Returns findings sorted by severity and summary metrics.
 * wastedTokens counts each model call once even when several findings blame it.
 */
export function diagnose(run, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const ctx = toolSequences(run);
  const storms = findRetryStorms(run, opts, ctx);
  const loops = findLoops(run, opts, ctx, storms);
  const failed = findFailedBranches(run);
  const findings = [
    ...storms, ...loops, ...findOscillations(run, opts, ctx), ...failed,
    ...findErrors(run), ...findIdleGaps(run, opts), ...findSlowTools(run, opts), ...findCache(run, opts),
  ];
  const wasted = new Set();
  for (const f of [...storms, ...loops, ...failed]) for (const m of f._models ?? []) wasted.add(m);
  const wastedTokens = [...wasted].reduce((s, m) => s + m.input_tokens + m.output_tokens, 0);
  findings.sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.eventIds.length - a.eventIds.length);
  findings.forEach((f, i) => {
    f.id = `f${i + 1}`;
    delete f._tools;
    delete f._models;
  });
  const idle = findings.find((f) => f.kind === 'idle');
  return {
    findings,
    wastedModelCalls: [...wasted].map((m) => m.id),
    metrics: {
      wastedTokens,
      cacheHitRate: cacheStats(run).rate,
      idleMs: idle?.metric.idleMs ?? 0,
      errors: run.totals.errors,
      loops: findings.filter((f) => f.kind === 'loop' || f.kind === 'oscillation').length,
      storms: storms.length,
      high: findings.filter((f) => f.severity === 'high').length,
    },
  };
}
