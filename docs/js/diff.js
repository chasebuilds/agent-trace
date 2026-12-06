// Align two runs step by step and compare them. Pure.
import { stableStringify } from './diagnose.js';
import { costBreakdown, PLACEHOLDER_PRICES } from './cost.js';

const STEP_TYPES = new Set(['user_message', 'model_call', 'tool_call', 'subagent_start', 'subagent_end']);

/** The steps of a run in time order: everything except run_start and run_end. */
export const stepsOf = (run) => run.events.filter((e) => STEP_TYPES.has(e.type));

/** What has to match for two steps to count as the same step. */
export function stepKey(e) {
  switch (e.type) {
    case 'tool_call': return `tool:${e.name}:${stableStringify(e.args ?? {})}`;
    case 'model_call': return `model:${e.model}`;
    case 'user_message': return `user:${e.text}`;
    case 'subagent_start': return `spawn:${e.task ?? ''}`;
    case 'subagent_end': return `return:${e.status}`;
    default: return e.type;
  }
}
// Looser key: two steps with the same kind key are shown as one "changed" row.
const kindKey = (e) => (e.type === 'tool_call' ? `tool:${e.name}` : e.type === 'model_call' ? 'model' : e.type);

/**
 * Myers' O((N+M)D) shortest edit script over two key arrays.
 * Returns ops: {op:'equal'|'delete'|'insert', a, b} where a and b are indexes (or -1).
 * Falls back to prefix and suffix matching when the edit distance exceeds maxD.
 */
export function myers(a, b, maxD = 2000) {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push({ base: off - d - 1, v: v.slice(off - d - 1, off + d + 2) });
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break; }
    }
  }
  if (found < 0) return fallback(a, b);
  const ops = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const snap = trace[d];
    const at = (kk) => snap.v[off + kk - snap.base];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(prevK);
    const py = px - prevK;
    while (x > px && y > py) ops.push({ op: 'equal', a: --x, b: --y });
    if (x === px) ops.push({ op: 'insert', a: -1, b: --y });
    else ops.push({ op: 'delete', a: --x, b: -1 });
  }
  while (x > 0 && y > 0) ops.push({ op: 'equal', a: --x, b: --y });
  return ops.reverse();
}

function fallback(a, b) {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const ops = [];
  for (let i = 0; i < p; i++) ops.push({ op: 'equal', a: i, b: i });
  for (let i = p; i < a.length - s; i++) ops.push({ op: 'delete', a: i, b: -1 });
  for (let j = p; j < b.length - s; j++) ops.push({ op: 'insert', a: -1, b: j });
  for (let i = 0; i < s; i++) ops.push({ op: 'equal', a: a.length - s + i, b: b.length - s + i });
  return ops;
}

/**
 * Pair the deletes and inserts inside each changed block by kind, so
 * "read_file a.js" vs "read_file b.js" becomes one 'changed' row.
 */
export function alignRows(stepsA, stepsB, ops) {
  const rows = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].op === 'equal') {
      rows.push({ kind: 'same', a: stepsA[ops[i].a], b: stepsB[ops[i].b] });
      i++;
      continue;
    }
    const dels = [];
    const ins = [];
    while (i < ops.length && ops[i].op !== 'equal') {
      if (ops[i].op === 'delete') dels.push(stepsA[ops[i].a]); else ins.push(stepsB[ops[i].b]);
      i++;
    }
    let j = 0;
    for (const d of dels) {
      const k = ins.findIndex((x, idx) => idx >= j && kindKey(x) === kindKey(d));
      if (k >= 0) {
        for (; j < k; j++) rows.push({ kind: 'only-b', a: null, b: ins[j] });
        rows.push({ kind: 'changed', a: d, b: ins[k] });
        j = k + 1;
      } else rows.push({ kind: 'only-a', a: d, b: null });
    }
    for (; j < ins.length; j++) rows.push({ kind: 'only-b', a: null, b: ins[j] });
  }
  return rows;
}

function summarize(run, prices) {
  const cost = costBreakdown(run, prices).total;
  return {
    name: run.name, status: run.status ?? 'unknown', duration: run.duration, cost,
    tokens: run.totals.input + run.totals.output, input: run.totals.input, output: run.totals.output,
    modelCalls: run.totals.modelCalls, toolCalls: run.totals.toolCalls, errors: run.totals.errors,
    steps: stepsOf(run).length,
  };
}

/**
 * Compare two runs.
 * @returns {{rows, divergeAt, sameSteps, a, b, verdict}}
 */
export function diffRuns(runA, runB, prices = PLACEHOLDER_PRICES) {
  const sa = stepsOf(runA);
  const sb = stepsOf(runB);
  const ops = myers(sa.map(stepKey), sb.map(stepKey));
  const rows = alignRows(sa, sb, ops);
  const divergeAt = rows.findIndex((r) => r.kind !== 'same');
  const a = summarize(runA, prices);
  const b = summarize(runB, prices);
  return { rows, divergeAt, sameSteps: rows.filter((r) => r.kind === 'same').length, a, b, verdict: verdict(a, b, rows, divergeAt) };
}

const pct = (from, to) => (from ? Math.round(((to - from) / from) * 100) : 0);

/** One plain sentence about how B compares with A. */
export function verdict(a, b, rows, divergeAt) {
  const parts = [];
  if (a.status !== b.status) parts.push(`B ${b.status === 'success' ? 'succeeded' : `ended with ${b.status}`} where A ${a.status === 'success' ? 'succeeded' : `ended with ${a.status}`}`);
  else parts.push(`Both runs ended with ${a.status}`);
  const dc = pct(a.cost, b.cost);
  if (a.cost || b.cost) parts.push(dc === 0 ? 'cost about the same' : `B cost ${Math.abs(dc)}% ${dc < 0 ? 'less' : 'more'}`);
  const dt = pct(a.duration, b.duration);
  parts.push(dt === 0 ? 'took about as long' : `took ${Math.abs(dt)}% ${dt < 0 ? 'less' : 'more'} time`);
  let s = `${parts.join(', ')}.`;
  if (divergeAt < 0) return `${s} The two runs took identical steps.`;
  const desc = (e) => {
    if (e.type === 'tool_call') {
      const arg = Object.values(e.args ?? {}).find((v) => typeof v === 'string');
      return `${e.name}${arg ? ` (${arg.length > 40 ? `${arg.slice(0, 37)}...` : arg})` : ''}`;
    }
    return e.type === 'model_call' ? `a ${e.model} call` : e.type.replace('_', ' ');
  };
  // first differing step on each side, from the same changed block
  let ea = null;
  let eb = null;
  for (let i = divergeAt; i < rows.length && rows[i].kind !== 'same' && !(ea && eb); i++) {
    ea = ea ?? rows[i].a;
    eb = eb ?? rows[i].b;
  }
  if (ea && eb) s += ` They diverge at step ${divergeAt + 1}: A ran ${desc(ea)} where B ran ${desc(eb)}.`;
  else if (ea) s += ` They diverge at step ${divergeAt + 1}: A ran ${desc(ea)}, which B skipped.`;
  else s += ` They diverge at step ${divergeAt + 1}: B ran ${desc(eb)}, which A never did.`;
  return s;
}

