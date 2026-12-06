import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeState, decodeState, VIEWS } from '../docs/js/state.js';
import { fmtDuration, fmtClock, fmtTokens, fmtMoney, fmtBytes, fmtDelta, niceStep, fmtPct } from '../docs/js/format.js';

test('URL state round-trips', () => {
  const s = { run: 'retry-storm', view: 'diag', ev: 'e42', cmp: 'diff-after', find: 'f3' };
  assert.deepEqual(decodeState(encodeState(s)), s);
});

test('the default view is left out of the hash', () => {
  assert.equal(encodeState({ run: 'clean-fix', view: 'timeline' }), '#run=clean-fix');
  assert.equal(encodeState({}), '');
});

test('decode drops unknown views and malformed ids instead of throwing', () => {
  const s = decodeState('#run=../../etc&view=admin&ev=%3Cscript%3E&find=x1&cmp=ok');
  assert.deepEqual(s, { run: null, view: 'timeline', ev: null, cmp: 'ok', find: null });
  assert.deepEqual(decodeState(undefined).view, 'timeline');
  assert.deepEqual(decodeState('%%%').view, 'timeline');
});

test('every view name survives a round trip', () => {
  for (const v of VIEWS) assert.equal(decodeState(encodeState({ run: 'a', view: v })).view, v);
});

test('durations read naturally at every scale', () => {
  assert.equal(fmtDuration(850), '850 ms');
  assert.equal(fmtDuration(1234), '1.23 s');
  assert.equal(fmtDuration(12400), '12.4 s');
  assert.equal(fmtDuration(185000), '3m 05s');
  assert.equal(fmtDuration(3723000), '1h 02m');
  assert.equal(fmtDuration(NaN), '-');
});

test('clock labels adapt to the tick step', () => {
  assert.equal(fmtClock(65000), '1:05');
  assert.equal(fmtClock(3723000), '1:02:03');
  assert.equal(fmtClock(250, 50), '250ms');
  assert.equal(fmtClock(1500, 500), '1.5s');
});

test('token, money, byte and percent formatting', () => {
  assert.deepEqual([fmtTokens(950), fmtTokens(1234), fmtTokens(12345), fmtTokens(123456), fmtTokens(1250000)], ['950', '1.23k', '12.3k', '123k', '1.25M']);
  assert.deepEqual([fmtMoney(0), fmtMoney(0.0042), fmtMoney(0.18), fmtMoney(1240.4)], ['$0.00', '$0.0042', '$0.18', '$1,240']);
  assert.deepEqual([fmtBytes(512), fmtBytes(3482), fmtBytes(1258291)], ['512 B', '3.4 KB', '1.2 MB']);
  assert.equal(fmtPct(0.513), '51%');
});

test('relative change is signed and handles zero', () => {
  assert.equal(fmtDelta(100, 59), '-41%');
  assert.equal(fmtDelta(100, 112), '+12%');
  assert.equal(fmtDelta(0, 0), '0%');
  assert.equal(fmtDelta(0, 5), 'new');
});

test('axis steps are round numbers that give about the asked tick count', () => {
  assert.equal(niceStep(60000, 6), 10000);
  assert.equal(niceStep(175000, 8), 30000);
  assert.equal(niceStep(900, 9), 100);
  assert.ok(niceStep(1e9, 8) % 3600000 === 0);
});
