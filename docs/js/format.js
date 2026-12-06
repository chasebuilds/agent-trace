// Number, time and money formatting shared by the app and the CLI. Pure.

/** 850 ms, 12.4 s, 3m 05s, 1h 02m */
export function fmtDuration(ms) {
  if (!Number.isFinite(ms)) return '-';
  const neg = ms < 0 ? '-' : '';
  ms = Math.abs(ms);
  if (ms < 1000) return `${neg}${Math.round(ms)} ms`;
  if (ms < 60000) return `${neg}${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${neg}${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${neg}${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

/** Compact clock for axes: 0:00, 1:05, 1:02:03, or 250ms below a second. */
export function fmtClock(ms, step = 1000) {
  if (step < 1000 && ms < 60000) return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(step < 100 ? 2 : 1)}s`;
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** 950, 12.3k, 1.25M */
export function fmtTokens(n) {
  if (!Number.isFinite(n)) return '-';
  const a = Math.abs(n);
  if (a < 1000) return String(Math.round(n));
  if (a < 1e6) return `${(n / 1000).toFixed(a < 1e4 ? 2 : a < 1e5 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(a < 1e7 ? 2 : 1)}M`;
}

/** $0.0042, $0.18, $12.40, $1,240 */
export function fmtMoney(x) {
  if (!Number.isFinite(x)) return '-';
  const a = Math.abs(x);
  const sign = x < 0 ? '-' : '';
  if (a === 0) return '$0.00';
  if (a < 0.01) return `${sign}$${a.toFixed(4)}`;
  if (a < 1000) return `${sign}$${a.toFixed(2)}`;
  return `${sign}$${Math.round(a).toLocaleString('en-US')}`;
}

/** 512 B, 3.4 KB, 1.2 MB */
export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '-';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export const fmtPct = (r) => (Number.isFinite(r) ? `${Math.round(r * 100)}%` : '-');

/** Signed relative change, e.g. "-41%" or "+12%". */
export function fmtDelta(from, to) {
  if (!from) return to ? 'new' : '0%';
  const p = Math.round(((to - from) / from) * 100);
  return `${p > 0 ? '+' : ''}${p}%`;
}

/** "Nice" tick step for an axis covering `span` with about `target` ticks. */
export function niceStep(span, target = 8) {
  const raw = span / Math.max(1, target);
  const units = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000, 1800000, 3600000, 7200000];
  for (const u of units) if (u >= raw) return u;
  return Math.ceil(raw / 3600000) * 3600000;
}
