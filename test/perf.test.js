// Performance budget: a 50k-event trace must go through the whole pipeline well
// inside a budget that still holds on a slow CI runner. Measured numbers live in the README.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { stressRun } from '../docs/js/synth.js';
import { toJSONL } from '../docs/js/schema.js';
import { loadTrace } from '../docs/js/adapters.js';
import { buildRun, visibleSpans } from '../docs/js/model.js';
import { diagnose } from '../docs/js/diagnose.js';
import { costBreakdown } from '../docs/js/cost.js';
import { diffRuns } from '../docs/js/diff.js';

test('50k events: parse, build, diagnose, cost and diff inside the budget', () => {
  const text = toJSONL(stressRun(50000));
  const t = {};
  let t0 = performance.now();
  const { events, errors } = loadTrace(text);
  t.parse = performance.now() - t0;
  assert.equal(errors.length, 0);
  assert.ok(events.length >= 50000);
  t0 = performance.now();
  const run = buildRun(events);
  t.build = performance.now() - t0;
  t0 = performance.now();
  diagnose(run);
  t.diagnose = performance.now() - t0;
  t0 = performance.now();
  costBreakdown(run);
  t.cost = performance.now() - t0;
  t0 = performance.now();
  const other = buildRun(loadTrace(toJSONL(stressRun(50000, 8))).events);
  t0 = performance.now();
  const d = diffRuns(run, other);
  t.diff = performance.now() - t0;
  assert.ok(d.rows.length > 0);
  const total = t.parse + t.build + t.diagnose + t.cost;
  assert.ok(total < 5000, JSON.stringify(t));
  assert.ok(t.diff < 5000, JSON.stringify(t));
});

test('visible-span lookup on the largest lane stays sub-millisecond on average', () => {
  const run = buildRun(loadTrace(toJSONL(stressRun(50000))).events);
  const lane = run.lanes.reduce((a, b) => (b.spans.length > a.spans.length ? b : a));
  const t0 = performance.now();
  let n = 0;
  for (let i = 0; i < 1000; i++) {
    const s = (run.duration * i) / 1000;
    n += visibleSpans(lane, s, s + run.duration / 200).length;
  }
  assert.ok(n > 0);
  assert.ok((performance.now() - t0) / 1000 < 1);
});
