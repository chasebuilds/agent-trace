import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callCost, priceFor, costBreakdown, contextSeries, prefixCosts, checkPrices, PLACEHOLDER_PRICES } from '../docs/js/cost.js';
import { trace, exampleRun } from './helpers.js';

const prices = { big: { input: 10, output: 30, cache_read: 1, cache_write: 12.5 }, 'fam-*': { input: 2, output: 4 }, 'fam-x*': { input: 3, output: 6 }, '*': { input: 1, output: 1 } };
const call = (extra) => ({ type: 'model_call', model: 'big', input_tokens: 1_000_000, output_tokens: 0, ...extra });

test('plain input and output are priced per million tokens', () => {
  assert.equal(callCost(call({}), prices), 10);
  assert.equal(callCost(call({ input_tokens: 0, output_tokens: 500_000 }), prices), 15);
});

test('cache reads and writes are carved out of input at their own rates', () => {
  // 600k plain at 10, 300k read at 1, 100k written at 12.5
  const c = callCost(call({ cache_read_tokens: 300_000, cache_write_tokens: 100_000 }), prices);
  assert.ok(Math.abs(c - (6 + 0.3 + 1.25)) < 1e-12, c);
});

test('price lookup: exact, then longest prefix*, then *', () => {
  assert.equal(priceFor('big', prices), prices.big);
  assert.equal(priceFor('fam-y', prices), prices['fam-*']);
  assert.equal(priceFor('fam-xl', prices), prices['fam-x*']);
  assert.equal(priceFor('other', prices), prices['*']);
});

test('with no matching row and no * the cost is zero, not NaN', () => {
  assert.equal(callCost(call({ model: 'nobody' }), { big: prices.big }), 0);
});

test('missing price fields count as zero', () => {
  assert.equal(callCost(call({ model: 'fam-y', cache_read_tokens: 500_000 }), prices), 1);
});

test('non-model events cost nothing', () => {
  assert.equal(callCost({ type: 'tool_call', name: 'x' }, prices), 0);
});

test('breakdown totals match the sum of call costs and the curve ends at the total', () => {
  const run = exampleRun('parallel-research');
  const b = costBreakdown(run, PLACEHOLDER_PRICES);
  const sum = run.events.reduce((s, e) => s + callCost(e, PLACEHOLDER_PRICES), 0);
  assert.ok(Math.abs(b.total - sum) < 1e-12);
  assert.ok(Math.abs(b.series[b.series.length - 1][1] - b.total) < 1e-12);
  assert.ok(Math.abs(b.byModel.reduce((s, m) => s + m.cost, 0) - b.total) < 1e-12);
  assert.ok(Math.abs([...b.byAgent.values()].reduce((s, x) => s + x, 0) - b.total) < 1e-12);
});

test('the cumulative cost curve never goes down and is in time order', () => {
  const { series } = costBreakdown(exampleRun('retry-storm'));
  for (let i = 1; i < series.length; i++) {
    assert.ok(series[i][0] >= series[i - 1][0]);
    assert.ok(series[i][1] >= series[i - 1][1]);
  }
});

test('byModel is sorted by cost and counts calls', () => {
  const b = costBreakdown(exampleRun('parallel-research'));
  assert.deepEqual(b.byModel.map((m) => m.model).sort(), ['atlas-large', 'atlas-mini']);
  for (let i = 1; i < b.byModel.length; i++) assert.ok(b.byModel[i - 1].cost >= b.byModel[i].cost);
  assert.equal(b.byModel[0].calls + b.byModel[1].calls, 19);
});

test('context series has one point per model call per agent, and grows in the retry loop', () => {
  const run = exampleRun('retry-storm');
  const s = contextSeries(run).get('main');
  assert.equal(s.length, run.totals.modelCalls);
  assert.ok(s[s.length - 1][1] > s[0][1] * 10);
});

test('prefix costs are cumulative per event', () => {
  const t = trace();
  t.model(0, { input_tokens: 1_000_000, output_tokens: 0, model: 'x' });
  t.tool(600, 'grep');
  t.model(800, { input_tokens: 0, output_tokens: 1_000_000, model: 'x' });
  const p = prefixCosts(t.run(), { '*': { input: 1, output: 2 } });
  assert.deepEqual([...p], [0, 1, 1, 3]);
});

test('price table validation catches negative and non-numeric values', () => {
  assert.equal(checkPrices(PLACEHOLDER_PRICES), null);
  assert.match(checkPrices({ a: { input: -1 } }), /a.input/);
  assert.match(checkPrices({ a: { output: '3' } }), /a.output/);
  assert.match(checkPrices({ a: null }), /row must be an object/);
  assert.match(checkPrices(null), /object/);
});

test('the placeholder table is frozen so the app cannot mutate it by accident', () => {
  assert.ok(Object.isFrozen(PLACEHOLDER_PRICES));
});
