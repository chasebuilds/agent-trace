import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnose, findLoops, findRetryStorms, findOscillations, findErrors, findIdleGaps, findSlowTools, findFailedBranches, cacheStats, stableStringify, DEFAULTS } from '../docs/js/diagnose.js';
import { trace, exampleRun } from './helpers.js';

const kinds = (run) => diagnose(run).findings.map((f) => f.kind);

test('stableStringify ignores key order', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] }), stableStringify({ a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.equal(stableStringify(undefined), 'null');
});

test('loop: the same call repeated within the window is found once', () => {
  const t = trace();
  let ts = 0;
  for (let i = 0; i < 4; i++) {
    t.model(ts += 1000);
    t.tool(ts += 600, 'run_tests', { cmd: 'npm test' });
    t.tool(ts += 200, 'edit_file', { path: 'a.js', n: i });
  }
  const loops = findLoops(t.run());
  assert.equal(loops.length, 1);
  assert.equal(loops[0].metric.repeats, 4);
  assert.equal(loops[0].eventIds.length, 4);
});

test('loop: argument order does not hide a repeat', () => {
  const t = trace();
  t.tool(0, 'q', { a: 1, b: 2 });
  t.tool(200, 'q', { b: 2, a: 1 });
  t.tool(400, 'q', { a: 1, b: 2 });
  assert.equal(findLoops(t.run()).length, 1);
});

test('loop: repeats far apart are not a loop', () => {
  const t = trace();
  let ts = 0;
  for (let i = 0; i < 3; i++) {
    t.tool(ts += 100, 'read_file', { path: 'a.js' });
    for (let k = 0; k < DEFAULTS.loopWindow + 1; k++) t.tool(ts += 100, 'grep', { q: `${i}-${k}` });
  }
  assert.equal(findLoops(t.run()).length, 0);
});

test('loop: two calls are not enough', () => {
  const t = trace();
  t.tool(0, 'x', { a: 1 });
  t.tool(100, 'x', { a: 1 });
  assert.deepEqual(findLoops(t.run()), []);
});

test('loop: repeats in different agents are not merged', () => {
  const t = trace();
  t.spawn(0, 'w1');
  t.spawn(0, 'w2');
  t.tool(10, 'x', {}, { agent: 'w1' });
  t.tool(20, 'x', {}, { agent: 'w2' });
  t.tool(30, 'x', {}, { agent: 'w1' });
  t.tool(40, 'x', {}, { agent: 'w2' });
  assert.deepEqual(findLoops(t.run()), []);
});

test('loop: wasted tokens count the model calls behind the repeats, not the first call', () => {
  const t = trace();
  t.model(0, { input_tokens: 100, output_tokens: 0 });
  const first = t.tool(600, 'x', {});
  t.model(800, { input_tokens: 1000, output_tokens: 10 });
  t.tool(1400, 'x', {}, { parent_id: undefined });
  t.model(1600, { input_tokens: 2000, output_tokens: 20 });
  t.tool(2200, 'x', {});
  const [loop] = findLoops(t.run());
  assert.equal(loop.metric.wastedTokens, 3030);
  assert.equal(loop.eventIds[0], first.id);
});

test('retry storm: consecutive failures of one tool, ending in success', () => {
  const t = trace();
  t.tool(0, 'fetch', { u: 1 }, { error: '429' });
  t.model(200);
  t.tool(800, 'fetch', { u: 1 }, { error: '429' });
  t.tool(1000, 'fetch', { u: 1 }, { error: '429' });
  t.tool(1200, 'fetch', { u: 1 });
  const [s] = findRetryStorms(t.run());
  assert.equal(s.metric.calls, 4);
  assert.equal(s.metric.failed, 3);
  assert.match(s.detail, /succeeding only on the last try/);
});

test('retry storm: a different tool in between breaks the chain', () => {
  const t = trace();
  t.tool(0, 'fetch', {}, { error: 'x' });
  t.tool(100, 'fetch', {}, { error: 'x' });
  t.tool(200, 'grep', {});
  t.tool(300, 'fetch', {}, { error: 'x' });
  assert.deepEqual(findRetryStorms(t.run()), []);
});

test('retry storm: a loop made only of storm calls is reported once, as a storm', () => {
  const t = trace();
  for (let i = 0; i < 5; i++) t.tool(i * 100, 'fetch', { u: 1 }, { error: '503' });
  const k = kinds(t.run());
  assert.equal(k.filter((x) => x === 'retry-storm').length, 1);
  assert.equal(k.filter((x) => x === 'loop').length, 0);
});

test('oscillation: going back to an earlier version of a file is flagged', () => {
  const t = trace();
  const A = { path: 'f.js', old: 'a', new: 'b' };
  const B = { path: 'f.js', old: 'b', new: 'a' };
  t.tool(0, 'edit_file', A);
  t.tool(100, 'edit_file', B);
  t.tool(200, 'edit_file', A);
  const [o] = findOscillations(t.run());
  assert.equal(o.metric.reverts, 1);
  assert.equal(o.metric.versions, 2);
  assert.match(o.title, /f\.js/);
});

test('oscillation: steady progress on a file is not flagged', () => {
  const t = trace();
  for (let i = 0; i < 5; i++) t.tool(i * 100, 'write_file', { path: 'f.js', content: `v${i}` });
  assert.deepEqual(findOscillations(t.run()), []);
});

test('oscillation: only edit-like tools with a target path count', () => {
  const t = trace();
  for (const q of ['a', 'b', 'a']) t.tool(0, 'search', { path: 'x', q });
  for (const c of ['a', 'b', 'a']) t.tool(0, 'edit_file', { content: c });
  assert.deepEqual(findOscillations(t.run()), []);
});

test('errors are grouped by tool with distinct messages counted', () => {
  const t = trace();
  t.tool(0, 'fetch', {}, { error: '429 Too Many Requests' });
  t.tool(10, 'fetch', {}, { error: '429 Too Many Requests' });
  t.tool(20, 'fetch', {}, { error: 'timeout' });
  t.tool(30, 'grep', {}, { error: 'bad regex' });
  t.model(40, { error: 'overloaded' });
  const e = findErrors(t.run());
  assert.equal(e.length, 3);
  const fetch = e.find((f) => /fetch/.test(f.title));
  assert.equal(fetch.metric.count, 3);
  assert.equal(fetch.metric.distinct, 2);
  assert.match(fetch.detail, /429 Too Many Requests \(x2\)/);
  assert.ok(e.some((f) => /model call failed/.test(f.title)));
});

test('failed branch: a failed subagent and its children count as waste', () => {
  const t = trace();
  t.spawn(0, 'w');
  t.model(10, { agent: 'w', input_tokens: 5000, output_tokens: 100 });
  t.spawn(600, 'w-child', 'w');
  t.model(610, { agent: 'w-child', input_tokens: 3000, output_tokens: 50 });
  t.join(1200, 'w-child', 'success', 'w');
  t.join(1300, 'w', 'failure');
  const [f] = findFailedBranches(t.run());
  assert.equal(f.metric.wastedTokens, 8150);
  assert.equal(f.metric.modelCalls, 2);
});

test('idle gaps: only gaps where nothing runs in any agent count', () => {
  const t = trace();
  t.model(0, { latency_ms: 1000 });
  t.spawn(1000, 'w');
  t.tool(1000, 'long', {}, { agent: 'w', duration_ms: 20000 });
  t.model(21000, { latency_ms: 1000 });
  t.model(30000, { latency_ms: 1000 });
  const [g] = findIdleGaps(t.run());
  assert.equal(g.metric.gaps, 1);
  assert.equal(g.metric.idleMs, 8000);
});

test('slow tools: ranked by duration and compared with the median of the same tool', () => {
  const t = trace();
  for (let i = 0; i < 5; i++) t.tool(i * 1000, 'fetch', {}, { duration_ms: 100 });
  t.tool(9000, 'fetch', {}, { duration_ms: 20000 });
  const [s] = findSlowTools(t.run());
  assert.equal(s.metric.slowestMs, 20000);
  assert.match(s.detail, /200\.0x the median fetch call/);
});

test('cache stats: hit rate overall and per model', () => {
  const t = trace();
  t.model(0, { input_tokens: 1000, cache_read_tokens: 0 });
  t.model(600, { input_tokens: 1000, cache_read_tokens: 900 });
  t.model(1200, { model: 'other', input_tokens: 2000, cache_read_tokens: 1000 });
  const s = cacheStats(t.run());
  assert.equal(s.rate, 0.475);
  assert.equal(s.byModel.get('other').read, 1000);
});

test('low cache rate becomes a medium finding once there are enough calls', () => {
  const t = trace();
  for (let i = 0; i < 6; i++) t.model(i * 1000, { cache_read_tokens: 0 });
  const f = diagnose(t.run()).findings.find((x) => x.kind === 'cache');
  assert.equal(f.severity, 'medium');
});

test('a trace with no cache fields at all gets an info note, not a low-cache warning', () => {
  const t = trace();
  for (let i = 0; i < 6; i++) t.model(i * 1000);
  const d = diagnose(t.run());
  const f = d.findings.find((x) => x.kind === 'cache');
  assert.equal(f.severity, 'info');
  assert.match(f.title, /No prompt cache data/);
  assert.equal(d.metrics.cacheHitRate, null);
});

test('retry storm: two failures and a success is a normal retry, not a storm', () => {
  const t = trace();
  t.tool(0, 'fetch', {}, { error: '429' });
  t.tool(100, 'fetch', {}, { error: '429' });
  t.tool(200, 'fetch', {});
  assert.deepEqual(findRetryStorms(t.run()), []);
  t.tool(300, 'fetch', {}, { error: '429' });
  t.tool(400, 'fetch', {}, { error: '429' });
  t.tool(500, 'fetch', {}, { error: '429' });
  const [s] = findRetryStorms(t.run());
  assert.equal(s.metric.failed, 3);
});

test('loop: says "same result every time" only when the outcomes really match', () => {
  const same = trace();
  for (let i = 0; i < 3; i++) same.tool(i * 100, 'run_tests', { cmd: 'npm test' }, { error: 'exit 1: 2 failing' });
  assert.match(findLoops(same.run())[0].detail, /same result every time/);
  const changing = trace();
  for (let i = 0; i < 3; i++) changing.tool(i * 100, 'run_tests', { cmd: 'npm test' }, { error: `exit 1: ${3 - i} failing` });
  assert.doesNotMatch(findLoops(changing.run())[0].detail, /same result/);
});

test('slow tools: an unremarkable slowest call is info, an outlier is low, a dominant long one is medium', () => {
  const plain = trace();
  plain.tool(0, 'read', {}, { duration_ms: 50 });
  plain.tool(100, 'test', {}, { duration_ms: 4000 });
  assert.equal(findSlowTools(plain.run())[0].severity, 'info');
  const outlier = trace();
  for (let i = 0; i < 4; i++) outlier.tool(i * 1000, 'fetch', {}, { duration_ms: 500 });
  outlier.tool(9000, 'fetch', {}, { duration_ms: 3000 });
  assert.equal(findSlowTools(outlier.run())[0].severity, 'low');
  const dominant = trace();
  dominant.tool(0, 'read', {}, { duration_ms: 50 });
  dominant.tool(100, 'query', {}, { duration_ms: 30000 });
  assert.equal(findSlowTools(dominant.run())[0].severity, 'medium');
});

test('an error group of one says "Error", not "Every time"', () => {
  const t = trace();
  t.tool(0, 'read', {}, { error: 'not found' });
  assert.match(findErrors(t.run())[0].detail, /^Error: not found/);
});

test('clean example: no loops, storms, failures or oscillations', () => {
  const k = kinds(exampleRun('clean-fix'));
  for (const bad of ['loop', 'retry-storm', 'oscillation', 'failed-branch', 'error']) assert.ok(!k.includes(bad), bad);
});

test('retry-storm example tells its story', () => {
  const d = diagnose(exampleRun('retry-storm'));
  const by = (kind) => d.findings.filter((f) => f.kind === kind);
  assert.ok(by('retry-storm').some((f) => /web_fetch failed 5 times/.test(f.title)));
  assert.ok(by('loop').some((f) => /run_tests called 9 times/.test(f.title)));
  assert.equal(by('oscillation')[0].metric.reverts, 3);
  assert.ok(by('idle').length === 1);
  assert.ok(d.metrics.wastedTokens > 100000);
  assert.equal(d.findings[0].severity, 'high');
});

test('parallel example: the failed researcher is the top finding', () => {
  const d = diagnose(exampleRun('parallel-research'));
  const f = d.findings.find((x) => x.kind === 'failed-branch');
  assert.match(f.title, /researcher-4 failed/);
  assert.ok(d.findings.some((x) => x.kind === 'retry-storm' && /run_query/.test(x.title)));
});

test('finding ids are stable, sorted by severity, and wasted tokens are not double counted', () => {
  const run = exampleRun('retry-storm');
  const a = diagnose(run);
  const b = diagnose(run);
  assert.deepEqual(a.findings.map((f) => f.id), b.findings.map((f) => f.id));
  const rank = { high: 0, medium: 1, low: 2, info: 3 };
  for (let i = 1; i < a.findings.length; i++) assert.ok(rank[a.findings[i].severity] >= rank[a.findings[i - 1].severity]);
  const sumParts = a.findings.filter((f) => ['loop', 'retry-storm'].includes(f.kind)).reduce((s, f) => s + f.metric.wastedTokens, 0);
  assert.ok(a.metrics.wastedTokens <= sumParts);
  assert.ok(new Set(a.wastedModelCalls).size === a.wastedModelCalls.length);
});

test('every finding links only to events that exist', () => {
  for (const id of ['clean-fix', 'retry-storm', 'parallel-research', 'diff-before', 'diff-after']) {
    const run = exampleRun(id);
    for (const f of diagnose(run).findings) for (const e of f.eventIds) assert.ok(run.byId.has(e), `${id} ${f.id} ${e}`);
  }
});

test('an empty run produces no findings and no crash', () => {
  const t = trace();
  t.user(0);
  assert.deepEqual(diagnose(t.run()).findings, []);
});
