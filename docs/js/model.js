// Build an indexed run from validated events: agents (lanes), spans, totals.
// Pure: no DOM. Times inside a run are milliseconds from the first event.

const SPAN_TYPES = new Set(['model_call', 'tool_call']);

export const durationOf = (e) => (e.type === 'model_call' ? e.latency_ms : e.type === 'tool_call' ? e.duration_ms : 0);
export const tokensOf = (e) => (e.type === 'model_call' ? e.input_tokens + e.output_tokens : 0);
export const isError = (e) => (e.type === 'model_call' || e.type === 'tool_call') && typeof e.error === 'string' && e.error.length > 0;

/** A short human label for an event. */
export function labelOf(e) {
  switch (e.type) {
    case 'model_call': return e.model;
    case 'tool_call': return e.name;
    case 'user_message': return 'user';
    case 'subagent_start': return `spawn ${e.agent}`;
    case 'subagent_end': return `${e.agent} ${e.status}`;
    case 'run_start': return 'run start';
    case 'run_end': return `run ${e.status}`;
    default: return e.type;
  }
}

/**
 * @param {object[]} events normalized events (see schema.normalizeEvent)
 * @param {{name?: string}} opts
 */
export function buildRun(events, opts = {}) {
  const evs = events.slice().sort((a, b) => a.t - b.t || a.line - b.line);
  const t0 = evs.length ? evs[0].t : 0;
  const agents = new Map();
  const agent = (id) => {
    let a = agents.get(id);
    if (!a) {
      a = { id, parent: null, task: '', status: null, summary: '', start: Infinity, end: 0, spans: [], events: [], maxDur: 0, depth: 0, lane: 0, tokens: 0, children: [] };
      agents.set(id, a);
    }
    return a;
  };
  agent('main');
  const byId = new Map();
  const children = new Map();
  const totals = { events: evs.length, modelCalls: 0, toolCalls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, userMessages: 0, subagents: 0 };
  let title = '';
  let runId = '';
  let status = null;
  let summary = '';
  let meta = {};
  let end = 0;

  for (let i = 0; i < evs.length; i++) {
    const e = evs[i];
    e.idx = i;
    e.start = e.t - t0;
    e.dur = durationOf(e);
    e.end = e.start + e.dur;
    if (e.end > end) end = e.end;
    byId.set(e.id, e);
    const a = agent(e.agent);
    a.events.push(e);
    if (e.start < a.start) a.start = e.start;
    if (e.end > a.end) a.end = e.end;
    if (SPAN_TYPES.has(e.type)) {
      a.spans.push(e);
      if (e.dur > a.maxDur) a.maxDur = e.dur;
    }
    if (isError(e)) totals.errors++;
    switch (e.type) {
      case 'model_call':
        totals.modelCalls++;
        totals.input += e.input_tokens;
        totals.output += e.output_tokens;
        totals.cacheRead += e.cache_read_tokens ?? 0;
        totals.cacheWrite += e.cache_write_tokens ?? 0;
        a.tokens += e.input_tokens + e.output_tokens;
        break;
      case 'tool_call': totals.toolCalls++; break;
      case 'user_message': totals.userMessages++; break;
      case 'run_start':
        title = title || e.title || e.run || '';
        runId = e.run ?? '';
        meta = e.meta ?? {};
        break;
      case 'run_end': status = e.status; summary = e.summary ?? ''; break;
      case 'subagent_start':
        totals.subagents++;
        a.parent = e.parent;
        a.task = e.task ?? '';
        break;
      case 'subagent_end':
        a.status = e.status;
        a.summary = e.summary ?? '';
        if (!a.parent) a.parent = e.parent;
        break;
      default: break;
    }
    if (e.parent_id) {
      let list = children.get(e.parent_id);
      if (!list) children.set(e.parent_id, (list = []));
      list.push(e);
    }
  }

  // lanes: depth-first from the roots, siblings in start order
  for (const a of agents.values()) {
    if (a.parent === a.id || (a.parent && !agents.has(a.parent))) a.parent = null;
    if (a.start === Infinity) a.start = 0;
  }
  for (const a of agents.values()) if (a.parent) agents.get(a.parent).children.push(a);
  const roots = [...agents.values()].filter((a) => !a.parent && (a.id === 'main' || a.events.length));
  const byStart = (x, y) => x.start - y.start || (x.id < y.id ? -1 : 1);
  const lanes = [];
  const seen = new Set();
  const visit = (a, depth) => {
    if (seen.has(a.id)) return;
    seen.add(a.id);
    a.depth = depth;
    a.lane = lanes.length;
    lanes.push(a);
    a.children.sort(byStart).forEach((c) => visit(c, depth + 1));
  };
  roots.sort((x, y) => (x.id === 'main' ? -1 : y.id === 'main' ? 1 : byStart(x, y))).forEach((r) => visit(r, 0));
  for (const a of agents.values()) if (!seen.has(a.id)) visit(a, 0);
  if (lanes[0]?.id === 'main' && !lanes[0].events.length && !lanes[0].children.length && lanes.length > 1) {
    lanes.shift();
    agents.delete('main');
    lanes.forEach((l, i) => { l.lane = i; });
  }
  for (const a of lanes) a.spans.sort((x, y) => x.start - y.start);

  return {
    name: title || opts.name || 'untitled run', runId, status, summary, meta,
    t0, duration: end, events: evs, byId, children, agents, lanes, totals,
  };
}

/** Index of the first span in a start-sorted list whose start is >= t. */
export function lowerBound(spans, t) {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].start < t) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/** Spans of a lane that overlap [t0, t1], using the lane's longest span to bound the search. */
export function visibleSpans(lane, t0, t1) {
  const out = [];
  const s = lane.spans;
  for (let i = lowerBound(s, t0 - lane.maxDur); i < s.length && s[i].start <= t1; i++) {
    if (s[i].end >= t0) out.push(s[i]);
  }
  return out;
}

/** Event index at or before time t (for the replay playhead). */
export function eventAt(run, t) {
  const ev = run.events;
  let lo = 0;
  let hi = ev.length - 1;
  if (hi < 0 || t < ev[0].start) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ev[mid].start <= t) lo = mid; else hi = mid - 1;
  }
  return lo;
}
