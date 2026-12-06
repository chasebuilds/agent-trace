import { test } from 'node:test';
import assert from 'node:assert/strict';
import { myers, alignRows, diffRuns, stepKey, stepsOf, verdict } from '../docs/js/diff.js';
import { trace, exampleRun } from './helpers.js';

const apply = (a, b, ops) => {
  // replaying the edit script must give back both inputs
  const outA = ops.filter((o) => o.op !== 'insert').map((o) => a[o.a]);
  const outB = ops.filter((o) => o.op !== 'delete').map((o) => b[o.b]);
  return [outA.join(''), outB.join('')];
};

test('myers: identical sequences are all equal', () => {
  const ops = myers([...'abc'], [...'abc']);
  assert.deepEqual(ops.map((o) => o.op), ['equal', 'equal', 'equal']);
});

test('myers: the classic ABCABBA / CBABAC example has edit distance 5', () => {
  const a = [...'ABCABBA'];
  const b = [...'CBABAC'];
  const ops = myers(a, b);
  assert.equal(ops.filter((o) => o.op !== 'equal').length, 5);
  assert.deepEqual(apply(a, b, ops), ['ABCABBA', 'CBABAC']);
});

test('myers: empty inputs', () => {
  assert.deepEqual(myers([], []), []);
  assert.deepEqual(myers([], ['x']).map((o) => o.op), ['insert']);
  assert.deepEqual(myers(['x'], []).map((o) => o.op), ['delete']);
});

test('myers: random sequences always reconstruct both sides', () => {
  let seed = 3;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let k = 0; k < 40; k++) {
    const a = Array.from({ length: Math.floor(rnd() * 30) }, () => 'abcd'[Math.floor(rnd() * 4)]);
    const b = Array.from({ length: Math.floor(rnd() * 30) }, () => 'abcd'[Math.floor(rnd() * 4)]);
    assert.deepEqual(apply(a, b, myers(a, b)), [a.join(''), b.join('')]);
  }
});

test('myers: beyond the distance cap it falls back to prefix and suffix matching', () => {
  const a = ['s', ...'x'.repeat(50), 'e'];
  const b = ['s', ...'y'.repeat(50), 'e'];
  const ops = myers(a, b, 10);
  assert.equal(ops[0].op, 'equal');
  assert.equal(ops[ops.length - 1].op, 'equal');
  assert.deepEqual(apply(a, b, ops), [a.join(''), b.join('')]);
});

test('step keys: tool name and args matter, token counts do not', () => {
  const m1 = { type: 'model_call', model: 'm', input_tokens: 1 };
  const m2 = { type: 'model_call', model: 'm', input_tokens: 999 };
  assert.equal(stepKey(m1), stepKey(m2));
  assert.notEqual(stepKey({ type: 'tool_call', name: 'r', args: { p: 'a' } }), stepKey({ type: 'tool_call', name: 'r', args: { p: 'b' } }));
  assert.equal(stepKey({ type: 'tool_call', name: 'r', args: { a: 1, b: 2 } }), stepKey({ type: 'tool_call', name: 'r', args: { b: 2, a: 1 } }));
});

test('alignRows pairs same-kind steps in a changed block as "changed"', () => {
  const A = [{ type: 'tool_call', name: 'read_file', args: { p: 'a' } }];
  const B = [{ type: 'tool_call', name: 'grep', args: {} }, { type: 'tool_call', name: 'read_file', args: { p: 'b' } }];
  const rows = alignRows(A, B, myers(A.map(stepKey), B.map(stepKey)));
  assert.deepEqual(rows.map((r) => r.kind), ['only-b', 'changed']);
  assert.equal(rows[1].a.args.p, 'a');
});

test('diff of a run with itself: no divergence', () => {
  const d = diffRuns(exampleRun('clean-fix'), exampleRun('clean-fix'));
  assert.equal(d.divergeAt, -1);
  assert.equal(d.sameSteps, d.rows.length);
  assert.match(d.verdict, /identical steps/);
});

test('diff pair: shared prefix, divergence at the first different step', () => {
  const a = exampleRun('diff-before');
  const b = exampleRun('diff-after');
  const d = diffRuns(a, b);
  assert.equal(d.divergeAt, 4);
  assert.equal(d.rows[3].kind, 'same');
  assert.equal(d.rows[4].a?.name, 'read_file');
  assert.match(d.verdict, /diverge at step 5: A ran read_file \(src\/server\.js\) where B ran grep \(rateLimit\)/);
});

test('diff pair: every step of both runs appears exactly once, in order', () => {
  const a = exampleRun('diff-before');
  const b = exampleRun('diff-after');
  const d = diffRuns(a, b);
  assert.deepEqual(d.rows.filter((r) => r.a).map((r) => r.a.id), stepsOf(a).map((e) => e.id));
  assert.deepEqual(d.rows.filter((r) => r.b).map((r) => r.b.id), stepsOf(b).map((e) => e.id));
});

test('diff pair: B is cheaper and faster with the same outcome', () => {
  const d = diffRuns(exampleRun('diff-before'), exampleRun('diff-after'));
  assert.ok(d.b.cost < d.a.cost / 3);
  assert.ok(d.b.duration < d.a.duration);
  assert.equal(d.a.status, d.b.status);
  assert.match(d.verdict, /^Both runs ended with success, B cost \d+% less/);
});

test('verdict mentions a change of outcome first', () => {
  const s = verdict({ status: 'failure', cost: 1, duration: 10 }, { status: 'success', cost: 2, duration: 5 }, [], -1);
  assert.match(s, /^B succeeded where A ended with failure, B cost 100% more, took 50% less time/);
});

test('steps exclude run_start and run_end', () => {
  const t = trace();
  t.end(0);
  t.tool(1, 'x');
  assert.deepEqual(stepsOf(t.run()).map((e) => e.type), ['tool_call']);
});
