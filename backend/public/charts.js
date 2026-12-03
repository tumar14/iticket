// Revenue charts for the owner page: collected vs outstanding, stacked. Plain SVG built with DOM calls (no inline styles).
// Colours come from CSS classes (series 1 = collected, series 2 = outstanding) so light and dark mode swap in app.css.
window.Charts = (function () {
  const NS = 'http://www.w3.org/2000/svg';
  const GAP = 2;

  function el(name, attrs = {}, ...kids) {
    const n = document.createElementNS(NS, name);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
    n.append(...kids);
    return n;
  }
  const html = (tag, cls, text) => Object.assign(document.createElement(tag), { className: cls, ...(text != null ? { textContent: text } : {}) });

  function niceStep(raw) {
    const mag = 10 ** Math.floor(Math.log10(raw));
    const f = raw / mag;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  }

  // Rounded at the data end only; square where it sits on the baseline or touches the next segment.
  function topRounded(x, y, w, h, r) {
    const rr = Math.min(r, h, w / 2);
    return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
  }
  function rightRounded(x, y, w, h, r) {
    const rr = Math.min(r, w, h / 2);
    return `M${x},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h - rr}Q${x + w},${y + h} ${x + w - rr},${y + h}H${x}Z`;
  }

  function legend(items) {
    const box = html('div', 'legend');
    for (const [cls, label] of items) {
      const key = html('span', 'key');
      key.append(html('i', `sw ${cls}`), label);
      box.append(key);
    }
    return box;
  }

  // Redraw when the container's width changes. One observer per container, replaced on every new chart.
  function redrawOnResize(container, draw) {
    container.resizeObserver?.disconnect();
    if (!window.ResizeObserver) return;
    let last = container.clientWidth;
    container.resizeObserver = new ResizeObserver(() => {
      if (container.clientWidth !== last) { last = container.clientWidth; draw(); }
    });
    container.resizeObserver.observe(container);
  }

  function tooltip(wrap) {
    const tip = html('div', 'tip hidden');
    tip.setAttribute('role', 'tooltip');
    wrap.append(tip);
    return {
      show(target, lines) {
        tip.replaceChildren(...lines.map((l, i) => html('div', i === 0 ? 'tip-title' : '', l)));
        tip.classList.remove('hidden');
        const w = wrap.getBoundingClientRect();
        const t = target.getBoundingClientRect();
        const left = Math.min(Math.max(t.left - w.left + t.width / 2 - tip.offsetWidth / 2, 4), Math.max(w.width - tip.offsetWidth - 4, 4));
        const top = Math.max(t.top - w.top - tip.offsetHeight - 8, 4);
        tip.style.left = `${left}px`;
        tip.style.top = `${top}px`;
      },
      hide() { tip.classList.add('hidden'); },
    };
  }

  function wire(group, tip, anchor, lines) {
    group.addEventListener('pointerenter', () => tip.show(anchor, lines));
    group.addEventListener('pointerleave', () => tip.hide());
    group.addEventListener('focus', () => tip.show(anchor, lines));
    group.addEventListener('blur', () => tip.hide());
  }

  const describe = (r, money) => [r.label, `Collected ${money(r.collected)}`, `Outstanding ${money(r.outstanding)}`, `${r.tickets} ticket${r.tickets === 1 ? '' : 's'}`];

  // rows: [{ label, collected, outstanding, tickets }] in cents. Columns, one per period.
  function stackedColumns(container, rows, { money, tick = money, title }) {
    const draw = () => {
      container.replaceChildren();
      if (!rows.length) { container.append(html('p', 'muted', 'No tickets in this period.')); return; }
      const wrap = html('div', 'chart');
      const W = Math.max(container.clientWidth, 280);
      const H = 260;
      const m = { l: 62, r: 12, t: 22, b: 34 };
      const pw = W - m.l - m.r;
      const ph = H - m.t - m.b;
      const maxTotal = Math.max(...rows.map((r) => r.collected + r.outstanding), 1);
      const step = niceStep(maxTotal / 4);
      const yMax = step * Math.ceil(maxTotal / step);
      const y = (v) => m.t + ph - (v / yMax) * ph;
      const band = pw / rows.length;
      const bw = Math.min(24, Math.max(band * 0.6, 6));

      const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}: ${rows.length} periods, collected and outstanding` });
      for (let v = 0; v <= yMax + 1; v += step) {
        svg.append(el('line', { class: v === 0 ? 'axis' : 'grid', x1: m.l, x2: W - m.r, y1: y(v), y2: y(v) }));
        svg.append(el('text', { class: 'axis-text', x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end' }, tick(v)));
      }
      const every = Math.max(1, Math.ceil(48 / band));
      const tip = tooltip(wrap);
      const peak = rows.reduce((a, r, i) => (r.collected + r.outstanding > rows[a].collected + rows[a].outstanding ? i : a), 0);

      rows.forEach((r, i) => {
        const cx = m.l + band * i + band / 2;
        const x = cx - bw / 2;
        const base = y(0);
        const hC = (r.collected / yMax) * ph;
        const hO = (r.outstanding / yMax) * ph;
        const g = el('g', { tabindex: 0, role: 'img', 'aria-label': describe(r, money).join(', '), class: 'col' });
        g.append(el('rect', { class: 'hit', x: m.l + band * i, y: m.t, width: band, height: ph }));
        const topIsOutstanding = hO > 0;
        if (hC > 0) g.append(el('path', { class: 'bar-1', d: hO > 0 ? `M${x},${base}V${base - hC}H${x + bw}V${base}Z` : topRounded(x, base - hC, bw, hC, 4) }));
        if (hO > 0) g.append(el('path', { class: 'bar-2', d: topRounded(x, base - hC - hO - (hC > 0 ? GAP : 0), bw, hO, 4) }));
        const anchor = el('rect', { x, y: base - hC - hO - (hC > 0 && topIsOutstanding ? GAP : 0), width: bw, height: Math.max(hC + hO, 2), fill: 'none' });
        g.append(anchor);
        if (i === peak) {
          g.append(el('text', { class: 'value-text', x: cx, y: base - hC - hO - (hC > 0 && topIsOutstanding ? GAP : 0) - 6, 'text-anchor': 'middle' }, money(r.collected + r.outstanding)));
        }
        if (i % every === 0) {
          g.append(el('text', { class: 'axis-text', x: cx, y: H - 12, 'text-anchor': 'middle' }, r.label));
        }
        wire(g, tip, anchor, describe(r, money));
        svg.append(g);
      });
      wrap.prepend(legend([['s1', 'Collected'], ['s2', 'Outstanding']]), svg);
      container.append(wrap);
    };
    draw();
    redrawOnResize(container, draw);
  }

  // Horizontal bars, one per bus / route / conductor, biggest first. The value of the full bar sits at its tip.
  function stackedBars(container, rows, { money, title, limit = 8 }) {
    const draw = () => {
      container.replaceChildren();
      if (!rows.length) { container.append(html('p', 'muted', 'No tickets in this period.')); return; }
      const shown = [...rows].sort((a, b) => b.collected + b.outstanding - (a.collected + a.outstanding)).slice(0, limit);
      const wrap = html('div', 'chart');
      const W = Math.max(container.clientWidth, 280);
      const rowH = 30;
      const barH = 18;
      const labelW = Math.min(150, Math.max(70, Math.max(...shown.map((r) => r.label.length)) * 6.6));
      const m = { l: labelW + 10, r: 76, t: 4, b: 4 };
      const H = m.t + m.b + rowH * shown.length;
      const pw = W - m.l - m.r;
      const maxTotal = Math.max(...shown.map((r) => r.collected + r.outstanding), 1);
      const tip = tooltip(wrap);
      const svg = el('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}: top ${shown.length}` });
      svg.append(el('line', { class: 'axis', x1: m.l, x2: m.l, y1: m.t, y2: H - m.b }));
      shown.forEach((r, i) => {
        const y = m.t + rowH * i + (rowH - barH) / 2;
        const wC = (r.collected / maxTotal) * pw;
        const wO = (r.outstanding / maxTotal) * pw;
        const g = el('g', { tabindex: 0, role: 'img', 'aria-label': describe(r, money).join(', '), class: 'col' });
        g.append(el('rect', { class: 'hit', x: 0, y: m.t + rowH * i, width: W, height: rowH }));
        const name = r.label.length > 22 ? `${r.label.slice(0, 21)}...` : r.label;
        g.append(el('text', { class: 'axis-text', x: m.l - 8, y: y + barH / 2 + 4, 'text-anchor': 'end' }, name));
        if (wC > 0) g.append(el('path', { class: 'bar-1', d: wO > 0 ? `M${m.l},${y}H${m.l + wC}V${y + barH}H${m.l}Z` : rightRounded(m.l, y, wC, barH, 4) }));
        if (wO > 0) g.append(el('path', { class: 'bar-2', d: rightRounded(m.l + wC + (wC > 0 ? GAP : 0), y, wO, barH, 4) }));
        const end = m.l + wC + wO + (wC > 0 && wO > 0 ? GAP : 0);
        g.append(el('text', { class: 'value-text', x: end + 6, y: y + barH / 2 + 4 }, money(r.collected + r.outstanding)));
        const anchor = el('rect', { x: m.l, y, width: Math.max(wC + wO, 2), height: barH, fill: 'none' });
        g.append(anchor);
        wire(g, tip, anchor, describe(r, money));
        svg.append(g);
      });
      wrap.prepend(legend([['s1', 'Collected'], ['s2', 'Outstanding']]), svg);
      if (rows.length > shown.length) wrap.append(html('p', 'muted', `Showing the top ${shown.length} of ${rows.length}. The table below lists all.`));
      container.append(wrap);
    };
    draw();
    redrawOnResize(container, draw);
  }

  return { stackedColumns, stackedBars };
})();
