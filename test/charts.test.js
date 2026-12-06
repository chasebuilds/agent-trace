import { test } from 'node:test';
import assert from 'node:assert/strict';
import { niceYStep, stepDecimals } from '../docs/js/charts.js';

test('y axis steps are round and give at most four intervals', () => {
  for (const v of [0.13, 0.36, 0.0042, 17500, 43500, 1, 999, 2.5e6]) {
    const st = niceYStep(v);
    const m = st / 10 ** Math.floor(Math.log10(st) + 1e-9);
    assert.ok([1, 2, 2.5, 5].some((x) => Math.abs(x - m) < 1e-9), `${v} -> ${st}`);
    assert.ok(Math.ceil(v / st - 1e-9) <= 4, `${v} -> ${st}`);
  }
  assert.equal(niceYStep(0.13), 0.05);
  assert.equal(niceYStep(17500), 5000);
});

test('tick labels get exactly the decimals their step needs', () => {
  assert.deepEqual([0.05, 0.025, 5000, 2.5, 0.001].map(stepDecimals), [2, 3, 0, 1, 3]);
});
