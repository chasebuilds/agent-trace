// Synthetic agent runs. Every bundled example is generated here from a fixed seed, so the
// files in docs/examples are reproducible (tools/make-examples.mjs) and the tests can check
// them. All names, files, URLs and numbers are invented. Pure.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const BASE = Date.UTC(2026, 2, 14, 9, 0, 0);
const SYSTEM_TOKENS = 2400;

/** Records events for one run with a clock and a context-size estimate per agent. */
export function recorder({ run, title, seed, t0 = BASE, cache = true }) {
  const rnd = mulberry32(seed);
  const events = [];
  const clock = new Map([['main', t0]]);
  const ctx = new Map([['main', SYSTEM_TOKENS]]);
  const prevInput = new Map();
  const lastModel = new Map();
  let n = 0;
  const jitter = (ms, spread = 0.25) => Math.max(1, Math.round(ms * (1 - spread + rnd() * 2 * spread)));
  const emit = (agent, ev) => {
    const e = { id: `e${++n}`, type: ev.type, ts: clock.get(agent), ...(agent === 'main' ? {} : { agent }), ...ev };
    events.push(e);
    return e;
  };
  const r = {
    rnd, jitter, events,
    now: (a = 'main') => clock.get(a),
    wait(a, ms) { clock.set(a, clock.get(a) + ms); },
    start(meta = {}) { emit('main', { type: 'run_start', run, title, meta }); r.wait('main', 5); },
    user(a, text) {
      emit(a, { type: 'user_message', text });
      ctx.set(a, ctx.get(a) + Math.ceil(text.length / 4) + 8);
      r.wait(a, jitter(40));
    },
    model(a, { model = 'atlas-large', out, text, stop = 'tool_use', latency, error = null, useCache = cache }) {
      const input = ctx.get(a);
      const prev = prevInput.get(a) ?? 0;
      const read = useCache ? Math.min(prev, input) : 0;
      const write = useCache ? input - read : 0;
      const ev = {
        type: 'model_call', model, input_tokens: input, output_tokens: out,
        latency_ms: latency ?? jitter(450 + out * 16 + input * 0.006),
        // an explicit 0 says "no cache hits", an absent field would mean "not recorded"
        ...(read || !useCache ? { cache_read_tokens: read } : {}), ...(write ? { cache_write_tokens: write } : {}),
        stop_reason: error ? 'error' : stop, ...(text ? { text } : {}), ...(error ? { error } : {}),
      };
      const e = emit(a, ev);
      r.wait(a, ev.latency_ms);
      ctx.set(a, input + out);
      prevInput.set(a, input);
      lastModel.set(a, e.id);
      return e;
    },
    tool(a, name, args, { dur, size = 200, error = null, result }) {
      const ev = {
        type: 'tool_call', name, args, duration_ms: jitter(dur, 0.15), result_size: size,
        error, ...(result ? { result } : {}), ...(lastModel.has(a) ? { parent_id: lastModel.get(a) } : {}),
      };
      const e = emit(a, ev);
      r.wait(a, ev.duration_ms);
      ctx.set(a, ctx.get(a) + Math.ceil(size / 4));
      return e;
    },
    spawn(parent, child, task) {
      clock.set(child, clock.get(parent));
      ctx.set(child, SYSTEM_TOKENS + Math.ceil(task.length / 4));
      emit(child, { type: 'subagent_start', agent: child, parent, task });
      r.wait(parent, jitter(30));
    },
    join(parent, child, status, summary, tokens = 400) {
      emit(child, { type: 'subagent_end', agent: child, parent, status, summary });
      clock.set(parent, Math.max(clock.get(parent), clock.get(child)));
      ctx.set(parent, ctx.get(parent) + tokens);
    },
    compact(a, keep) { ctx.set(a, keep); prevInput.set(a, 0); },
    end(status, summary) {
      const t = Math.max(...clock.values());
      events.push({ id: `e${++n}`, type: 'run_end', ts: t + 5, status, summary });
      return r.finish();
    },
    finish() {
      // events are recorded agent by agent; a real log is ordered by time
      return events.map((e, i) => [e, i]).sort((x, y) => x[0].ts - y[0].ts || x[1] - y[1]).map((x) => x[0]);
    },
  };
  return r;
}

// 1. A clean, efficient run: read, find the bug, fix it, tests pass.
export function cleanRun() {
  const r = recorder({ run: 'clean-fix', title: 'Fix the empty last page in paginate()', seed: 11 });
  r.start({ prompt: 'v2', example: true });
  r.user('main', 'The last page of search results is always empty. Find the bug in the pagination helper and fix it. Tests must pass.');
  r.model('main', { out: 140, text: 'I will start with the pagination helper.' });
  r.tool('main', 'read_file', { path: 'src/paginate.js' }, { dur: 40, size: 2100, result: 'export function pageCount(total, size) {\n  return Math.ceil((total + 1) / size);\n}\n...' });
  r.model('main', { out: 120, text: 'pageCount adds 1 before dividing. Checking who relies on it.' });
  r.tool('main', 'grep', { pattern: 'pageCount(', path: 'src' }, { dur: 180, size: 640, result: 'src/search/results.js:41\nsrc/admin/table.js:88' });
  r.model('main', { out: 90, text: 'Two callers, both expect the plain page count. Reading the tests.' });
  r.tool('main', 'read_file', { path: 'test/paginate.test.js' }, { dur: 35, size: 1800 });
  r.model('main', { out: 380, text: 'When total is a multiple of size, (total + 1) / size rounds up to one extra, empty page. Removing the +1.' });
  r.tool('main', 'edit_file', { path: 'src/paginate.js', old: 'Math.ceil((total + 1) / size)', new: 'Math.ceil(total / size)' }, { dur: 60, size: 90, result: '1 replacement' });
  r.model('main', { out: 60, text: 'Running the pagination tests.' });
  r.tool('main', 'run_tests', { cmd: 'npm test -- paginate' }, { dur: 4200, size: 900, result: '14 passing (1.2s)' });
  r.model('main', { out: 240, stop: 'end_turn', text: 'Fixed. pageCount no longer adds one before dividing, so a result set that fills its pages exactly no longer gets an empty trailing page. All 14 pagination tests pass, and I added a case for total = 20, size = 10.' });
  return r.end('success', 'Bug fixed, 14 tests passing');
}

// 2. A retry storm and an edit loop that burn tokens and still fail.
export function retryStormRun() {
  const r = recorder({ run: 'retry-storm', title: 'Upgrade the date library and fix the build', seed: 23 });
  r.start({ prompt: 'v1', example: true });
  r.user('main', 'Bump chrono-lite to v3 and get the build green again.');
  r.model('main', { out: 110, text: 'Looking at the current dependency.' });
  r.tool('main', 'read_file', { path: 'package.json' }, { dur: 30, size: 1400 });
  r.model('main', { out: 150, text: 'Updating the version range.' });
  r.tool('main', 'edit_file', { path: 'package.json', old: '"chrono-lite": "^2.4.0"', new: '"chrono-lite": "^3.0.0"' }, { dur: 50, size: 80 });
  r.model('main', { out: 50, text: 'Running the full test suite.' });
  r.tool('main', 'run_tests', { cmd: 'npm test' }, { dur: 6100, size: 14000, error: 'exit 1: 3 failing (formatDate, parseRange, weekStart)' });
  r.model('main', { out: 160, text: 'Three failures after the major bump. Reading the v3 migration guide.' });
  const url = 'https://docs.example.test/chrono-lite/v3/migration';
  const backoff = [800, 1600, 3200, 21000, 9000];
  for (let i = 0; i < 6; i++) {
    const ok = i === 5;
    r.tool('main', 'web_fetch', { url }, ok ? { dur: 900, size: 22000, result: 'Migrating to v3: format tokens are now Unicode patterns (yyyy, dd)...' } : { dur: 280, size: 120, error: '429 Too Many Requests (retry-after: 1)' });
    if (!ok) {
      r.model('main', { out: 45, text: 'Rate limited. Retrying the same page.' });
      r.wait('main', backoff[i]);
    }
  }
  const A = { path: 'src/dates.js', old: "format(d, 'YYYY-MM-DD')", new: "format(d, 'yyyy-MM-dd')" };
  const B = { path: 'src/dates.js', old: "format(d, 'yyyy-MM-dd')", new: "format(d, 'YYYY-MM-DD')" };
  const C = { path: 'src/dates.js', old: 'startOfWeek(d)', new: 'startOfWeek(d, { weekStartsOn: 1 })' };
  const plan = [
    [A, 'Format tokens changed case in v3. Updating formatDate.', 'exit 1: 2 failing (parseRange, weekStart)'],
    [C, 'Week start defaults changed. Passing weekStartsOn.', 'exit 1: 2 failing (formatDate, parseRange)'],
    [B, 'formatDate fails again. Maybe the old tokens were right after all.', 'exit 1: 2 failing (parseRange, weekStart)'],
    [A, 'Switching back to the Unicode tokens from the guide.', 'exit 1: 2 failing (parseRange, weekStart)'],
    [B, 'Still failing. Trying the other token style again.', 'exit 1: 2 failing (parseRange, weekStart)'],
    [A, 'Back to yyyy-MM-dd; the guide is clear about this.', 'exit 1: 1 failing (parseRange)'],
    [null, 'Running the tests again to be sure.', 'exit 1: 1 failing (parseRange)'],
    [null, 'One more run in case parseRange was flaky.', 'exit 1: 1 failing (parseRange)'],
  ];
  for (const [edit, why, fail] of plan) {
    r.model('main', { out: 220 + Math.round(r.rnd() * 200), text: why });
    if (edit) {
      r.tool('main', 'edit_file', edit, { dur: 55, size: 90 });
      r.model('main', { out: 40, text: 'Re-running the suite.' });
    }
    r.tool('main', 'run_tests', { cmd: 'npm test' }, { dur: 6300, size: 14000, error: fail });
  }
  r.model('main', { out: 320, stop: 'end_turn', text: 'I could not get parseRange passing. The v3 range parser seems to treat the end date as exclusive, and I ran out of ideas within my budget. formatDate and weekStart are fixed.' });
  return r.end('failure', 'Gave up after 9 test runs; parseRange still failing');
}

// 3. Parallel subagents, one of which fails after spending real tokens.
export function parallelRun() {
  const r = recorder({ run: 'parallel-research', title: 'Compare caching strategies for the catalog service', seed: 37 });
  r.start({ prompt: 'v2', example: true });
  r.user('main', 'Our product catalog API is slow under load. Compare write-through, write-behind and cache-aside for it and recommend one, with tradeoffs.');
  r.model('main', { out: 520, text: 'Splitting this into four research tasks and running them in parallel.' });
  const jobs = [
    ['researcher-1', 'Write-through: consistency guarantees and write latency cost', 'write-through cache consistency latency', 1, 0],
    ['researcher-2', 'Write-behind: durability risk and flush strategies', 'write-behind cache durability flush', 2, 0],
    ['researcher-3', 'Cache-aside: stampedes, TTLs and invalidation', 'cache-aside stampede invalidation ttl', 2, 14000],
    ['researcher-4', 'Measure the read/write mix of the catalog service', null, 0, 0],
  ];
  for (const [id, task] of jobs) r.spawn('main', id, task);
  for (const [id, , query, pages, slow] of jobs) {
    if (!query) {
      r.model(id, { model: 'atlas-mini', out: 160, text: 'Querying the request metrics table for reads versus writes.' });
      for (let k = 0; k < 3; k++) {
        r.tool(id, 'run_query', { sql: 'select op, count(*) from orders_archive.requests group by op' }, { dur: 420, size: 140, error: 'permission denied for table orders_archive.requests' });
        r.model(id, { model: 'atlas-mini', out: 120 + k * 40, text: k < 2 ? 'Permission error. Retrying, it may be transient.' : 'Still denied. Trying the replica.' });
      }
      r.tool(id, 'run_query', { sql: 'select op, count(*) from replica.requests group by op', db: 'replica' }, { dur: 30000, size: 120, error: 'timeout after 30s' });
      r.model(id, { model: 'atlas-mini', out: 380, stop: 'end_turn', text: 'I cannot read the metrics database from this sandbox. No numbers to report.' });
      r.join('main', id, 'failure', 'No access to the metrics database', 60);
      continue;
    }
    r.model(id, { model: 'atlas-mini', out: 140, text: `Searching for ${query}.` });
    r.tool(id, 'search', { query }, { dur: 1200, size: 3800 });
    for (let p = 0; p < pages; p++) {
      r.model(id, { model: 'atlas-mini', out: 90, text: 'Reading the most relevant result.' });
      r.tool(id, 'fetch_page', { url: `https://notes.example.test/${id}/source-${p + 1}` }, { dur: p === 1 && slow ? slow : 1800, size: 26000 });
    }
    r.model(id, { model: 'atlas-mini', out: 650, stop: 'end_turn', text: 'Summary written: key tradeoffs, failure modes and when to choose it.' });
    r.join('main', id, 'success', `Findings for ${query.split(' ')[0]}`, 900);
  }
  r.model('main', { out: 1400, text: 'Three of four reports are in. Writing the recommendation without the traffic numbers and flagging that gap.' });
  r.tool('main', 'write_file', { path: 'docs/caching-recommendation.md' }, { dur: 70, size: 160, result: 'wrote 6.2 KB' });
  r.model('main', { out: 300, stop: 'end_turn', text: 'Recommendation: cache-aside with request coalescing and short TTLs, written to docs/caching-recommendation.md. The read/write mix could not be measured (no database access), so the TTL numbers are a starting point to tune.' });
  return r.end('success', 'Recommendation written; traffic numbers missing');
}

// 4. The same task before and after a prompt change, for the diff view.
const RATE_TASK = 'Add rate limiting to the upload endpoint: at most 10 uploads per minute per user.';

export function beforeRun() {
  const r = recorder({ run: 'diff-before', title: 'Rate-limit uploads (prompt v1)', seed: 51, cache: false });
  r.start({ prompt: 'v1', example: true });
  r.user('main', RATE_TASK);
  r.model('main', { out: 120, text: 'Let me get an overview of the project.' });
  r.tool('main', 'list_dir', { path: 'src' }, { dur: 25, size: 600 });
  for (const f of ['src/server.js', 'src/routes/index.js', 'src/routes/upload.js', 'src/middleware/auth.js', 'src/config.js']) {
    r.model('main', { out: 70 + Math.round(r.rnd() * 60), text: `Reading ${f}.` });
    r.tool('main', 'read_file', { path: f }, { dur: 35, size: 2600 + Math.round(r.rnd() * 2400) });
  }
  r.model('main', { out: 520, text: 'Adding an in-memory counter to the upload route.' });
  r.tool('main', 'edit_file', { path: 'src/routes/upload.js', old: 'router.post(\'/upload\', auth,', new: 'router.post(\'/upload\', auth, countUploads,' }, { dur: 60, size: 90 });
  r.model('main', { out: 40, text: 'Running the tests.' });
  r.tool('main', 'run_tests', { cmd: 'npm test' }, { dur: 5200, size: 5200, error: 'exit 1: 1 failing (limits uploads per user, not per IP)' });
  r.model('main', { out: 480, text: 'The counter is keyed by IP. Keying by user id instead.' });
  r.tool('main', 'edit_file', { path: 'src/routes/upload.js', old: 'key: req.ip', new: 'key: req.user.id' }, { dur: 55, size: 90 });
  r.model('main', { out: 40, text: 'Running the tests again.' });
  r.tool('main', 'run_tests', { cmd: 'npm test' }, { dur: 5300, size: 1100, result: '62 passing' });
  r.model('main', { out: 60, text: 'Checking lint.' });
  r.tool('main', 'run_lint', { cmd: 'npm run lint' }, { dur: 2100, size: 700, error: 'exit 1: max-len in src/routes/upload.js:14' });
  r.model('main', { out: 140, text: 'Wrapping the long line.' });
  r.tool('main', 'edit_file', { path: 'src/routes/upload.js', old: 'const limiter = createCounter', new: 'const limiter =\n  createCounter' }, { dur: 50, size: 90 });
  r.tool('main', 'run_lint', { cmd: 'npm run lint' }, { dur: 2000, size: 600, error: 'exit 1: no-unused-vars in src/routes/upload.js:3' });
  r.model('main', { out: 110, text: 'Removing an unused import.' });
  r.tool('main', 'edit_file', { path: 'src/routes/upload.js', old: "import { config } from '../config.js';\n", new: '' }, { dur: 45, size: 90 });
  r.tool('main', 'run_lint', { cmd: 'npm run lint' }, { dur: 2050, size: 120, result: 'no problems' });
  r.model('main', { out: 260, stop: 'end_turn', text: 'Uploads are limited to 10 per minute per user with an in-memory counter. Tests and lint pass.' });
  return r.end('success', 'Rate limit added (custom counter)');
}

export function afterRun() {
  const r = recorder({ run: 'diff-after', title: 'Rate-limit uploads (prompt v2)', seed: 52 });
  r.start({ prompt: 'v2', example: true });
  r.user('main', RATE_TASK);
  r.model('main', { out: 120, text: 'Let me get an overview of the project.' });
  r.tool('main', 'list_dir', { path: 'src' }, { dur: 25, size: 600 });
  r.model('main', { out: 90, text: 'Searching for existing rate limiting before reading files.' });
  r.tool('main', 'grep', { pattern: 'rateLimit', path: 'src' }, { dur: 160, size: 420, result: 'src/middleware/rate-limit.js:1\nsrc/routes/login.js:9' });
  r.model('main', { out: 80, text: 'There is already a middleware. Reading it and the upload route.' });
  r.tool('main', 'read_file', { path: 'src/middleware/rate-limit.js' }, { dur: 30, size: 1500 });
  r.tool('main', 'read_file', { path: 'src/routes/upload.js' }, { dur: 30, size: 2900 });
  r.model('main', { out: 360, text: 'Reusing rateLimit({ per: "user", max: 10, window: 60_000 }) the way the login route does.' });
  r.tool('main', 'edit_file', { path: 'src/routes/upload.js', old: 'router.post(\'/upload\', auth,', new: 'router.post(\'/upload\', auth, rateLimit({ per: \'user\', max: 10, window: 60_000 }),' }, { dur: 60, size: 90 });
  r.model('main', { out: 40, text: 'Running tests and lint.' });
  r.tool('main', 'run_tests', { cmd: 'npm test' }, { dur: 5200, size: 1100, result: '63 passing' });
  r.tool('main', 'run_lint', { cmd: 'npm run lint' }, { dur: 2000, size: 120, result: 'no problems' });
  r.model('main', { out: 220, stop: 'end_turn', text: 'Uploads now use the existing rateLimit middleware (10 per minute per user), matching the login route. I added a test for the 11th upload. Tests and lint pass.' });
  return r.end('success', 'Rate limit added (existing middleware)');
}

/**
 * A large synthetic run for performance checks: n events across a main agent and
 * waves of subagents, with occasional failures and repeats so every detector has work.
 */
export function stressRun(n = 50000, seed = 7) {
  const r = recorder({ run: `stress-${n}`, title: `Stress test: ${n.toLocaleString('en-US')} events`, seed });
  r.start({ example: true, synthetic: true });
  r.user('main', 'Generated workload for performance testing.');
  const tools = ['read_file', 'grep', 'edit_file', 'run_tests', 'search', 'fetch_page', 'list_dir', 'run_query'];
  const files = Array.from({ length: 60 }, (_, i) => `src/module-${i}.js`);
  let agentNo = 0;
  let active = ['main'];
  while (r.events.length < n - 2) {
    if (r.rnd() < 0.004 || (active.length === 1 && r.rnd() < 0.02)) {
      // a wave of 2 to 4 parallel subagents
      const parent = 'main';
      const wave = 2 + Math.floor(r.rnd() * 3);
      for (let w = 0; w < wave; w++) {
        const id = `worker-${++agentNo}`;
        r.spawn(parent, id, `Generated subtask ${agentNo}`);
        active.push(id);
      }
    }
    const a = active[Math.floor(r.rnd() * active.length)];
    r.model(a, { model: a === 'main' ? 'atlas-large' : 'atlas-mini', out: 40 + Math.floor(r.rnd() * 400), text: 'Generated step.' });
    const name = tools[Math.floor(r.rnd() * tools.length)];
    const fail = r.rnd() < 0.03;
    const repeat = r.rnd() < 0.05;
    r.tool(a, name, { path: files[repeat ? 0 : Math.floor(r.rnd() * files.length)] }, { dur: 20 + r.rnd() * (name === 'run_tests' ? 6000 : 900), size: 100 + Math.floor(r.rnd() * 4000), error: fail ? 'generated failure' : null });
    if (r.rnd() < 0.02) r.compact(a, 3000);
    if (a !== 'main' && r.rnd() < 0.01) {
      r.join('main', a, r.rnd() < 0.15 ? 'failure' : 'success', 'Generated result', 200);
      active = active.filter((x) => x !== a);
    }
  }
  for (const a of active) if (a !== 'main') r.join('main', a, 'success', 'Generated result', 50);
  return r.end('success', 'Generated');
}

/** The bundled examples, in the order the app lists them. */
export const EXAMPLES = [
  { id: 'parallel-research', make: parallelRun, label: 'Parallel subagents', blurb: 'Four researchers in parallel; one fails after a retry storm.' },
  { id: 'retry-storm', make: retryStormRun, label: 'Retry storm and edit loop', blurb: 'Rate limits, flip-flopping edits and nine test runs, then failure.' },
  { id: 'clean-fix', make: cleanRun, label: 'Clean, efficient run', blurb: 'Read, fix, test, done: twelve steps with a warm cache.' },
  { id: 'diff-before', make: beforeRun, label: 'Diff pair: before (prompt v1)', blurb: 'Reads every file, writes a custom counter, fights lint.' },
  { id: 'diff-after', make: afterRun, label: 'Diff pair: after (prompt v2)', blurb: 'Searches first and reuses existing middleware.' },
];
