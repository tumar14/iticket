// Owner setup screens: buses and seat QR codes, stops, routes, fares and staff. Loaded before owner.js.
window.Setup = (function () {
  let ctx;
  let root;
  let routeForFares = null;

  const field = (label, input) => ctx.h('div', {}, ctx.h('label', {}, label), input);
  const input = (props) => ctx.h('input', props);
  const button = (text, onclick, cls = '') => ctx.h('button', { type: 'button', textContent: text, onclick, className: cls });
  const select = (items, value) => {
    const el = ctx.h('select', {});
    for (const [v, l] of items) el.append(new Option(l, v));
    if (value != null) el.value = value;
    return el;
  };
  const table = (heads, rows) => ctx.h('div', { className: 'scroll' }, ctx.h('table', {},
    ctx.h('thead', {}, ctx.h('tr', {}, heads.map((x) => ctx.h('th', {}, x)))),
    ctx.h('tbody', {}, rows.length ? rows.map((r) => ctx.h('tr', {}, r.map((c) => ctx.h('td', {}, c)))) : [ctx.h('tr', {}, ctx.h('td', { colSpan: heads.length, className: 'muted' }, 'Nothing added yet'))])));
  const card = (title, ...kids) => ctx.h('div', { className: 'card' }, ctx.h('h2', {}, title), ...kids);

  async function run(fn, okText) {
    try {
      await fn();
      if (okText) ctx.say(okText, 'ok');
    } catch (err) {
      ctx.say(err.message, 'err');
    }
  }

  const cents = (text) => {
    const n = Number(text);
    if (!Number.isFinite(n) || n < 0 || text === '') throw new Error('Enter the amount as a number, for example 25.50');
    return Math.round(n * 100);
  };
  const km = (text) => {
    const n = Number(text === '' ? 0 : text);
    if (!Number.isFinite(n) || n < 0) throw new Error('Distances must be numbers of kilometres, 0 or more');
    return Math.round(n * 1000);
  };
  const optNum = (text) => (text === '' ? undefined : Number(text));

  // ---------- buses and QR codes ----------

  function busRow(b, staff) {
    const pick = (role, current) => {
      const el = select([['', '(none)'], ...staff.filter((u) => u.role === role && u.active).map((u) => [u.id, u.fullName])]);
      el.value = current == null ? '' : String(current);
      return el;
    };
    const driver = pick('driver', b.driverId);
    const conductor = pick('conductor', b.conductorId);
    const save = button('Save crew', () => run(async () => {
      await ctx.api('PUT', `/admin/buses/${b.id}/crew`, { driverId: driver.value ? Number(driver.value) : null, conductorId: conductor.value ? Number(conductor.value) : null });
      await load();
    }, `Crew saved for ${b.registration}`), 'secondary');
    const toggle = button(b.active ? 'Deactivate' : 'Reactivate', () => run(async () => {
      await ctx.api('PUT', `/admin/buses/${b.id}/active`, { active: !b.active });
      await load();
    }), 'secondary');
    return [
      ctx.h('span', {}, b.registration, b.active ? '' : ctx.h('span', { className: 'pill warn', textContent: 'Deactivated' })),
      `${b.seatCount} + ${b.standingCapacity}`, driver, conductor,
      ctx.h('div', { className: 'inline-actions' }, save, button('Seat QR codes', () => run(() => showQr(b.id)), 'secondary'), toggle),
    ];
  }

  function busesCard(buses, staff) {
    const reg = input({ maxLength: 20, required: true });
    const seats = input({ type: 'number', min: 1, max: 100, value: '15' });
    const standing = input({ type: 'number', min: 0, max: 100, value: '0' });
    const form = ctx.h('form', {},
      field('Registration', reg), field('Seats', seats), field('Standing places allowed', standing),
      ctx.h('button', { type: 'submit', textContent: 'Add bus' }));
    form.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        const bus = await ctx.api('POST', '/admin/buses', { registration: reg.value.trim(), seatCount: Number(seats.value), standingCapacity: Number(standing.value) });
        await load();
        await showQr(bus.id);
      }, 'Bus added. Print its seat QR codes below.');
    };
    return card('Buses',
      ctx.h('p', { className: 'muted' }, 'A bus with an assigned conductor can only be started by that conductor (owners can always start it). The assigned driver is filled in when a trip starts.'),
      table(['Registration', 'Seats + standing', 'Driver', 'Conductor', ''], buses.map((b) => busRow(b, staff))),
      ctx.h('h3', {}, 'Add a bus'), form);
  }

  async function showQr(busId) {
    const data = await ctx.api('GET', `/admin/buses/${busId}/qr`);
    const old = document.getElementById('qrSheet');
    if (old) old.remove();
    const sheet = ctx.h('div', { id: 'qrSheet', className: 'card' },
      ctx.h('div', { className: 'no-print' },
        ctx.h('h2', {}, `Seat QR codes: ${data.registration}`),
        ctx.h('p', { className: 'muted' }, 'Print this page and stick one code on each seat. Each code only identifies the bus and seat; the fare is always worked out by the server.'),
        button('Print', () => window.print())),
      ctx.h('div', { className: 'qr-grid' }, data.seats.map((s) => {
        const cell = ctx.h('div', { className: 'qr-cell' }, ctx.h('div', { className: 'seat-no' }, `Seat ${s.seatNumber}`));
        cell.append(document.importNode(new DOMParser().parseFromString(s.svg, 'image/svg+xml').documentElement, true));
        cell.append(ctx.h('div', {}, data.registration));
        if (s.blocked) cell.append(ctx.h('div', { className: 'pill warn' }, 'Out of use'));
        cell.append(ctx.h('div', { className: 'no-print' }, button(s.blocked ? 'Put back in use' : 'Mark out of use', () => run(async () => {
          await ctx.api('PUT', `/admin/buses/${busId}/seats/${s.seatNumber}/blocked`, { blocked: !s.blocked });
          await showQr(busId);
        }), 'secondary')));
        return cell;
      })));
    root.append(sheet);
    sheet.scrollIntoView({ block: 'start' });
  }

  // ---------- stops ----------

  function stopsCard(stops) {
    const name = input({ maxLength: 100, required: true });
    const lat = input({ type: 'number', step: 'any', min: -90, max: 90 });
    const lng = input({ type: 'number', step: 'any', min: -180, max: 180 });
    const form = ctx.h('form', {}, field('Stop name', name),
      ctx.h('div', { className: 'row' }, field('Latitude (optional)', lat), field('Longitude (optional)', lng)),
      ctx.h('p', { className: 'muted' }, 'Latitude and longitude are needed for destination alerts. Use negative numbers for Eswatini, for example -26.3167 and 31.1333.'),
      ctx.h('button', { type: 'submit', textContent: 'Add stop' }));
    form.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        await ctx.api('POST', '/admin/stops', { name: name.value.trim(), latitude: optNum(lat.value), longitude: optNum(lng.value) });
        await load();
      }, 'Stop added');
    };
    return card('Stops',
      table(['Name', 'Latitude', 'Longitude'], stops.map((s) => [s.name, s.latitude ?? '-', s.longitude ?? '-'])),
      ctx.h('h3', {}, 'Add a stop'), form);
  }

  // ---------- routes ----------

  function routesCard(routes, stops) {
    const name = input({ maxLength: 100, required: true });
    const rows = ctx.h('div', {});
    const addRow = () => {
      const sel = select([['', 'Choose a stop...'], ...stops.map((s) => [s.id, s.name])]);
      const dist = input({ type: 'number', min: 0, step: 'any', placeholder: 'km from the first stop', value: rows.children.length === 0 ? '0' : '' });
      rows.append(ctx.h('div', { className: 'stop-row' }, sel, dist));
    };
    addRow(); addRow();
    const form = ctx.h('form', {}, field('Route name', name),
      ctx.h('p', { className: 'muted' }, 'List the stops in order along the first direction of travel, with the distance in km from the first stop. Buses travelling the other way use the same list in reverse.'),
      rows,
      ctx.h('div', { className: 'inline-actions' },
        button('Add another stop', addRow, 'secondary'),
        button('Remove last stop', () => { if (rows.children.length > 2) rows.lastChild.remove(); }, 'secondary'),
        ctx.h('button', { type: 'submit', textContent: 'Create route' })));
    form.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        const list = [...rows.children].map((r) => ({ stopId: Number(r.children[0].value), distanceFromStartM: km(r.children[1].value) }));
        if (list.some((s) => !s.stopId)) throw new Error('Choose a stop on every line');
        const created = await ctx.api('POST', '/admin/routes', { name: name.value.trim(), stops: list });
        routeForFares = created.id;
        await load();
      }, 'Route created. Now set its fares below.');
    };
    return card('Routes',
      table(['Route', 'Stops in order', ''], routes.map((r) => [
        ctx.h('span', {}, r.name, r.active ? '' : ctx.h('span', { className: 'pill warn', textContent: 'Deactivated' })),
        r.stops.map((s) => `${s.name} (${(s.distanceFromStartM / 1000).toFixed(1)} km)`).join(' > '),
        button(r.active ? 'Deactivate' : 'Reactivate', () => run(async () => { await ctx.api('PUT', `/admin/routes/${r.id}/active`, { active: !r.active }); await load(); }), 'secondary'),
      ])),
      ctx.h('h3', {}, 'Add a route'), stops.length < 2 ? ctx.h('p', { className: 'muted' }, 'Add at least two stops first.') : form);
  }

  // ---------- fares ----------

  async function faresCard(routes) {
    if (!routes.length) return card('Fares', ctx.h('p', { className: 'muted' }, 'Create a route first.'));
    if (!routes.some((r) => r.id === routeForFares)) routeForFares = routes[0].id;
    const route = routes.find((r) => r.id === routeForFares);
    const fares = await ctx.api('GET', `/admin/routes/${route.id}/fares`);

    const picker = select(routes.map((r) => [r.id, r.name]), route.id);
    picker.onchange = () => { routeForFares = Number(picker.value); load(); };
    const a = select(route.stops.map((s) => [s.stopId, s.name]));
    const b = select(route.stops.map((s) => [s.stopId, s.name]), route.stops[route.stops.length - 1].stopId);
    const amount = input({ type: 'number', min: 0, step: '0.01', required: true });
    const from = input({ type: 'datetime-local' });
    const form = ctx.h('form', {},
      ctx.h('div', { className: 'row' }, field('From stop', a), field('To stop', b)),
      ctx.h('div', { className: 'row' }, field('Fare (E)', amount), field('Starts (leave empty for now)', from)),
      ctx.h('p', { className: 'muted' }, 'A fare works in both directions. Setting a new fare for the same two stops keeps the old one as history. Check fares against the approved tariff before using them.'),
      ctx.h('button', { type: 'submit', textContent: 'Save fare' }));
    form.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        if (a.value === b.value) throw new Error('Choose two different stops');
        await ctx.api('POST', `/admin/routes/${route.id}/fares`, {
          stopAId: Number(a.value), stopBId: Number(b.value), amountCents: cents(amount.value),
          effectiveFrom: from.value ? new Date(from.value).toISOString() : undefined,
        });
        await load();
      }, 'Fare saved');
    };
    const day = (iso) => (iso ? new Date(iso).toLocaleString() : '-');
    return card('Fares', field('Route', picker),
      table(['Between', 'Fare', 'Starts', 'Ends'], fares.map((f) => [`${f.stopA} and ${f.stopB}`, ctx.money(f.amountCents), day(f.effectiveFrom), f.effectiveTo ? day(f.effectiveTo) : 'In force'])),
      ctx.h('h3', {}, 'Set a fare'), form);
  }

  // ---------- staff ----------

  function staffCard(staff) {
    const role = select([['conductor', 'Conductor (signs in to the app)'], ['driver', 'Driver (record only)']]);
    const name = input({ maxLength: 100, required: true });
    const email = input({ type: 'email', maxLength: 200 });
    const phone = input({ maxLength: 30 });
    const pw = input({ type: 'password', minLength: 10, autocomplete: 'new-password' });
    const pwField = field('Password (at least 10 characters)', pw);
    role.onchange = () => pwField.classList.toggle('hidden', role.value === 'driver');
    const form = ctx.h('form', {}, field('Role', role), field('Full name', name),
      ctx.h('div', { className: 'row' }, field('Email', email), field('Phone', phone)), pwField,
      ctx.h('button', { type: 'submit', textContent: 'Add staff member' }));
    form.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        await ctx.api('POST', '/admin/staff', {
          role: role.value, fullName: name.value.trim(), email: email.value.trim() || undefined, phone: phone.value.trim() || undefined,
          password: role.value === 'conductor' ? pw.value : undefined,
        });
        pw.value = '';
        await load();
      }, 'Staff member added');
    };
    const rows = staff.map((u) => [
      u.fullName, u.role, [u.email, u.phone].filter(Boolean).join(' / ') || '-',
      ctx.h('span', { className: `pill ${u.active ? 'ok' : 'warn'}`, textContent: u.active ? 'Active' : 'Deactivated' }),
      ['conductor', 'driver'].includes(u.role)
        ? button(u.active ? 'Deactivate' : 'Reactivate', () => run(async () => { await ctx.api('PUT', `/admin/staff/${u.id}/active`, { active: !u.active }); await load(); }), 'secondary')
        : '',
    ]);
    return card('Staff', table(['Name', 'Role', 'Contact', 'Status', ''], rows),
      ctx.h('h3', {}, 'Add staff'), ctx.h('p', { className: 'muted' }, 'Conductors sign in with their email or phone and password. Share the password in person, not by message.'), form);
  }

  async function load() {
    const keepQr = document.getElementById('qrSheet');
    const [buses, stops, routes, staff] = await Promise.all([
      ctx.api('GET', '/admin/buses'), ctx.api('GET', '/admin/stops'), ctx.api('GET', '/admin/routes'), ctx.api('GET', '/admin/staff'),
    ]);
    const fares = await faresCard(routes);
    root.replaceChildren(busesCard(buses, staff), stopsCard(stops), routesCard(routes, stops), fares, staffCard(staff));
    if (keepQr) root.append(keepQr);
  }

  return {
    show(context, element) {
      ctx = context;
      root = element;
      return load().catch((err) => ctx.say(err.message, 'err'));
    },
  };
})();
