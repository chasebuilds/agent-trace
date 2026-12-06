// Shared fixtures for the test suite.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTrace, normalizeEvent } from '../docs/js/schema.js';
import { loadTrace } from '../docs/js/adapters.js';
import { buildRun } from '../docs/js/model.js';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const example = (name) => readFileSync(join(ROOT, 'docs', 'examples', name), 'utf8');

/** Build a run from a bundled example file. */
export function exampleRun(id) {
  const { events, errors } = loadTrace(example(`${id}.jsonl`));
  if (errors.length) throw new Error(`${id}: ${errors[0].message}`);
  return buildRun(events);
}

/**
 * A tiny trace builder for focused tests. Times are in ms from 0; each helper
 * appends a valid event and returns it.
 */
export function trace() {
  const recs = [];
  let n = 0;
  const add = (rec) => { recs.push({ id: `x${++n}`, ...rec }); return recs[recs.length - 1]; };
  return {
    recs,
    user: (ts, text = 'hi', agent) => add({ type: 'user_message', ts, text, ...(agent ? { agent } : {}) }),
    model: (ts, extra = {}) => add({ type: 'model_call', ts, model: 'atlas-large', input_tokens: 1000, output_tokens: 100, latency_ms: 500, ...extra }),
    tool: (ts, name, args = {}, extra = {}) => add({ type: 'tool_call', ts, name, args, duration_ms: 100, ...extra }),
    spawn: (ts, agent, parent = 'main', task = 'subtask') => add({ type: 'subagent_start', ts, agent, parent, task }),
    join: (ts, agent, status = 'success', parent = 'main') => add({ type: 'subagent_end', ts, agent, parent, status }),
    end: (ts, status = 'success') => add({ type: 'run_end', ts, status }),
    events() { return recs.map((r, i) => normalizeEvent(r, i + 1)); },
    run() { return buildRun(this.events()); },
    jsonl() { return recs.map((r) => JSON.stringify(r)).join('\n'); },
  };
}

export const parse = (lines) => parseTrace(lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n'));
