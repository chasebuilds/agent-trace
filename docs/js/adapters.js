// Load a trace in any supported format. Native agent-trace JSONL is validated as is;
// generic chat logs are converted on a best-effort basis:
//   openai:    OpenAI-style chat messages (role, content, tool_calls, tool_call_id, usage)
//   anthropic: Anthropic-style messages (content blocks with tool_use and tool_result, usage)
// The adapters only rely on the general shape of those formats. When a log has no timing
// or token counts, they are estimated and the run is flagged so the UI can say so.
import { SPEC, parseTrace, ingestRecords } from './schema.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Decode text into a list of records: a JSON array, a {messages: [...]} object, or JSONL. */
export function decodeRecords(text) {
  const src = String(text).trim();
  if (src.startsWith('[') || src.startsWith('{')) {
    try {
      const whole = JSON.parse(src);
      if (Array.isArray(whole)) return { records: whole, wrapper: null };
      if (isObj(whole) && Array.isArray(whole.messages)) return { records: whole.messages, wrapper: whole };
      return { records: [whole], wrapper: null };
    } catch { /* not a single JSON value: try JSONL */ }
  }
  const records = [];
  for (const line of src.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { records.push(JSON.parse(s)); } catch { records.push(undefined); }
  }
  return { records, wrapper: null };
}

const hasBlocks = (m, ...types) => Array.isArray(m?.content) && m.content.some((b) => types.includes(b?.type));

/** Guess the format of a trace file: 'native', 'anthropic', 'openai' or 'unknown'. */
export function detectFormat(text) {
  const { records } = decodeRecords(text);
  const sample = records.filter(isObj).slice(0, 50);
  if (sample.some((r) => typeof r.type === 'string' && SPEC[r.type] && 'id' in r)) return 'native';
  // OpenAI Responses-style items; checked before Anthropic because their usage also says input_tokens
  if (sample.some((r) => r.type === 'function_call' || r.type === 'function_call_output')) return 'openai';
  if (sample.some((r) => hasBlocks(r, 'tool_use', 'tool_result') || (isObj(r.usage) && 'input_tokens' in r.usage) || (r.role && r.stop_reason))) return 'anthropic';
  if (sample.some((r) => typeof r.role === 'string')) return 'openai';
  return 'unknown';
}

// Rough token estimate for logs without usage: about 4 characters per token.
const estTokens = (s) => Math.max(1, Math.round(String(s ?? '').length / 4));
const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((b) => (typeof b === 'string' ? b : b?.text ?? (b?.type === 'tool_result' ? textOf(b.content) : ''))).filter(Boolean).join('\n');
  return content == null ? '' : JSON.stringify(content);
};
// Message timestamps: ISO strings, epoch seconds or epoch milliseconds.
function msgTime(m) {
  const v = m.timestamp ?? m.created_at ?? m.created ?? m.ts;
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string') { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  return null;
}
const parseArgs = (raw) => {
  if (isObj(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try { const v = JSON.parse(raw); return isObj(v) ? v : { value: v }; } catch { return { raw }; }
};
const firstLine = (s) => String(s).split('\n')[0].slice(0, 200);

// Shared conversion state: a clock (real timestamps when present, otherwise synthetic),
// a running context estimate, and tool calls waiting for their results.
function converter(source, wrapper) {
  const out = [];
  let n = 0;
  let clock = 0;
  let realTime = false;
  let estimated = false;
  let context = 0;
  const pending = new Map();
  const id = (p) => `${p}${++n}`;
  let started = false;
  return {
    out, pending, id,
    get context() { return context; },
    grow(tokens) { context += tokens; },
    /** The message's own timestamp, if it has one. */
    time(m) {
      const t = msgTime(m);
      if (t != null) realTime = true;
      return t;
    },
    /** Start of the next activity; the first one anchors the clock. */
    begin(t, lead = 0) {
      if (!started) { clock = t != null ? t - lead : 0; started = true; }
      return clock;
    },
    moveTo(t) { clock = Math.max(clock, t); },
    now: () => clock,
    estimate() { estimated = true; },
    flushPending() {
      for (const p of pending.values()) out.push({ ...p.ev, duration_ms: 0, error: 'no result found in the log' });
      pending.clear();
    },
    finish(status) {
      this.flushPending();
      const t0 = out.reduce((m, e) => Math.min(m, e.ts), out.length ? Infinity : 0);
      const end = out.reduce((m, e) => Math.max(m, e.ts + (e.latency_ms ?? e.duration_ms ?? 0)), t0);
      const meta = { source, synthetic_time: !realTime, estimated_tokens: estimated };
      const title = wrapper?.title ?? wrapper?.name ?? `${source === 'openai' ? 'OpenAI' : 'Anthropic'}-style log`;
      out.unshift({ type: 'run_start', id: 'run', ts: t0, run: String(wrapper?.id ?? 'imported'), title: String(title), meta });
      out.push({ type: 'run_end', id: 'end', ts: end, status, summary: `converted from an ${source}-style log` });
      return out.sort((a, b) => a.ts - b.ts);
    },
  };
}

function modelEvent(c, m, wrapperModel, usage) {
  const text = textOf(m.content);
  const t = c.time(m);
  const ev = {
    type: 'model_call', id: c.id('m'), ts: 0, model: String(m.model ?? wrapperModel ?? 'unknown-model'),
    input_tokens: usage.input ?? (c.estimate(), Math.max(c.context, 1)),
    output_tokens: usage.output ?? (c.estimate(), estTokens(text) + 20),
    latency_ms: Number.isFinite(m.latency_ms) && m.latency_ms >= 0 ? m.latency_ms : null,
  };
  const estimate = 300 + ev.output_tokens * 12;
  ev.ts = c.begin(t, estimate);
  // a message timestamp marks when the reply arrived, so the call ran from the cursor up to it
  if (ev.latency_ms == null) ev.latency_ms = t != null && t > ev.ts ? t - ev.ts : estimate;
  // keep an explicit 0: "no cache hits" is different from "the log does not say"
  if (Number.isInteger(usage.cacheRead)) ev.cache_read_tokens = Math.min(usage.cacheRead, ev.input_tokens);
  if (Number.isInteger(usage.cacheWrite)) ev.cache_write_tokens = Math.min(usage.cacheWrite, ev.input_tokens - (ev.cache_read_tokens ?? 0));
  if (usage.stop) ev.stop_reason = String(usage.stop);
  if (text) ev.text = text.slice(0, 4000);
  c.out.push(ev);
  c.moveTo(ev.ts + ev.latency_ms);
  c.grow(ev.output_tokens);
  return ev;
}

function startTool(c, model, callId, name, args) {
  const ev = { type: 'tool_call', id: c.id('t'), ts: c.now(), name: String(name || 'unknown_tool'), args: parseArgs(args), duration_ms: 0, parent_id: model.id };
  c.pending.set(String(callId ?? ev.id), { ev, start: ev.ts });
}

function finishTool(c, m, callId, content, isError) {
  const p = c.pending.get(String(callId));
  const text = textOf(content);
  c.grow(estTokens(text));
  if (!p) return;
  c.pending.delete(String(callId));
  const t = c.time(m);
  const dur = Number.isFinite(m.duration_ms) && m.duration_ms >= 0 ? m.duration_ms : t != null ? Math.max(0, t - p.start) : 250;
  const errored = isError ?? /^\s*(error|exception|traceback)\b/i.test(text);
  c.out.push({ ...p.ev, duration_ms: dur, result_size: text.length, result: text.slice(0, 2000), error: errored ? firstLine(text) || 'error' : null });
  c.moveTo(p.start + dur);
}

// Chat Completions usage (prompt_tokens, completion_tokens) or Responses usage
// (input_tokens, output_tokens); in both, the prompt total already includes cached tokens.
function openaiUsage(u) {
  const int = (v) => (Number.isInteger(v) ? v : undefined);
  return {
    input: int(u.prompt_tokens) ?? int(u.input_tokens),
    output: int(u.completion_tokens) ?? int(u.output_tokens),
    cacheRead: int(u.prompt_tokens_details?.cached_tokens) ?? int(u.input_tokens_details?.cached_tokens),
  };
}

/**
 * Convert an OpenAI-style log. Reads Chat Completions messages (assistant tool_calls answered
 * by role "tool" with tool_call_id, or the older function_call answered by role "function")
 * and Responses-style items (function_call and function_call_output paired by call_id).
 */
export function fromOpenAI(records, wrapper = null) {
  const c = converter('openai', wrapper);
  let last = null;
  let turnOpen = false; // Responses items: function_calls after an assistant message belong to its turn
  for (const m of records) {
    if (!isObj(m)) continue;
    if (m.type === 'function_call') {
      if (!turnOpen) { c.flushPending(); last = modelEvent(c, { ...m, content: '' }, wrapper?.model, { stop: 'tool_calls' }); turnOpen = true; }
      startTool(c, last, m.call_id ?? m.id, m.name, m.arguments);
      continue;
    }
    if (m.type === 'function_call_output') {
      finishTool(c, m, m.call_id, m.output, undefined);
      turnOpen = false;
      continue;
    }
    if (typeof m.role !== 'string') continue;
    const text = textOf(m.content);
    if (m.role === 'system' || m.role === 'developer') { c.grow(estTokens(text)); continue; }
    if (m.role === 'user') {
      turnOpen = false;
      c.out.push({ type: 'user_message', id: c.id('u'), ts: c.begin(c.time(m)), text: text || '(empty)' });
      c.grow(estTokens(text));
      c.moveTo((c.time(m) ?? c.now()) + 1);
    } else if (m.role === 'assistant') {
      c.flushPending();
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      const legacy = isObj(m.function_call) ? m.function_call : null;
      last = modelEvent(c, m, wrapper?.model, {
        ...openaiUsage(isObj(m.usage) ? m.usage : {}),
        stop: m.finish_reason ?? (calls.length || legacy ? 'tool_calls' : 'stop'),
      });
      turnOpen = true;
      for (const tc of calls) startTool(c, last, tc?.id, tc?.function?.name ?? tc?.name, tc?.function?.arguments ?? tc?.arguments);
      if (legacy) startTool(c, last, null, legacy.name, legacy.arguments);
    } else if (m.role === 'tool' || m.role === 'function') {
      turnOpen = false;
      // role "function" (and a tool message without an id) answers the oldest open call
      finishTool(c, m, m.tool_call_id ?? [...c.pending.keys()][0], m.content, m.is_error === true ? true : undefined);
    }
  }
  return c.finish(last?.stop_reason === 'length' ? 'failure' : 'success');
}

/** Convert an Anthropic-style messages log (tool_use and tool_result content blocks). */
export function fromAnthropic(records, wrapper = null) {
  const c = converter('anthropic', wrapper);
  let last = null;
  // in this format the system prompt is a top-level field, not a message
  if (wrapper?.system != null) c.grow(estTokens(textOf(wrapper.system)));
  for (const m of records) {
    if (!isObj(m) || typeof m.role !== 'string') continue;
    const blocks = Array.isArray(m.content) ? m.content : [{ type: 'text', text: textOf(m.content) }];
    if (m.role === 'system') { c.grow(estTokens(textOf(m.content))); continue; }
    if (m.role === 'user') {
      for (const b of blocks) if (b?.type === 'tool_result') finishTool(c, m, b.tool_use_id, b.content, b.is_error === true ? true : undefined);
      const text = blocks.filter((b) => b?.type === 'text' || typeof b === 'string')
        .map((b) => (typeof b === 'string' ? b : b.text ?? '')).join('\n').trim();
      if (text) {
        c.out.push({ type: 'user_message', id: c.id('u'), ts: c.begin(c.time(m)), text });
        c.grow(estTokens(text));
        c.moveTo((c.time(m) ?? c.now()) + 1);
      }
    } else if (m.role === 'assistant') {
      c.flushPending();
      const u = isObj(m.usage) ? m.usage : {};
      const cacheRead = Number.isInteger(u.cache_read_input_tokens) ? u.cache_read_input_tokens : undefined;
      const cacheWrite = Number.isInteger(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : undefined;
      const uses = blocks.filter((b) => b?.type === 'tool_use');
      // server-side tools (web search and the like) run inside the same response:
      // the server_tool_use block and its *_tool_result block sit in one assistant message
      const serverUses = blocks.filter((b) => b?.type === 'server_tool_use');
      last = modelEvent(c, { ...m, content: blocks.filter((b) => b?.type === 'text') }, wrapper?.model, {
        // input_tokens in this format excludes cached tokens; the schema counts the whole prompt
        input: Number.isInteger(u.input_tokens) ? u.input_tokens + (cacheRead ?? 0) + (cacheWrite ?? 0) : undefined,
        output: Number.isInteger(u.output_tokens) ? u.output_tokens : undefined,
        cacheRead, cacheWrite,
        stop: m.stop_reason ?? (uses.length ? 'tool_use' : 'end_turn'),
      });
      for (const b of serverUses) startTool(c, last, b.id, b.name, b.input);
      for (const b of blocks) {
        if (typeof b?.type !== 'string' || !b.type.endsWith('_tool_result') || b.type === 'tool_result') continue;
        const failed = isObj(b.content) && typeof b.content.type === 'string' && b.content.type.endsWith('_error');
        finishTool(c, { duration_ms: 0 }, b.tool_use_id, failed ? `error: ${b.content.error_code ?? b.content.type}` : b.content, failed);
      }
      for (const b of uses) startTool(c, last, b.id, b.name, b.input);
    }
  }
  return c.finish(last?.stop_reason === 'max_tokens' ? 'failure' : 'success');
}

/**
 * Load trace text in any supported format.
 * @returns {{format:string, events:object[], errors:object[], warnings:object[]}}
 */
export function loadTrace(text) {
  const format = detectFormat(text);
  if (format === 'native') return { format, ...parseTrace(text) };
  if (format === 'unknown') {
    const parsed = parseTrace(text);
    return { format: 'native', ...parsed };
  }
  const { records, wrapper } = decodeRecords(text);
  const converted = format === 'openai' ? fromOpenAI(records, wrapper) : fromAnthropic(records, wrapper);
  const out = ingestRecords(converted.map((rec, i) => ({ line: i + 1, rec })));
  out.warnings.unshift({ line: 0, message: `converted from an ${format}-style log (best effort)` });
  return { format, ...out };
}
