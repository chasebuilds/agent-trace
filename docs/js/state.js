// The shareable part of the UI state lives in the URL hash. Pure.
// #run=retry-storm&view=diag&ev=e42&cmp=diff-after

export const VIEWS = ['timeline', 'replay', 'cost', 'diag', 'diff'];
const ID = /^[A-Za-z0-9_.:-]{1,80}$/;

export function encodeState(s) {
  const p = new URLSearchParams();
  if (s.run && ID.test(s.run)) p.set('run', s.run);
  if (s.view && VIEWS.includes(s.view) && s.view !== 'timeline') p.set('view', s.view);
  if (s.ev && ID.test(s.ev)) p.set('ev', s.ev);
  if (s.cmp && ID.test(s.cmp)) p.set('cmp', s.cmp);
  if (s.find && /^f\d{1,5}$/.test(s.find)) p.set('find', s.find);
  const q = p.toString();
  return q ? `#${q}` : '';
}

/** Decode a hash; anything unknown or malformed is dropped, never thrown. */
export function decodeState(hash) {
  const out = { run: null, view: 'timeline', ev: null, cmp: null, find: null };
  let p;
  try { p = new URLSearchParams(String(hash ?? '').replace(/^#/, '')); } catch { return out; }
  const run = p.get('run');
  if (run && ID.test(run)) out.run = run;
  const view = p.get('view');
  if (view && VIEWS.includes(view)) out.view = view;
  const ev = p.get('ev');
  if (ev && ID.test(ev)) out.ev = ev;
  const cmp = p.get('cmp');
  if (cmp && ID.test(cmp)) out.cmp = cmp;
  const find = p.get('find');
  if (find && /^f\d{1,5}$/.test(find)) out.find = find;
  return out;
}
