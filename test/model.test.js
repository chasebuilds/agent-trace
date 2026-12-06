import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRun, visibleSpans, lowerBound, eventAt, labelOf } from '../docs/js/model.js';
import { trace, exampleRun } from './helpers.js';

test('times are relative to the first event and spans get start, end and duration', () => {
  const t = trace();
  t.user(1000);
  t.model(1500, { latency_ms: 700 });
  t.tool(2200, 'grep', {}, { duration_ms: 50 });
  const run = t.run();
  assert.deepEqual(run.events.map((e) => [e.start, e.end]), [[0, 0], [500, 1200], [1200, 1250]]);
  assert.equal(run.duration, 1250);
});

test('events are sorted by time, ties keep file order', () => {
  const t = trace();
  t.tool(50, 'b');
  t.tool(10, 'a');
  t.tool(50, 'c');
  assert.deepEqual(t.run().events.map((e) => e.name), ['a', 'b', 'c']);
});

test('totals add up tokens, calls and errors', () => {
  const t = trace();
  t.model(0, { input_tokens: 100, output_tokens: 10, cache_read_tokens: 40 });
  t.model(600, { input_tokens: 200, output_tokens: 20, error: 'overloaded' });
  t.tool(1200, 'x', {}, { error: 'nope' });
  t.tool(1400, 'x');
  const { totals } = t.run();
  assert.equal(totals.input, 300);
  assert.equal(totals.output, 30);
  assert.equal(totals.cacheRead, 40);
  assert.equal(totals.modelCalls, 2);
  assert.equal(totals.toolCalls, 2);
  assert.equal(totals.errors, 2);
});

test('subagents become lanes in depth-first order under their parent', () => {
  const t = trace();
  t.model(0);
  t.spawn(100, 'b');
  t.spawn(50, 'a');
  t.spawn(200, 'a1', 'a');
  t.model(300, { agent: 'a1' });
  t.join(900, 'a1', 'success', 'a');
  t.join(1000, 'a');
  t.join(1100, 'b', 'failure');
  const run = t.run();
  assert.deepEqual(run.lanes.map((l) => [l.id, l.depth]), [['main', 0], ['a', 1], ['a1', 2], ['b', 1]]);
  assert.equal(run.agents.get('b').status, 'failure');
  assert.equal(run.agents.get('a1').parent, 'a');
});

test('a parent cycle does not hang lane layout', () => {
  const t = trace();
  t.model(0);
  t.spawn(10, 'x', 'y');
  t.spawn(20, 'y', 'x');
  const run = t.run();
  assert.equal(run.lanes.length, 3);
});

test('a trace with no main agent events drops the empty main lane', () => {
  const t = trace();
  t.model(0, { agent: 'solo' });
  const run = t.run();
  assert.deepEqual(run.lanes.map((l) => l.id), ['solo']);
});

test('run_start and run_end set name, status and summary', () => {
  const run = exampleRun('retry-storm');
  assert.equal(run.name, 'Upgrade the date library and fix the build');
  assert.equal(run.status, 'failure');
  assert.match(run.summary, /parseRange/);
});

test('children index links tool calls to the model call that asked for them', () => {
  const run = exampleRun('clean-fix');
  const m = run.events.find((e) => e.type === 'model_call');
  const kids = run.children.get(m.id);
  assert.equal(kids.length, 1);
  assert.equal(kids[0].name, 'read_file');
});

test('visibleSpans finds long spans that start before the window', () => {
  const t = trace();
  t.tool(0, 'long', {}, { duration_ms: 10000 });
  for (let i = 1; i <= 50; i++) t.tool(10000 + i * 10, 'short', {}, { duration_ms: 5 });
  const lane = t.run().lanes[0];
  const v = visibleSpans(lane, 5000, 6000);
  assert.deepEqual(v.map((e) => e.name), ['long']);
  assert.equal(visibleSpans(lane, 10100, 10125).length, 3);
});

test('lowerBound and eventAt are binary searches with sane edges', () => {
  const spans = [0, 10, 10, 20].map((start) => ({ start }));
  assert.equal(lowerBound(spans, -1), 0);
  assert.equal(lowerBound(spans, 10), 1);
  assert.equal(lowerBound(spans, 99), 4);
  const run = exampleRun('clean-fix');
  assert.equal(eventAt(run, -5), 0);
  assert.equal(eventAt(run, 1e12), run.events.length - 1);
  const mid = run.events[5];
  assert.equal(run.events[eventAt(run, mid.start)].start, mid.start);
});

test('labels are short and specific', () => {
  assert.equal(labelOf({ type: 'tool_call', name: 'grep' }), 'grep');
  assert.equal(labelOf({ type: 'model_call', model: 'm' }), 'm');
  assert.equal(labelOf({ type: 'subagent_end', agent: 'w', status: 'failure' }), 'w failure');
});

test('an empty main lane is kept when subagents hang off it', () => {
  const t = trace();
  t.spawn(0, 'worker', 'main', 'job');
  t.model(10, { agent: 'worker' });
  t.join(600, 'worker', 'success', 'main');
  const run = t.run();
  assert.deepEqual(run.lanes.map((l) => [l.id, l.depth]), [['main', 0], ['worker', 1]]);
});
