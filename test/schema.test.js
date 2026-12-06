import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTrace, validateEvent, parseTs, toJSONL, EVENT_TYPES, SPEC } from '../docs/js/schema.js';
import { parse } from './helpers.js';

const model = { id: 'm1', type: 'model_call', ts: 0, model: 'atlas-large', input_tokens: 10, output_tokens: 5, latency_ms: 100 };

test('a minimal valid trace parses with no errors', () => {
  const r = parse([{ id: 'a', type: 'user_message', ts: 1, text: 'hi' }, model]);
  assert.equal(r.events.length, 2);
  assert.deepEqual(r.errors, []);
});

test('agent defaults to main and ts becomes numeric t', () => {
  const r = parse([model]);
  assert.equal(r.events[0].agent, 'main');
  assert.equal(r.events[0].t, 0);
  assert.equal(r.events[0].line, 1);
});

test('ISO 8601 timestamps are accepted', () => {
  const r = parse([{ ...model, ts: '2026-03-14T09:00:00.250Z' }]);
  assert.equal(r.events[0].t, Date.UTC(2026, 2, 14, 9, 0, 0, 250));
});

test('parseTs rejects junk', () => {
  for (const v of ['yesterday', '', null, undefined, NaN, Infinity, {}, '14/03/2026']) assert.ok(Number.isNaN(parseTs(v)), String(v));
});

test('invalid JSON is reported with its line number and skipped', () => {
  const r = parse([model, '{"id": "b", "type": ', { ...model, id: 'm2' }]);
  assert.equal(r.events.length, 2);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].line, 2);
  assert.match(r.errors[0].message, /invalid JSON/);
});

test('blank lines are ignored but still counted for line numbers', () => {
  const r = parseTrace(`\n\n${JSON.stringify({ ...model, input_tokens: -1 })}\n`);
  assert.equal(r.errors[0].line, 3);
});

test('missing required fields name the field', () => {
  const errs = validateEvent({ id: 'a', type: 'model_call', ts: 0, model: 'x', output_tokens: 1, latency_ms: 1 });
  assert.deepEqual(errs, ['model_call.input_tokens is required']);
});

test('wrong types explain what was expected and what was found', () => {
  const errs = validateEvent({ ...model, input_tokens: '12', latency_ms: -5 });
  assert.equal(errs.length, 2);
  assert.match(errs[0], /input_tokens must be a non-negative integer, got "12"/);
  assert.match(errs[1], /latency_ms must be a non-negative number, got -5/);
});

test('fractional token counts are rejected', () => {
  assert.match(validateEvent({ ...model, output_tokens: 2.5 })[0], /output_tokens must be a non-negative integer/);
});

test('cache tokens may not exceed input tokens', () => {
  const errs = validateEvent({ ...model, cache_read_tokens: 8, cache_write_tokens: 5 });
  assert.match(errs[0], /exceed input_tokens/);
});

test('status must be one of the allowed values', () => {
  const errs = validateEvent({ id: 'e', type: 'run_end', ts: 0, status: 'ok' });
  assert.match(errs[0], /run_end.status must be one of success, failure, cancelled, got "ok"/);
});

test('error may be a string or null, nothing else', () => {
  const tool = { id: 't', type: 'tool_call', ts: 0, name: 'grep', duration_ms: 1 };
  assert.deepEqual(validateEvent({ ...tool, error: null }), []);
  assert.deepEqual(validateEvent({ ...tool, error: 'boom' }), []);
  assert.match(validateEvent({ ...tool, error: true })[0], /error must be a string or null/);
});

test('args must be an object, not an array', () => {
  const errs = validateEvent({ id: 't', type: 'tool_call', ts: 0, name: 'grep', duration_ms: 1, args: ['a'] });
  assert.match(errs[0], /args must be an object, got an array/);
});

test('non-object lines are errors', () => {
  const r = parse(['[1,2]', '"text"', '42']);
  assert.equal(r.errors.length, 3);
  assert.ok(r.errors.every((e) => /expected a JSON object/.test(e.message)));
});

test('unknown event types are warnings, not errors, so newer traces still load', () => {
  const r = parse([model, { id: 'z', type: 'memory_write', ts: 1 }]);
  assert.equal(r.events.length, 1);
  assert.equal(r.errors.length, 0);
  assert.match(r.warnings[0].message, /unknown event type "memory_write"/);
});

test('duplicate ids are errors that point at the first use', () => {
  const r = parse([model, model]);
  assert.equal(r.events.length, 1);
  assert.match(r.errors[0].message, /duplicate id "m1" \(first used on line 1\)/);
});

test('dangling parent_id and unknown agents produce warnings', () => {
  const r = parse([{ ...model, parent_id: 'nope' }, { ...model, id: 'm2', agent: 'ghost' }]);
  assert.equal(r.events.length, 2);
  assert.ok(r.warnings.some((w) => /parent_id "nope"/.test(w.message)));
  assert.ok(r.warnings.some((w) => /agent "ghost" has no subagent_start/.test(w.message)));
});

test('subagent events require agent and parent', () => {
  const errs = validateEvent({ id: 's', type: 'subagent_start', ts: 0, agent: 'w1' });
  assert.deepEqual(errs, ['subagent_start.parent is required']);
});

test('unknown extra fields are allowed and preserved', () => {
  const r = parse([{ ...model, temperature: 0.2, trace_id: 'abc' }]);
  assert.equal(r.events[0].temperature, 0.2);
});

test('every event type has a spec and the list is the documented one', () => {
  assert.deepEqual(EVENT_TYPES, ['run_start', 'run_end', 'user_message', 'model_call', 'tool_call', 'subagent_start', 'subagent_end']);
  for (const t of EVENT_TYPES) assert.ok(SPEC[t]);
});

test('toJSONL round-trips through parseTrace', () => {
  const r1 = parse([model, { id: 'a', type: 'user_message', ts: 1, text: 'hi' }]);
  const r2 = parseTrace(toJSONL(r1.events));
  assert.deepEqual(r2.events, r1.events);
});

test('CRLF line endings parse the same as LF', () => {
  const text = [JSON.stringify(model), JSON.stringify({ ...model, id: 'm2' })].join('\r\n');
  const r = parseTrace(text);
  assert.equal(r.events.length, 2);
  assert.deepEqual(r.errors, []);
});
