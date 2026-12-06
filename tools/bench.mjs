// Pipeline timings in node: median of several runs per stage, for the README.
// node tools/bench.mjs [events]
import { performance } from 'node:perf_hooks';
import { stressRun } from '../docs/js/synth.js';
import { toJSONL } from '../docs/js/schema.js';
import { loadTrace } from '../docs/js/adapters.js';
import { buildRun } from '../docs/js/model.js';
import { diagnose } from '../docs/js/diagnose.js';
import { costBreakdown } from '../docs/js/cost.js';
import { diffRuns } from '../docs/js/diff.js';

const n = Number(process.argv[2]) || 50000;
const REPS = 7;
const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
const time = (fn) => {
  const xs = [];
  let out;
  for (let i = 0; i < REPS; i++) {
    const t0 = performance.now();
    out = fn();
    xs.push(performance.now() - t0);
  }
  return [median(xs), out];
};

const [gen, events] = time(() => stressRun(n));
const text = toJSONL(events);
const [parse, loaded] = time(() => loadTrace(text));
const [build, run] = time(() => buildRun(loaded.events));
const [diag] = time(() => diagnose(run));
const [cost] = time(() => costBreakdown(run));
const other = buildRun(loadTrace(toJSONL(stressRun(n, 8))).events);
const [diff] = time(() => diffRuns(run, other));

const rows = [
  ['events', loaded.events.length.toLocaleString('en-US')],
  ['file size', `${(text.length / 1048576).toFixed(1)} MB`],
  ['generate', `${gen.toFixed(0)} ms`],
  ['parse + validate', `${parse.toFixed(0)} ms`],
  ['build run', `${build.toFixed(0)} ms`],
  ['diagnose', `${diag.toFixed(0)} ms`],
  ['cost', `${cost.toFixed(0)} ms`],
  ['diff vs another 50k run', `${diff.toFixed(0)} ms`],
];
console.log(`node ${process.version}, median of ${REPS}`);
for (const [k, v] of rows) console.log(`  ${k.padEnd(26)}${v}`);
