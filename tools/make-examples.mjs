// Regenerate the bundled example traces in docs/examples from docs/js/synth.js.
// node tools/make-examples.mjs
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXAMPLES } from '../docs/js/synth.js';
import { toJSONL } from '../docs/js/schema.js';

const OUT = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'examples');
mkdirSync(OUT, { recursive: true });

for (const ex of EXAMPLES) {
  const text = toJSONL(ex.make());
  writeFileSync(join(OUT, `${ex.id}.jsonl`), text);
  console.log(`${ex.id}.jsonl  ${text.split('\n').length - 1} events  ${(text.length / 1024).toFixed(1)} KB`);
}

// Generic chat logs for the adapters. Invented content, shaped like common chat APIs.
const T = 1773651600; // epoch seconds
const openai = {
  model: 'atlas-mini',
  title: 'Rename a config key (OpenAI-style log)',
  messages: [
    { role: 'system', content: 'You are a coding agent. Use the tools to inspect and change the repository.' },
    { role: 'user', content: 'Rename the config key "maxConn" to "maxConnections" everywhere.', created: T },
    { role: 'assistant', content: null, created: T + 2, usage: { prompt_tokens: 1820, completion_tokens: 64, prompt_tokens_details: { cached_tokens: 0 } }, finish_reason: 'tool_calls',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'grep', arguments: '{"pattern":"maxConn","path":"."}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'config/default.json:4\nsrc/db/pool.js:12\nsrc/db/pool.js:30', created: T + 3 },
    { role: 'assistant', content: 'Three hits. Editing all of them.', created: T + 5, usage: { prompt_tokens: 1990, completion_tokens: 140, prompt_tokens_details: { cached_tokens: 1792 } }, finish_reason: 'tool_calls',
      tool_calls: [
        { id: 'call_2', type: 'function', function: { name: 'edit_file', arguments: '{"path":"config/default.json","old":"maxConn","new":"maxConnections"}' } },
        { id: 'call_3', type: 'function', function: { name: 'edit_file', arguments: '{"path":"src/db/pool.js","old":"maxConn","new":"maxConnections","all":true}' } },
      ] },
    { role: 'tool', tool_call_id: 'call_2', content: '1 replacement', created: T + 6 },
    { role: 'tool', tool_call_id: 'call_3', content: '2 replacements', created: T + 6 },
    { role: 'assistant', content: null, created: T + 8, usage: { prompt_tokens: 2210, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 1920 } }, finish_reason: 'tool_calls',
      tool_calls: [{ id: 'call_4', type: 'function', function: { name: 'run_tests', arguments: '{"cmd":"npm test"}' } }] },
    { role: 'tool', tool_call_id: 'call_4', content: 'Error: 1 failing (pool reads maxConn from env)', created: T + 14 },
    { role: 'assistant', content: 'The env override still uses the old name. Updating it.', created: T + 16, usage: { prompt_tokens: 2390, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 2176 } }, finish_reason: 'tool_calls',
      tool_calls: [{ id: 'call_5', type: 'function', function: { name: 'edit_file', arguments: '{"path":"src/db/pool.js","old":"env.MAX_CONN","new":"env.MAX_CONNECTIONS"}' } }] },
    { role: 'tool', tool_call_id: 'call_5', content: '1 replacement', created: T + 17 },
    { role: 'assistant', content: null, created: T + 18, usage: { prompt_tokens: 2540, completion_tokens: 36, prompt_tokens_details: { cached_tokens: 2432 } }, finish_reason: 'tool_calls',
      tool_calls: [{ id: 'call_6', type: 'function', function: { name: 'run_tests', arguments: '{"cmd":"npm test"}' } }] },
    { role: 'tool', tool_call_id: 'call_6', content: '41 passing', created: T + 24 },
    { role: 'assistant', content: 'Renamed maxConn to maxConnections in the config, the pool and its env override. All 41 tests pass.', created: T + 26, usage: { prompt_tokens: 2610, completion_tokens: 52, prompt_tokens_details: { cached_tokens: 2560 } }, finish_reason: 'stop' },
  ],
};
writeFileSync(join(OUT, 'openai-style.json'), `${JSON.stringify(openai, null, 2)}\n`);

const iso = (s) => new Date((T + s) * 1000).toISOString();
const anthropic = [
  { role: 'user', content: 'Why does the nightly export job time out? Check the logs and the job config.', timestamp: iso(0) },
  { role: 'assistant', model: 'atlas-large', timestamp: iso(3), stop_reason: 'tool_use',
    usage: { input_tokens: 2100, output_tokens: 90, cache_read_input_tokens: 0, cache_creation_input_tokens: 2048 },
    content: [{ type: 'text', text: 'Starting with the job log.' }, { type: 'tool_use', id: 'tu_1', name: 'read_log', input: { job: 'nightly-export', lines: 200 } }] },
  { role: 'user', timestamp: iso(4), content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '02:14:07 batch 41/60 ... 02:44:07 killed: exceeded 30m limit' }] },
  { role: 'assistant', model: 'atlas-large', timestamp: iso(7), stop_reason: 'tool_use',
    usage: { input_tokens: 260, output_tokens: 120, cache_read_input_tokens: 2048, cache_creation_input_tokens: 180 },
    content: [{ type: 'text', text: 'It is killed at 30 minutes during batch 41. Reading the job config.' }, { type: 'tool_use', id: 'tu_2', name: 'read_file', input: { path: 'jobs/nightly-export.yml' } }] },
  { role: 'user', timestamp: iso(7), content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'Error: file not found: jobs/nightly-export.yml', is_error: true }] },
  { role: 'assistant', model: 'atlas-large', timestamp: iso(9), stop_reason: 'tool_use',
    usage: { input_tokens: 150, output_tokens: 70, cache_read_input_tokens: 2228, cache_creation_input_tokens: 120 },
    content: [{ type: 'tool_use', id: 'tu_3', name: 'glob', input: { pattern: 'jobs/**/nightly*' } }] },
  { role: 'user', timestamp: iso(10), content: [{ type: 'tool_result', tool_use_id: 'tu_3', content: 'jobs/export/nightly.yaml' }] },
  { role: 'assistant', model: 'atlas-large', timestamp: iso(12), stop_reason: 'tool_use',
    usage: { input_tokens: 110, output_tokens: 60, cache_read_input_tokens: 2348, cache_creation_input_tokens: 90 },
    content: [{ type: 'tool_use', id: 'tu_4', name: 'read_file', input: { path: 'jobs/export/nightly.yaml' } }] },
  { role: 'user', timestamp: iso(12), content: [{ type: 'tool_result', tool_use_id: 'tu_4', content: 'timeout: 30m\nbatch_size: 500\nparallelism: 1' }] },
  { role: 'assistant', model: 'atlas-large', timestamp: iso(18), stop_reason: 'end_turn',
    usage: { input_tokens: 140, output_tokens: 210, cache_read_input_tokens: 2438, cache_creation_input_tokens: 0 },
    content: [{ type: 'text', text: 'The job runs 60 batches one at a time and each takes about 45 seconds, so it needs about 45 minutes but has a 30 minute timeout. Raise parallelism to 2 or the timeout to 60m.' }] },
];
writeFileSync(join(OUT, 'anthropic-style.jsonl'), anthropic.map((m) => JSON.stringify(m)).join('\n') + '\n');
console.log('openai-style.json, anthropic-style.jsonl');
