// The agent-trace event schema (version 1) and a JSONL parser that validates it.
// Pure: no DOM, runs in Node and the browser.

export const SCHEMA_VERSION = 1;
export const STATUSES = ['success', 'failure', 'cancelled'];

// Field specs. A trailing ? marks an optional field.
//   str: string   int: integer >= 0   num: finite number >= 0   obj: plain object
//   status: one of STATUSES   errmsg: string or null
const COMMON = { id: 'str', type: 'str', ts: 'ts', agent: 'str?' };
export const SPEC = {
  run_start: { run: 'str?', title: 'str?', meta: 'obj?' },
  run_end: { status: 'status', summary: 'str?' },
  user_message: { text: 'str' },
  model_call: {
    model: 'str', input_tokens: 'int', output_tokens: 'int', latency_ms: 'num',
    cache_read_tokens: 'int?', cache_write_tokens: 'int?', stop_reason: 'str?', text: 'str?', error: 'errmsg?', parent_id: 'str?',
  },
  tool_call: {
    name: 'str', args: 'obj?', duration_ms: 'num', result_size: 'int?', error: 'errmsg?', result: 'str?', parent_id: 'str?',
  },
  subagent_start: { agent: 'str', parent: 'str', task: 'str?' },
  subagent_end: { agent: 'str', parent: 'str', status: 'status', summary: 'str?' },
};
export const EVENT_TYPES = Object.keys(SPEC);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const show = (v) => {
  const s = typeof v === 'string' ? JSON.stringify(v) : Array.isArray(v) ? 'an array' : v === null ? 'null' : String(v);
  return s.length > 40 ? `${s.slice(0, 37)}...` : s;
};

/** Parse a timestamp: epoch milliseconds or an ISO 8601 string. Returns NaN when invalid. */
export function parseTs(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) return Date.parse(v);
  return NaN;
}

function checkField(kind, v) {
  switch (kind) {
    case 'str': return typeof v === 'string' && v.length > 0 ? null : 'must be a non-empty string';
    case 'int': return Number.isInteger(v) && v >= 0 ? null : 'must be a non-negative integer';
    case 'num': return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? null : 'must be a non-negative number';
    case 'obj': return isObj(v) ? null : 'must be an object';
    case 'status': return STATUSES.includes(v) ? null : `must be one of ${STATUSES.join(', ')}`;
    case 'errmsg': return v === null || typeof v === 'string' ? null : 'must be a string or null';
    case 'ts': return Number.isFinite(parseTs(v)) ? null : 'must be epoch milliseconds or an ISO 8601 string';
    default: return null;
  }
}

/**
 * Validate one decoded record. Returns a list of problems, empty when valid.
 * Unknown event types are reported separately (see parseTrace) so newer traces still load.
 */
export function validateEvent(rec) {
  if (!isObj(rec)) return [`expected a JSON object, got ${show(rec)}`];
  if (typeof rec.type !== 'string') return ['missing "type"'];
  const spec = SPEC[rec.type];
  if (!spec) return [`unknown type ${show(rec.type)}`];
  const errs = [];
  for (const [field, raw] of Object.entries({ ...COMMON, ...spec })) {
    const optional = raw.endsWith('?');
    const kind = optional ? raw.slice(0, -1) : raw;
    const v = rec[field];
    if (v === undefined) {
      if (!optional) errs.push(`${rec.type}.${field} is required`);
      continue;
    }
    const why = checkField(kind, v);
    if (why) errs.push(`${rec.type}.${field} ${why}, got ${show(v)}`);
  }
  if (rec.type === 'model_call' && !errs.length && Number.isInteger(rec.input_tokens)) {
    const cached = (rec.cache_read_tokens ?? 0) + (rec.cache_write_tokens ?? 0);
    if (cached > rec.input_tokens) errs.push(`model_call cache_read_tokens + cache_write_tokens (${cached}) exceed input_tokens (${rec.input_tokens})`);
  }
  return errs;
}

/** Normalize a valid record: default agent, numeric time `t`, source line. */
export function normalizeEvent(rec, line) {
  return { ...rec, agent: rec.agent ?? 'main', t: parseTs(rec.ts), line };
}

/**
 * Parse JSONL text into validated events.
 * Bad lines are skipped and reported with their line number; parsing never throws.
 * @returns {{ events: object[], errors: {line:number,message:string}[], warnings: {line:number,message:string}[] }}
 */
export function parseTrace(text) {
  const records = [];
  const errors = [];
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const src = lines[i].trim();
    if (!src) continue;
    try {
      records.push({ line: i + 1, rec: JSON.parse(src) });
    } catch (e) {
      errors.push({ line: i + 1, message: `invalid JSON (${e.message.replace(/^JSON\.parse: /, '')})` });
    }
  }
  const out = ingestRecords(records);
  out.errors = [...errors, ...out.errors].sort((a, b) => a.line - b.line);
  return out;
}

/**
 * Validate decoded records ({line, rec}) into events. Shared by the JSONL parser and the adapters.
 */
export function ingestRecords(records) {
  const events = [];
  const errors = [];
  const warnings = [];
  const ids = new Map();
  for (const { line, rec } of records) {
    if (isObj(rec) && typeof rec.type === 'string' && !SPEC[rec.type]) {
      warnings.push({ line, message: `unknown event type ${show(rec.type)}, skipped` });
      continue;
    }
    const problems = validateEvent(rec);
    if (problems.length) {
      errors.push({ line, message: problems.join('; ') });
      continue;
    }
    if (ids.has(rec.id)) {
      errors.push({ line, message: `duplicate id ${show(rec.id)} (first used on line ${ids.get(rec.id)})` });
      continue;
    }
    ids.set(rec.id, line);
    events.push(normalizeEvent(rec, line));
  }
  checkReferences(events, warnings);
  return { events, errors, warnings };
}

// Cross-event checks that do not invalidate a line but are worth surfacing.
function checkReferences(events, warnings) {
  const byId = new Set(events.map((e) => e.id));
  const started = new Set(['main']);
  for (const e of events) if (e.type === 'subagent_start') started.add(e.agent);
  for (const e of events) {
    if (e.parent_id && !byId.has(e.parent_id)) warnings.push({ line: e.line, message: `parent_id ${show(e.parent_id)} does not match any event` });
    if (e.type === 'subagent_start' && e.parent === e.agent) warnings.push({ line: e.line, message: `subagent ${show(e.agent)} names itself as parent` });
  }
  const unknown = new Set();
  for (const e of events) if (!started.has(e.agent) && !unknown.has(e.agent)) {
    unknown.add(e.agent);
    warnings.push({ line: e.line, message: `agent ${show(e.agent)} has no subagent_start; shown as a top-level lane` });
  }
}

/** Serialize events back to JSONL, dropping the fields added by normalizeEvent. */
export function toJSONL(events) {
  return events.map(({ t, line, ...rest }) => JSON.stringify(rest)).join('\n') + '\n';
}
