#!/usr/bin/env node
// agent-trace command line: the same parser and detectors as the web app, in a terminal.
//
//   node cli/agent-trace.mjs summary <trace> [--prices prices.json] [--json]
//   node cli/agent-trace.mjs diff <a> <b> [--prices prices.json] [--json]
//   node cli/agent-trace.mjs validate <trace>
//
// Node built-ins only. Exit codes: 0 ok, 1 trace has errors (validate, or --strict), 2 usage.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { loadTrace } from '../docs/js/adapters.js';
import { buildRun } from '../docs/js/model.js';
import { diagnose } from '../docs/js/diagnose.js';
import { costBreakdown, checkPrices, PLACEHOLDER_PRICES } from '../docs/js/cost.js';
import { diffRuns } from '../docs/js/diff.js';
import { fmtDuration, fmtTokens, fmtMoney, fmtPct, fmtDelta } from '../docs/js/format.js';

const USAGE = `agent-trace: replay and analyze LLM agent runs

usage:
  agent-trace summary <trace> [--prices file.json] [--json] [--strict]
  agent-trace diff <a> <b> [--prices file.json] [--json]
  agent-trace validate <trace>

<trace> is agent-trace JSONL, or an OpenAI-style or Anthropic-style chat log.
Prices are dollars per million tokens; the built-in table is a placeholder.`;

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const bold = paint(1);
const dim = paint(2);
const red = paint(31);
const green = paint(32);
const amber = paint(33);
const SEV = { high: red('HIGH'), medium: amber('MED '), low: dim('LOW '), info: dim('INFO') };

export function parseArgs(argv) {
  const out = { cmd: argv[0], files: [], json: false, strict: false, prices: null };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--strict') out.strict = true;
    else if (a === '--prices') out.prices = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else out.files.push(a);
  }
  return out;
}

function load(file) {
  const text = readFileSync(file, 'utf8');
  const loaded = loadTrace(text);
  if (!loaded.events.length) throw new Error(`${file}: no valid events${loaded.errors.length ? ` (first error, line ${loaded.errors[0].line}: ${loaded.errors[0].message})` : ''}`);
  return { ...loaded, run: buildRun(loaded.events, { name: basename(file) }) };
}

function loadPrices(file) {
  if (!file) return PLACEHOLDER_PRICES;
  const prices = JSON.parse(readFileSync(file, 'utf8'));
  const err = checkPrices(prices);
  if (err) throw new Error(`${file}: ${err}`);
  return prices;
}

const pad = (s, n) => String(s).padEnd(n);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const lpad = (s, n) => String(s).padStart(n);
// visible length, ignoring color codes
const vis = (s) => String(s).replace(/\x1b\[\d+m/g, '').length;
const wrap = (text, width, indent) => {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (line && line.length + 1 + w.length > width) { lines.push(line); line = w; } else line = line ? `${line} ${w}` : w;
  }
  if (line) lines.push(line);
  return lines.map((l) => indent + l).join('\n');
};
const bar = (frac, width = 20) => {
  const n = Math.max(0, Math.min(width, Math.round(frac * width)));
  return '#'.repeat(n) + dim('.'.repeat(width - n));
};

export function summaryReport({ run, format, errors, warnings }, prices) {
  const cost = costBreakdown(run, prices);
  const diag = diagnose(run);
  const t = run.totals;
  const out = [];
  const status = run.status === 'success' ? green(run.status) : run.status ? red(run.status) : dim('no run_end');
  out.push(`${bold(run.name)}  ${status}`);
  if (format !== 'native') out.push(dim(`converted from an ${format}-style log (best effort)${run.meta?.synthetic_time ? ', timing estimated' : ''}`));
  out.push('');
  const rows = [
    ['duration', fmtDuration(run.duration)],
    ['cost (est.)', `${fmtMoney(cost.total)}${prices === PLACEHOLDER_PRICES ? dim('  placeholder prices') : ''}`],
    ['tokens', `${fmtTokens(t.input)} in, ${fmtTokens(t.output)} out, ${diag.metrics.cacheHitRate == null ? 'cache not recorded' : `${fmtPct(diag.metrics.cacheHitRate)} cached`}`],
    ['model calls', t.modelCalls],
    ['tool calls', `${t.toolCalls}${t.errors ? `, ${red(plural(t.errors, 'error'))}` : ''}`],
    ['agents', run.lanes.length],
    ['wasted', `${fmtTokens(diag.metrics.wastedTokens)} tokens in loops, retries and failed branches`],
  ];
  for (const [k, v] of rows) out.push(`  ${dim(pad(k, 13))}${v}`);
  if (errors.length || warnings.length) out.push(`  ${dim(pad('input', 13))}${errors.length ? amber(`${plural(errors.length, 'bad line')} skipped`) : 'clean'}${warnings.length ? dim(`, ${plural(warnings.length, 'warning')}`) : ''}`);

  out.push('', bold('By model'));
  const max = Math.max(...cost.byModel.map((m) => m.cost), 1e-12);
  for (const m of cost.byModel) out.push(`  ${pad(m.model, 16)}${lpad(m.calls, 4)} calls  ${lpad(fmtTokens(m.input), 7)} in  ${lpad(fmtTokens(m.output), 7)} out  ${lpad(fmtMoney(m.cost), 9)}  ${bar(m.cost / max, 16)}`);

  if (run.lanes.length > 1) {
    out.push('', bold('Agents'));
    for (const a of run.lanes) {
      const st = a.status === 'failure' ? red('failed') : a.status === 'cancelled' ? amber('cancelled') : a.status ? green(a.status) : '';
      out.push(`  ${pad(`${'  '.repeat(a.depth)}${a.id}`, 20)}${lpad(fmtDuration(a.end - a.start), 9)}  ${lpad(fmtTokens(a.tokens), 7)} tok  ${lpad(fmtMoney(cost.byAgent.get(a.id) ?? 0), 9)}  ${st}`);
    }
  }

  const info = diag.findings.filter((f) => f.severity === 'info').length;
  out.push('', bold(`Findings (${diag.findings.length - info}${info ? ` + ${info} info` : ''})`));
  if (!diag.findings.length) out.push(dim('  nothing to report'));
  for (const f of diag.findings) {
    out.push(`  ${SEV[f.severity]}  ${f.title}`);
    out.push(dim(wrap(f.detail, 88, '        ')));
    out.push(dim(`        events: ${f.eventIds.slice(0, 10).join(' ')}${f.eventIds.length > 10 ? ` +${f.eventIds.length - 10}` : ''}`));
  }
  return { text: out.join('\n'), cost, diag };
}

export function diffReport(A, B, prices) {
  const d = diffRuns(A.run, B.run, prices);
  const out = [];
  out.push(`${bold('A')} ${A.run.name}`, `${bold('B')} ${B.run.name}`, '');
  const metric = (label, a, b, fmt, lowerIsBetter = true) => {
    const delta = fmtDelta(a, b);
    const better = b === a ? dim : (b < a) === lowerIsBetter ? green : red;
    return `  ${pad(label, 13)}${lpad(fmt(a), 11)}  ${lpad(fmt(b), 11)}  ${better(lpad(delta, 6))}`;
  };
  out.push(dim(`  ${pad('', 13)}${lpad('A', 11)}  ${lpad('B', 11)}  ${lpad('change', 6)}`));
  out.push(`  ${pad('outcome', 13)}${lpad(d.a.status, 11)}  ${lpad(d.b.status, 11)}`);
  out.push(metric('duration', d.a.duration, d.b.duration, fmtDuration));
  out.push(metric('cost (est.)', d.a.cost, d.b.cost, fmtMoney));
  out.push(metric('tokens', d.a.tokens, d.b.tokens, fmtTokens));
  out.push(metric('model calls', d.a.modelCalls, d.b.modelCalls, String));
  out.push(metric('tool calls', d.a.toolCalls, d.b.toolCalls, String));
  out.push(metric('errors', d.a.errors, d.b.errors, String));
  out.push(metric('steps', d.a.steps, d.b.steps, String));
  out.push('', wrap(d.verdict, 92, ''), '');
  out.push(bold('Aligned steps'), dim(`  ${d.sameSteps} same, ${d.rows.length - d.sameSteps} different`));
  const mark = { same: dim(' '), changed: amber('~'), 'only-a': red('-'), 'only-b': green('+') };
  const label = (e) => (!e ? '' : e.type === 'tool_call' ? `${e.name} ${JSON.stringify(e.args ?? {}).slice(0, 34)}` : e.type === 'model_call' ? `${e.model} ${fmtTokens(e.input_tokens)}` : e.type.replace('_', ' '));
  d.rows.forEach((r, i) => {
    const flag = i === d.divergeAt ? amber(' <- diverges') : '';
    const left = label(r.a);
    out.push(`${lpad(i + 1, 4)} ${mark[r.kind]} ${left}${' '.repeat(Math.max(1, 46 - vis(left)))}${label(r.b)}${flag}`);
  });
  return { text: out.join('\n'), diff: d };
}

export function main(argv, io = { log: console.log, err: console.error }) {
  let args;
  try { args = parseArgs(argv); } catch (e) { io.err(e.message); io.err(USAGE); return 2; }
  const need = { summary: 1, validate: 1, diff: 2 }[args.cmd];
  if (!need || args.files.length !== need) { io.err(USAGE); return 2; }
  try {
    const prices = loadPrices(args.prices);
    if (args.cmd === 'validate') {
      const loaded = loadTrace(readFileSync(args.files[0], 'utf8'));
      for (const e of loaded.errors) io.log(`line ${e.line}: ${red('error')} ${e.message}`);
      for (const w of loaded.warnings) io.log(`${w.line ? `line ${w.line}: ` : ''}${amber('warning')} ${w.message}`);
      io.log(`${plural(loaded.events.length, 'valid event')}, ${plural(loaded.errors.length, 'error')}, ${plural(loaded.warnings.length, 'warning')} (${loaded.format})`);
      return loaded.errors.length ? 1 : 0;
    }
    if (args.cmd === 'summary') {
      const t = load(args.files[0]);
      const r = summaryReport(t, prices);
      if (args.json) io.log(JSON.stringify({ name: t.run.name, status: t.run.status, durationMs: t.run.duration, totals: t.run.totals, cost: r.cost.total, byModel: r.cost.byModel, metrics: r.diag.metrics, findings: r.diag.findings, inputErrors: t.errors }, null, 2));
      else io.log(r.text);
      return args.strict && t.errors.length ? 1 : 0;
    }
    const r = diffReport(load(args.files[0]), load(args.files[1]), prices);
    if (args.json) {
      const slim = (e) => e && { id: e.id, type: e.type, name: e.name, model: e.model };
      io.log(JSON.stringify({ a: r.diff.a, b: r.diff.b, verdict: r.diff.verdict, divergeAt: r.diff.divergeAt, rows: r.diff.rows.map((x) => ({ kind: x.kind, a: slim(x.a), b: slim(x.b) })) }, null, 2));
    } else io.log(r.text);
    return 0;
  } catch (e) {
    io.err(`agent-trace: ${e.code === 'ENOENT' ? `no such file: ${e.path}` : e.message}`);
    return 2;
  }
}

if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))) process.exitCode = main(process.argv.slice(2));
