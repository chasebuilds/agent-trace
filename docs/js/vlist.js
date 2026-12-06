// A virtual list: only the rows in view (plus a margin) exist in the DOM, so a
// 50,000-row list scrolls as smoothly as a 50-row one. Row heights come from a
// function rather than measurement, so offsets are exact and jumps are instant.

export function createVList(container, { count = 0, heightOf, render, overscan = 8 }) {
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  container.replaceChildren(spacer);
  let offsets = new Float64Array(1);
  let n = 0;
  let rows = new Map();
  let raf = 0;

  function layout(newCount = n) {
    n = newCount;
    offsets = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) offsets[i + 1] = offsets[i] + heightOf(i);
    spacer.style.height = `${offsets[n]}px`;
  }

  // first row whose bottom is below y
  function indexAt(y) {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid + 1] <= y) lo = mid + 1; else hi = mid;
    }
    return Math.min(lo, Math.max(0, n - 1));
  }

  function draw() {
    raf = 0;
    if (!n) { spacer.replaceChildren(); rows = new Map(); return; }
    const top = container.scrollTop;
    const bottom = top + container.clientHeight;
    const first = Math.max(0, indexAt(top) - overscan);
    const last = Math.min(n - 1, indexAt(bottom) + overscan);
    const next = new Map();
    for (let i = first; i <= last; i++) {
      let el = rows.get(i);
      if (!el) {
        el = render(i);
        el.classList.add('vrow');
        el.setAttribute('role', el.getAttribute('role') ?? 'listitem');
        spacer.append(el);
      }
      el.style.top = `${offsets[i]}px`;
      el.style.height = `${offsets[i + 1] - offsets[i]}px`;
      next.set(i, el);
    }
    for (const [i, el] of rows) if (!next.has(i)) el.remove();
    rows = next;
  }

  const schedule = () => { if (!raf) raf = requestAnimationFrame(draw); };
  container.addEventListener('scroll', schedule, { passive: true });
  new ResizeObserver(schedule).observe(container);

  layout(count);
  draw();

  return {
    /** Re-render every visible row (after a state change that alters their look). */
    refresh() { for (const el of rows.values()) el.remove(); rows = new Map(); draw(); },
    /** New row count or new heights. */
    reset(newCount) { layout(newCount); this.refresh(); },
    scrollTo(i, align = 'nearest') {
      if (!n) return;
      i = Math.max(0, Math.min(n - 1, i));
      const top = offsets[i];
      const h = offsets[i + 1] - top;
      const view = container.clientHeight;
      let y = container.scrollTop;
      if (align === 'center') y = top - (view - h) / 2;
      else if (align === 'start') y = top;
      else if (top < y) y = top;
      else if (top + h > y + view) y = top + h - view;
      container.scrollTop = Math.max(0, y);
      draw();
    },
    get count() { return n; },
    rowCount: () => rows.size,
  };
}
