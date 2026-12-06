// Token and dollar estimates. Pure.
//
// Prices are US dollars per million tokens. The table below is a PLACEHOLDER for the
// fictional model names used by the bundled examples: round, made-up numbers of a
// plausible size, deliberately not copied from any provider's price list. Edit them in
// the app (or pass your own to the CLI).
//
// Token accounting follows the trace schema: input_tokens is the whole prompt, of which
// cache_read_tokens were served from a prompt cache and cache_write_tokens were written
// to one. The rest is billed at the plain input rate.

export const PLACEHOLDER_PRICES = Object.freeze({
  'atlas-large': { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  'atlas-mini': { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 },
  'local-8b': { input: 0, output: 0, cache_read: 0, cache_write: 0 },
  '*': { input: 1, output: 4, cache_read: 0.1, cache_write: 1.25 },
});

export const PRICE_FIELDS = ['input', 'output', 'cache_read', 'cache_write'];

/** Price row for a model: exact name, then the longest matching "prefix*" key, then "*". */
export function priceFor(model, prices = PLACEHOLDER_PRICES) {
  // own keys only, so a model named "constructor" or "toString" is not priced by Object.prototype
  if (Object.hasOwn(prices, model)) return prices[model];
  let best = null;
  let bestLen = -1;
  for (const key of Object.keys(prices)) {
    if (key.endsWith('*') && model.startsWith(key.slice(0, -1)) && key.length > bestLen) {
      best = prices[key];
      bestLen = key.length;
    }
  }
  return best ?? { input: 0, output: 0, cache_read: 0, cache_write: 0 };
}

/** Dollar cost of one model_call event (0 for anything else). */
export function callCost(e, prices = PLACEHOLDER_PRICES) {
  if (e.type !== 'model_call') return 0;
  const p = priceFor(e.model, prices);
  const read = e.cache_read_tokens ?? 0;
  const write = e.cache_write_tokens ?? 0;
  const plain = Math.max(0, e.input_tokens - read - write);
  return (plain * (p.input ?? 0) + read * (p.cache_read ?? 0) + write * (p.cache_write ?? 0) + e.output_tokens * (p.output ?? 0)) / 1e6;
}

/**
 * Per-model and per-agent breakdown plus the cumulative cost curve.
 * series is [time ms, cumulative $] at the end of each model call, in time order.
 */
export function costBreakdown(run, prices = PLACEHOLDER_PRICES) {
  const byModel = new Map();
  const byAgent = new Map();
  const calls = run.events.filter((e) => e.type === 'model_call').sort((a, b) => a.end - b.end || a.idx - b.idx);
  const series = [];
  let total = 0;
  for (const e of calls) {
    const c = callCost(e, prices);
    total += c;
    series.push([e.end, total]);
    let m = byModel.get(e.model);
    if (!m) byModel.set(e.model, (m = { model: e.model, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }));
    m.calls++;
    m.input += e.input_tokens;
    m.output += e.output_tokens;
    m.cacheRead += e.cache_read_tokens ?? 0;
    m.cacheWrite += e.cache_write_tokens ?? 0;
    m.cost += c;
    byAgent.set(e.agent, (byAgent.get(e.agent) ?? 0) + c);
  }
  return { total, series, byModel: [...byModel.values()].sort((a, b) => b.cost - a.cost || b.input - a.input), byAgent };
}

/** Context size (input tokens of each model call) over time, per agent lane. */
export function contextSeries(run) {
  const out = new Map();
  for (const lane of run.lanes) {
    const pts = [];
    for (const e of lane.spans) if (e.type === 'model_call') pts.push([e.start, e.input_tokens]);
    if (pts.length) out.set(lane.id, pts);
  }
  return out;
}

/** Cost of the first k events (inclusive of index k-1), for the replay readout. */
export function prefixCosts(run, prices = PLACEHOLDER_PRICES) {
  const out = new Float64Array(run.events.length + 1);
  for (let i = 0; i < run.events.length; i++) out[i + 1] = out[i] + callCost(run.events[i], prices);
  return out;
}

/** Validate an edited price table. Returns an error string or null. */
export function checkPrices(prices) {
  if (!prices || typeof prices !== 'object') return 'price table must be an object';
  for (const [model, row] of Object.entries(prices)) {
    if (!row || typeof row !== 'object') return `${model}: row must be an object`;
    for (const f of PRICE_FIELDS) {
      const v = row[f];
      if (v !== undefined && !(typeof v === 'number' && Number.isFinite(v) && v >= 0)) return `${model}.${f} must be a non-negative number`;
    }
  }
  return null;
}
