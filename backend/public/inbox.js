// Owner reports tab: incidents reported by crews and lost or found property. Loaded before owner.js.
window.InboxUi = (function () {
  const KIND = {
    breakdown: 'Breakdown', accident: 'Accident', security: 'Security incident', route_disruption: 'Route disruption',
    passenger_emergency: 'Passenger emergency', other: 'Other',
  };
  const WARN_KINDS = new Set(['accident', 'security', 'passenger_emergency']);
  let ctx;
  let root;
  const state = { incidentFilter: 'active', lostFilter: 'active' };

  const when = (iso) => new Date(iso).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const pill = (text, cls = '') => ctx.h('span', { className: `pill ${cls}`, textContent: text });
  const button = (text, onclick, cls = 'secondary') => ctx.h('button', { type: 'button', textContent: text, onclick, className: cls });
  const filter = (options, value, onchange) => {
    const el = ctx.h('select', {});
    for (const [v, l] of options) el.append(new Option(l, v));
    el.value = value;
    el.onchange = () => onchange(el.value);
    return el;
  };

  async function act(fn, okText) {
    try {
      await fn();
      if (okText) ctx.say(okText, 'ok');
      await load();
      ctx.refreshCounts?.();
    } catch (err) {
      ctx.say(err.message, 'err');
    }
  }

  function item(children, cls = '') {
    return ctx.h('div', { className: `card ${cls}` }, ...children);
  }

  function incidentCard(i) {
    const note = ctx.h('textarea', { rows: 2, maxLength: 1000, placeholder: 'Note (optional), for example what was done', value: i.resolutionNote ?? '' });
    const set = (status) => act(() => ctx.api('PUT', `/admin/incidents/${i.id}`, { status, note: note.value.trim() || undefined }), `Marked ${status}`);
    const actions = ctx.h('div', { className: 'inline-actions' },
      ...(i.status === 'open' ? [button('Acknowledge', () => set('acknowledged')), button('Resolve', () => set('resolved'), '')] : []),
      ...(i.status === 'acknowledged' ? [button('Resolve', () => set('resolved'), ''), button('Reopen', () => set('open'))] : []),
      ...(i.status === 'resolved' ? [button('Reopen', () => set('open'))] : []));
    const where = i.latitude != null
      ? ctx.h('a', { href: `https://www.openstreetmap.org/?mlat=${i.latitude}&mlon=${i.longitude}#map=15/${i.latitude}/${i.longitude}`, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open position in OpenStreetMap' })
      : null;
    return item([
      ctx.h('div', {}, ctx.h('strong', {}, KIND[i.kind] ?? i.kind), ' ', pill(i.status, i.status === 'open' ? (WARN_KINDS.has(i.kind) ? 'warn' : 'warn') : i.status === 'resolved' ? 'ok' : ''), ` ${i.registration}${i.route ? `, ${i.route}` : ''}`),
      ctx.h('p', {}, i.description),
      ctx.h('div', { className: 'muted' }, `${when(i.createdAt)} | reported by ${i.reportedBy ?? 'unknown'}${i.resolvedAt ? ` | resolved ${when(i.resolvedAt)}` : ''}`),
      ...(where ? [where] : []),
      ctx.h('label', {}, 'Note'), note, actions,
    ], i.status === 'open' && WARN_KINDS.has(i.kind) ? 'urgent' : '');
  }

  function lostCard(l) {
    const note = ctx.h('textarea', { rows: 2, maxLength: 1000, placeholder: 'Note (optional)', value: l.note ?? '' });
    const set = (status) => act(() => ctx.api('PUT', `/admin/lost-property/${l.id}`, { status, note: note.value.trim() || undefined }), `Marked ${status}`);
    const actions = ctx.h('div', { className: 'inline-actions' },
      ...(l.status === 'open' ? [button('Matched', () => set('matched')), button('Returned', () => set('returned'), ''), button('Close', () => set('closed'))] : []),
      ...(l.status === 'matched' ? [button('Returned', () => set('returned'), ''), button('Close', () => set('closed')), button('Reopen', () => set('open'))] : []),
      ...(l.status === 'returned' || l.status === 'closed' ? [button('Reopen', () => set('open'))] : []));
    const contact = l.reportType === 'lost'
      ? ctx.h('div', {}, ctx.h('strong', {}, 'Contact: '), [l.contactName, l.contactPhone, l.contactEmail].filter(Boolean).join(' | '))
      : ctx.h('div', { className: 'muted' }, `Found by ${l.reportedBy ?? 'the crew'}`);
    return item([
      ctx.h('div', {}, pill(l.reportType === 'lost' ? 'Lost' : 'Found', l.reportType === 'lost' ? 'warn' : 'ok'), ' ', ctx.h('strong', {}, l.itemDescription)),
      ctx.h('div', { className: 'muted' }, `${l.registration} | ${l.journeyDate ? String(l.journeyDate).slice(0, 10) : ''}${l.approxTime ? `, ${l.approxTime}` : ''}${l.seatNumber ? ` | seat ${l.seatNumber}` : ''} | ${l.status}`),
      contact, ctx.h('label', {}, 'Note'), note, actions,
    ]);
  }

  async function load() {
    const [incidents, lost] = await Promise.all([
      ctx.api('GET', `/admin/incidents${state.incidentFilter ? `?status=${state.incidentFilter}` : ''}`),
      ctx.api('GET', `/admin/lost-property${state.lostFilter ? `?status=${state.lostFilter}` : ''}`),
    ]);
    root.replaceChildren(
      ctx.h('div', { className: 'card' },
        ctx.h('h2', {}, 'Incidents'),
        ctx.h('label', {}, 'Show'),
        filter([['active', 'Needs attention (open and acknowledged)'], ['open', 'Open only'], ['acknowledged', 'Acknowledged'], ['resolved', 'Resolved'], ['', 'All']], state.incidentFilter, (v) => { state.incidentFilter = v; load().catch((e) => ctx.say(e.message, 'err')); })),
      ...(incidents.length ? incidents.map(incidentCard) : [ctx.h('p', { className: 'muted' }, 'No incidents in this list.')]),
      ctx.h('div', { className: 'card' },
        ctx.h('h2', {}, 'Lost and found property'),
        ctx.h('label', {}, 'Show'),
        filter([['active', 'Needs attention (open and matched)'], ['open', 'Open only'], ['matched', 'Matched'], ['returned', 'Returned'], ['closed', 'Closed'], ['', 'All']], state.lostFilter, (v) => { state.lostFilter = v; load().catch((e) => ctx.say(e.message, 'err')); }),
        ctx.h('p', { className: 'muted' }, 'Contact details are personal data. Use them only to return the item.')),
      ...(lost.length ? lost.map(lostCard) : [ctx.h('p', { className: 'muted' }, 'No items in this list.')]),
    );
  }

  return {
    show(context, element) {
      ctx = context;
      root = element;
      return load().catch((err) => ctx.say(err.message, 'err'));
    },
  };
})();
