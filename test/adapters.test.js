import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectFormat, decodeRecords, fromOpenAI, fromAnthropic, loadTrace } from '../docs/js/adapters.js';
import { buildRun } from '../docs/js/model.js';
import { diagnose } from '../docs/js/diagnose.js';
import { example } from './helpers.js';

test('format detection: native, openai, anthropic, unknown', () => {
  assert.equal(detectFormat(example('clean-fix.jsonl')), 'native');
  assert.equal(detectFormat(example('openai-style.json')), 'openai');
  assert.equal(detectFormat(example('anthropic-style.jsonl')), 'anthropic');
  assert.equal(detectFormat('{"hello": "world"}'), 'unknown');
  assert.equal(detectFormat(''), 'unknown');
});

test('decodeRecords accepts an array, a {messages} wrapper and JSONL', () => {
  assert.equal(decodeRecords('[{"role":"user"},{"role":"assistant"}]').records.length, 2);
  const w = decodeRecords('{"model":"m","messages":[{"role":"user"}]}');
  assert.equal(w.records.length, 1);
  assert.equal(w.wrapper.model, 'm');
  assert.equal(decodeRecords('{"role":"user"}\n{"role":"assistant"}\n').records.length, 2);
});

test('OpenAI-style log: tool calls are paired with their results by id', () => {
  const t = loadTrace(example('openai-style.json'));
  assert.equal(t.format, 'openai');
  assert.deepEqual(t.errors, []);
  const tools = t.events.filter((e) => e.type === 'tool_call');
  assert.deepEqual(tools.map((e) => e.name), ['grep', 'edit_file', 'edit_file', 'run_tests', 'edit_file', 'run_tests']);
  assert.deepEqual(tools[1].args, { path: 'config/default.json', old: 'maxConn', new: 'maxConnections' });
  const models = t.events.filter((e) => e.type === 'model_call');
  assert.ok(tools.every((x) => models.some((m) => m.id === x.parent_id)));
});

test('OpenAI-style log: usage, cached tokens and timing come from the log', () => {
  const run = buildRun(loadTrace(example('openai-style.json')).events);
  const calls = run.events.filter((e) => e.type === 'model_call');
  assert.equal(calls[1].input_tokens, 1990);
  assert.equal(calls[1].cache_read_tokens, 1792);
  assert.equal(calls[0].model, 'atlas-mini');
  // timestamps are whole seconds: the grep result arrived one second after the call started
  assert.equal(run.events.find((e) => e.name === 'grep').dur, 1000);
  assert.equal(run.meta.synthetic_time, false);
  assert.equal(run.status, 'success');
});

test('OpenAI-style log: a tool result that starts with "Error" is marked failed', () => {
  const t = loadTrace(example('openai-style.json'));
  const failed = t.events.filter((e) => e.type === 'tool_call' && e.error);
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /1 failing/);
});

test('OpenAI-style log without usage or timestamps gets estimates and is flagged', () => {
  const evs = fromOpenAI([
    { role: 'user', content: 'list files' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'ls', arguments: '{"dir":"."}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'a.txt b.txt' },
    { role: 'assistant', content: 'Two files.' },
  ]);
  const start = evs.find((e) => e.type === 'run_start');
  assert.equal(start.meta.synthetic_time, true);
  assert.equal(start.meta.estimated_tokens, true);
  const calls = evs.filter((e) => e.type === 'model_call');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((c) => Number.isInteger(c.input_tokens) && c.input_tokens > 0 && c.latency_ms > 0));
  assert.ok(calls[1].input_tokens > calls[0].input_tokens, 'context grows');
});

test('OpenAI-style: malformed tool arguments are kept as raw text', () => {
  const evs = fromOpenAI([{ role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'x', arguments: '{oops' } }] }, { role: 'tool', tool_call_id: 'c', content: 'ok' }]);
  assert.deepEqual(evs.find((e) => e.type === 'tool_call').args, { raw: '{oops' });
});

test('a tool call with no result in the log is reported, not dropped', () => {
  const evs = fromOpenAI([{ role: 'assistant', tool_calls: [{ id: 'c', function: { name: 'slow', arguments: '{}' } }] }]);
  const t = evs.find((e) => e.type === 'tool_call');
  assert.equal(t.error, 'no result found in the log');
});

test('Anthropic-style log: tool_use and tool_result blocks become tool calls', () => {
  const t = loadTrace(example('anthropic-style.jsonl'));
  assert.equal(t.format, 'anthropic');
  assert.deepEqual(t.errors, []);
  const tools = t.events.filter((e) => e.type === 'tool_call');
  assert.deepEqual(tools.map((e) => e.name), ['read_log', 'read_file', 'glob', 'read_file']);
  assert.deepEqual(tools[0].args, { job: 'nightly-export', lines: 200 });
});

test('Anthropic-style log: is_error marks the tool call failed', () => {
  const t = loadTrace(example('anthropic-style.jsonl'));
  const failed = t.events.filter((e) => e.type === 'tool_call' && e.error);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].args.path, 'jobs/nightly-export.yml');
});

test('Anthropic-style usage: cached tokens are added back into the prompt total', () => {
  const t = loadTrace(example('anthropic-style.jsonl'));
  const second = t.events.filter((e) => e.type === 'model_call')[1];
  // input 260 + cache read 2048 + cache creation 180
  assert.equal(second.input_tokens, 2488);
  assert.equal(second.cache_read_tokens, 2048);
  assert.equal(second.cache_write_tokens, 180);
});

test('Anthropic-style: user text next to tool results is kept as a user message', () => {
  const evs = fromAnthropic([
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'grep', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'match' }] }, { type: 'text', text: 'also check tests' }] },
  ]);
  assert.equal(evs.find((e) => e.type === 'user_message').text, 'also check tests');
  assert.equal(evs.find((e) => e.type === 'tool_call').result, 'match');
});

test('converted logs pass validation and analysis end to end', () => {
  for (const f of ['openai-style.json', 'anthropic-style.jsonl']) {
    const t = loadTrace(example(f));
    const run = buildRun(t.events);
    const d = diagnose(run);
    assert.ok(run.duration > 0, f);
    assert.ok(d.findings.some((x) => x.kind === 'error'), f);
    assert.match(t.warnings[0].message, /best effort/);
  }
});

test('records that are not messages are ignored by the adapters', () => {
  const evs = fromAnthropic([null, 5, { role: 'assistant', content: 'hi' }, { foo: 1 }]);
  assert.equal(evs.filter((e) => e.type === 'model_call').length, 1);
});

const tools = (evs) => evs.filter((e) => e.type === 'tool_call');
const ingestOk = (evs) => loadTrace(evs.map((e) => JSON.stringify(e)).join('\n'));

test('OpenAI-style: the older function_call is answered by a role "function" message', () => {
  const evs = fromOpenAI([
    { role: 'user', content: 'weather?' },
    { role: 'assistant', content: null, function_call: { name: 'get_weather', arguments: '{"city":"Oslo"}' } },
    { role: 'function', name: 'get_weather', content: '{"temp":3}' },
    { role: 'assistant', content: 'It is 3 degrees.' },
  ]);
  const [t] = tools(evs);
  assert.equal(t.name, 'get_weather');
  assert.deepEqual(t.args, { city: 'Oslo' });
  assert.equal(t.error, null);
  assert.equal(t.result, '{"temp":3}');
  assert.equal(evs.find((e) => e.id === t.parent_id).stop_reason, 'tool_calls');
});

test('OpenAI Responses-style items: function_call and function_call_output pair by call_id', () => {
  const text = JSON.stringify([
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'list files' }] },
    { type: 'reasoning', summary: [] },
    { type: 'function_call', call_id: 'c1', name: 'ls', arguments: '{"path":"."}' },
    { type: 'function_call', call_id: 'c2', name: 'ls', arguments: '{"path":"src"}' },
    { type: 'function_call_output', call_id: 'c2', output: 'b.js' },
    { type: 'function_call_output', call_id: 'c1', output: 'a.js' },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two files.' }], usage: { input_tokens: 900, output_tokens: 12, input_tokens_details: { cached_tokens: 512 } } },
  ]);
  assert.equal(detectFormat(text), 'openai');
  const t = loadTrace(text);
  assert.deepEqual(t.errors, []);
  const ts = tools(t.events);
  assert.deepEqual(ts.map((e) => [e.args.path, e.result]).sort(), [['.', 'a.js'], ['src', 'b.js']]);
  const models = t.events.filter((e) => e.type === 'model_call');
  assert.equal(models.length, 2, 'one turn for both parallel calls, one for the answer');
  assert.equal(ts[0].parent_id, models[0].id);
  assert.equal(ts[1].parent_id, models[0].id);
  assert.equal(models[1].input_tokens, 900);
  assert.equal(models[1].cache_read_tokens, 512);
});

test('Anthropic-style: server tool blocks pair inside one assistant message; system is a top-level field', () => {
  const wrapper = { system: 'x'.repeat(4000), messages: [] };
  const evs = fromAnthropic([
    { role: 'user', content: 'news?' },
    { role: 'assistant', content: [
      { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'news' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [{ type: 'web_search_result', title: 'A', url: 'u' }] },
      { type: 'server_tool_use', id: 'srv_2', name: 'web_search', input: { query: 'more' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_2', content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' } },
      { type: 'text', text: 'Here is the news.' },
    ] },
  ], wrapper);
  const [ok, bad] = tools(evs);
  assert.equal(ok.name, 'web_search');
  assert.equal(ok.error, null);
  assert.match(bad.error, /max_uses_exceeded/);
  assert.ok(!evs.some((e) => e.error === 'no result found in the log'));
  // the 4000-character system prompt counts toward the estimated prompt size
  assert.ok(evs.find((e) => e.type === 'model_call').input_tokens >= 1000);
});

test('adapters keep an explicit zero cache count and leave an absent one absent', () => {
  const evs = fromAnthropic([
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'b', usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 0 } },
    { role: 'user', content: 'c' },
    { role: 'assistant', content: 'd', usage: { input_tokens: 10, output_tokens: 2 } },
  ]);
  const [m1, m2] = evs.filter((e) => e.type === 'model_call');
  assert.equal(m1.cache_read_tokens, 0);
  assert.equal(m2.cache_read_tokens, undefined);
  assert.equal(ingestOk(evs).errors.length, 0);
});
