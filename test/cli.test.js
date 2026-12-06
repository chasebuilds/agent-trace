import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { main, parseArgs } from '../cli/agent-trace.mjs';
import { ROOT } from './helpers.js';

const ex = (f) => join(ROOT, 'docs', 'examples', f);
function run(...argv) {
  const out = [];
  const err = [];
  const code = main(argv, { log: (s) => out.push(String(s)), err: (s) => err.push(String(s)) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('argument parsing', () => {
  assert.deepEqual(parseArgs(['diff', 'a', 'b', '--json', '--prices', 'p.json']), { cmd: 'diff', files: ['a', 'b'], json: true, strict: false, prices: 'p.json' });
  assert.throws(() => parseArgs(['summary', '--nope']), /unknown option/);
});

test('summary prints totals, cost and the top findings', () => {
  const r = run('summary', ex('retry-storm.jsonl'));
  assert.equal(r.code, 0);
  assert.match(r.out, /Upgrade the date library/);
  assert.match(r.out, /web_fetch failed 5 times/);
  assert.match(r.out, /placeholder/i);
});

test('summary --json is machine readable', () => {
  const r = run('summary', ex('parallel-research.jsonl'), '--json');
  const j = JSON.parse(r.out);
  assert.equal(j.status, 'success');
  assert.ok(j.cost > 0);
  assert.ok(j.findings.some((f) => f.kind === 'failed-branch'));
});

test('summary reads the chat-log adapters too', () => {
  assert.equal(run('summary', ex('openai-style.json')).code, 0);
  const j = JSON.parse(run('summary', ex('anthropic-style.jsonl'), '--json').out);
  assert.ok(j.totals.toolCalls === 4);
});

test('diff reports the divergence and verdict', () => {
  const r = run('diff', ex('diff-before.jsonl'), ex('diff-after.jsonl'));
  assert.equal(r.code, 0);
  assert.match(r.out, /diverge at step 5/);
  const j = JSON.parse(run('diff', ex('diff-before.jsonl'), ex('diff-after.jsonl'), '--json').out);
  assert.equal(j.divergeAt, 4);
  assert.ok(j.rows.length > 10);
});

test('validate: exit 0 on a clean file, 1 with line numbers on a broken one', () => {
  assert.equal(run('validate', ex('clean-fix.jsonl')).code, 0);
  const dir = mkdtempSync(join(tmpdir(), 'agent-trace-'));
  try {
    const bad = join(dir, 'bad.jsonl');
    writeFileSync(bad, '{"type":"model_call","id":"a","ts":0,"model":"m","input_tokens":-3}\nnot json\n');
    const r = run('validate', bad);
    assert.equal(r.code, 1);
    assert.match(r.out, /line 1: .*input_tokens/);
    assert.match(r.out, /line 2: /);
    const prices = join(dir, 'p.json');
    writeFileSync(prices, '{"m":{"input":-1}}');
    assert.equal(run('summary', ex('clean-fix.jsonl'), '--prices', prices).code, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('usage errors exit 2 and a missing file is named', () => {
  assert.equal(run().code, 2);
  assert.equal(run('diff', 'only-one').code, 2);
  const r = run('summary', 'no-such-file.jsonl');
  assert.equal(r.code, 2);
  assert.match(r.err, /no such file/);
});
