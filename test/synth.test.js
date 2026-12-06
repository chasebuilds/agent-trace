import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXAMPLES, mulberry32, stressRun } from '../docs/js/synth.js';
import { toJSONL, parseTrace } from '../docs/js/schema.js';
import { example } from './helpers.js';

test('the random generator is deterministic per seed', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  const c = mulberry32(43);
  const xs = [a(), a(), a()];
  assert.deepEqual(xs, [b(), b(), b()]);
  assert.notDeepEqual(xs, [c(), c(), c()]);
  for (const x of xs) assert.ok(x >= 0 && x < 1);
});

test('bundled example files match the generator byte for byte', () => {
  for (const ex of EXAMPLES) assert.equal(example(`${ex.id}.jsonl`), toJSONL(ex.make()), `${ex.id} is stale: run node tools/make-examples.mjs`);
});

test('every example is valid with no errors and no warnings', () => {
  for (const ex of EXAMPLES) {
    const r = parseTrace(example(`${ex.id}.jsonl`));
    assert.deepEqual(r.errors, [], ex.id);
    assert.deepEqual(r.warnings, [], ex.id);
    assert.equal(r.events[0].type, 'run_start', ex.id);
    assert.equal(r.events[r.events.length - 1].type, 'run_end', ex.id);
  }
});

test('example ids are unique and every example has a label and blurb', () => {
  assert.equal(new Set(EXAMPLES.map((e) => e.id)).size, EXAMPLES.length);
  for (const e of EXAMPLES) assert.ok(e.label && e.blurb);
});

test('the stress generator makes the asked size, is valid and repeatable', () => {
  const a = stressRun(5000);
  assert.ok(a.length >= 5000 && a.length < 5200, String(a.length));
  assert.deepEqual(parseTrace(toJSONL(a)).errors, []);
  assert.equal(toJSONL(stressRun(2000)), toJSONL(stressRun(2000)));
});
