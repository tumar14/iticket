// Owner setup screens. One section at a time (Buses, Staff, Stops, Routes, Fares), each loading only its own data.
// Loaded before owner.js, after seateditor.js.
window.Setup = (function () {
  let ctx;
  let root;
  let nav;
  let body;
  let section = 'buses';
  let busView = { name: 'list' };
  let routeForFares = null;
  let generation = 0;

  const SECTIONS = [['buses', 'Vehicles'], ['staff', 'Staff'], ['stops', 'Stops'], ['routes', 'Routes'], ['fares', 'Fares'], ['company', 'Company']];

  let fieldCount = 0;
  const field = (label, input) => {
    input.id = `setup-field-${++fieldCount}`;
    return ctx.h('div', {}, ctx.h('label', { htmlFor: input.id }, label), input);
  };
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
  const head = (title, ...actions) => ctx.h('div', { className: 'page-head' }, ctx.h('h2', {}, title), ctx.h('div', { className: 'inline-actions' }, ...actions));

  async function run(fn, okText) {
    try {
      await fn();
      if (okText) ctx.say(okText, 'ok');
    } catch (err) {
      ctx.say(err.message, 'err');
    }
  }

  // Two-step delete: the first click asks, the second does it. A refusal from the server is shown and the button resets.
  function deleteButton(what, action, after) {
    const box = ctx.h('span', { className: 'confirm-delete' });
    const idle = () => box.replaceChildren(button('Delete', ask, 'secondary danger-text'));
    function ask() {
      box.replaceChildren(
        ctx.h('span', { className: 'muted', textContent: `Delete ${what}? This cannot be undone.` }),
        button('Yes, delete', async () => {
          try {
            await action();
            await after();
            ctx.say(`${what} deleted`, 'ok');
          } catch (err) {
            ctx.say(err.message, 'err');
            idle();
          }
        }, 'danger'),
        button('Cancel', idle, 'secondary'));
    }
    idle();
    return box;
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
  const optText = (text) => (text.trim() === '' ? null : text.trim());
  const optYear = (text) => {
    if (text.trim() === '') return null;
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1950 || n > new Date().getFullYear() + 1) throw new Error(`Year of manufacture must be between 1950 and ${new Date().getFullYear() + 1}`);
    return n;
  };

  // ---------- navigation ----------

  function drawNav() {
    nav.replaceChildren(...SECTIONS.map(([id, label]) => {
      const b = ctx.h('button', { type: 'button', className: `subtab${id === section ? ' active' : ''}`, textContent: label, onclick: () => { if (id === 'buses') busView = { name: 'list' }; go(id); } });
      b.setAttribute('aria-current', id === section ? 'page' : 'false');
      return b;
    }));
  }

  // Each section fetches only what it shows. A slower, older request never overwrites a newer one.
  async function go(name) {
    section = name;
    const mine = ++generation;
    drawNav();
    document.getElementById('qrSheet')?.remove();
    try {
      const view = await PAGES[name]();
      if (mine === generation) body.replaceChildren(...view);
      ctx.refreshCounts?.().catch(() => {});
    } catch (err) {
      if (mine === generation) ctx.say(err.message, 'err');
    }
  }
  const refresh = () => go(section);

  // ---------- filters ----------

  // The choices stay as they were while moving between sections, until the page is reloaded.
  const filters = {
    vehicles: { status: 'all', faults: 'all', text: '' },
    staff: { role: 'all', status: 'all', vehicle: 'all', text: '' },
    routes: { status: 'all', text: '' },
    stops: { text: '' },
  };
  const matches = (text, fields) => {
    const q = text.trim().toLowerCase();
    return !q || fields.some((x) => String(x ?? '').toLowerCase().includes(q));
  };

  // Choices (chips) and a search box above a list. onChange is called after every change, and should redraw the list only.
  function filterBar(state, groups, placeholder, onChange) {
    const chipBox = ctx.h('div', { className: 'chip-groups' });
    const drawChips = () => chipBox.replaceChildren(...groups.map((g) => ctx.h('div', { className: 'chip-group' },
      ctx.h('span', { className: 'muted', textContent: g.label }),
      ...g.options.map(([value, label]) => {
        const chip = ctx.h('button', { type: 'button', className: `chip${state[g.key] === value ? ' on' : ''}`, textContent: label, onclick: () => { state[g.key] = value; drawChips(); onChange(); } });
        chip.setAttribute('aria-pressed', String(state[g.key] === value));
        return chip;
      }))));
    drawChips();
    const search = input({ type: 'search', placeholder, value: state.text, className: 'filter-search' });
    search.setAttribute('aria-label', placeholder);
    search.oninput = () => { state.text = search.value; onChange(); };
    return ctx.h('div', { className: 'filter-bar' }, chipBox, search);
  }

  // ---------- photo ----------

  async function shrinkPhoto(file) {
    if (!file.type.startsWith('image/')) throw new Error('Choose a photo (JPEG, PNG or WebP).');
    if (file.size > 20 * 1024 * 1024) throw new Error('That file is too large. Choose a photo under 20 MB.');
    let bitmap;
    try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { throw new Error('That image could not be read. Choose a JPEG, PNG or WebP photo.'); }
    // Re-drawing the picture also drops any location data stored inside the original file.
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.82));
    if (!blob || blob.size > 1_900_000) throw new Error('That photo is too large even after shrinking. Choose a smaller one.');
    return blob;
  }

  const dataUrl = (blob) => new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error('That image could not be read.'));
    r.readAsDataURL(blob);
  });

  // onPick(blob) is called with the shrunk photo; onRemove() when the owner removes it. Both may be async.
  function photoPicker({ url, onPick, onRemove }) {
    const holder = ctx.h('div', {});
    const file = input({ type: 'file', accept: 'image/*', className: 'hidden' });
    const show = (src) => holder.replaceChildren(src ? ctx.h('img', { className: 'thumb', src, alt: 'Photo of the vehicle' }) : ctx.h('div', { className: 'thumb', textContent: 'No photo yet' }));
    show(url);
    const remove = button('Remove photo', () => run(async () => { await onRemove(); show(null); remove.classList.add('hidden'); }, 'Photo removed'), 'secondary');
    remove.classList.toggle('hidden', !url);
    const choose = button(url ? 'Change photo' : 'Choose photo', () => file.click(), 'secondary');
    file.onchange = () => run(async () => {
      const picked = file.files[0];
      file.value = '';
      if (!picked) return;
      const blob = await shrinkPhoto(picked);
      await onPick(blob);
      show(await dataUrl(blob));
      remove.classList.remove('hidden');
      choose.textContent = 'Change photo';
    });
    return ctx.h('div', { className: 'photo-box' }, holder, ctx.h('div', { className: 'inline-actions' }, choose, remove, file));
  }

  // ---------- buses ----------

  const LAYOUT_CHOICES = [
    ['2+2', '2+2: two seats either side of the aisle'], ['2+1', '2+1: two seats one side, one on the other'], ['1+2', '1+2: one seat one side, two on the other'],
    ['3+2', '3+2: three seats one side, two on the other'], ['2+3', '2+3: two seats one side, three on the other'], ['3+3', '3+3: three seats either side'], ['1+1', '1+1: one seat either side'],
  ];

  const busTitle = (b) => [b.make, b.model].filter(Boolean).join(' ') + (b.yearOfManufacture ? ` (${b.yearOfManufacture})` : '');

  function busCard(b) {
    const conductorNames = b.conductors.map((c) => c.fullName).join(', ');
    const crew = [b.driverName && `Driver: ${b.driverName}${b.standbyDriverName ? ` (standby ${b.standbyDriverName})` : ''}`, !b.driverName && b.standbyDriverName && `Standby driver: ${b.standbyDriverName}`,
      conductorNames && `${b.conductors.length === 1 ? 'Conductor' : 'Conductors'}: ${conductorNames}`].filter(Boolean).join(' | ');
    const thumb = b.photoUrl ? ctx.h('img', { className: 'thumb', src: b.photoUrl, alt: '', loading: 'lazy' }) : ctx.h('div', { className: 'thumb', textContent: 'No photo' });
    const c = ctx.h('button', { type: 'button', className: `bus-card${b.active ? '' : ' off'}`, onclick: () => { busView = { name: 'bus', id: b.id }; go('buses'); } },
      thumb,
      ctx.h('div', { className: 'meta' },
        ctx.h('strong', {}, b.registration, b.active ? '' : ctx.h('span', { className: 'pill warn', textContent: 'Deactivated' }),
          b.outOfService ? ctx.h('span', { className: 'pill warn', textContent: 'Out of service' }) : b.openFaults ? ctx.h('span', { className: 'pill', textContent: `${b.openFaults} fault${b.openFaults === 1 ? '' : 's'}` }) : ''),
        ctx.h('span', { className: 'muted' }, busTitle(b) || 'Make and model not filled in'),
        ctx.h('span', {}, `${b.seatCount} seats${b.standingCapacity ? ` + ${b.standingCapacity} standing` : ''}`),
        ctx.h('span', { className: b.routeName ? '' : 'muted' }, b.routeName ? `Route: ${b.routeName}` : 'No route assigned'),
        ctx.h('span', { className: crew ? '' : 'muted' }, crew || 'No driver or conductor assigned')));
    c.setAttribute('aria-label', `Open ${b.registration}`);
    return c;
  }

  async function busesList() {
    const buses = await ctx.api('GET', '/admin/buses');
    const f = filters.vehicles;
    const listBox = ctx.h('div', {});
    const count = ctx.h('p', { className: 'muted' });
    const draw = () => {
      const shown = buses.filter((b) =>
        (f.status === 'all' || (f.status === 'active') === b.active) &&
        (f.faults === 'all' || (f.faults === 'out' ? b.outOfService : b.openFaults > 0)) &&
        matches(f.text, [b.registration, b.make, b.model, b.routeName, b.driverName, b.standbyDriverName, ...b.conductors.map((c) => c.fullName)]));
      count.textContent = shown.length === buses.length ? '' : `Showing ${shown.length} of ${buses.length}`;
      listBox.replaceChildren(shown.length ? ctx.h('div', { className: 'bus-list' }, shown.map(busCard)) : ctx.h('p', { className: 'muted' }, 'No vehicles match these filters.'));
    };
    draw();
    return [
      head(`Vehicles (${buses.length})`, button('Add a vehicle', () => { busView = { name: 'new' }; go('buses'); })),
      buses.length ? ctx.h('div', {}, filterBar(f, [
        { key: 'status', label: 'Status', options: [['all', 'All'], ['active', 'In service'], ['inactive', 'Deactivated']] },
        { key: 'faults', label: 'Faults', options: [['all', 'Any'], ['open', 'With open faults'], ['out', 'Out of service']] },
      ], 'Search by registration, make, model, route or crew', draw), count, listBox)
        : card('No vehicles yet', ctx.h('p', { className: 'muted' }, 'Add your first vehicle to start selling tickets. You will fill in its details, choose its crew and draw its seats.')),
    ];
  }

  const crewSelects = (staff, bus) => {
    const pick = (role, current) => {
      const el = select([['', '(nobody)'], ...staff.filter((u) => u.role === role && (u.active || u.id === current)).map((u) => [u.id, u.fullName])]);
      el.value = current == null ? '' : String(current);
      return el;
    };
    const chosen = new Set((bus?.conductors ?? []).map((c) => c.id));
    const boxes = staff.filter((u) => u.role === 'conductor' && (u.active || chosen.has(u.id))).map((u) => {
      const cb = input({ type: 'checkbox', checked: chosen.has(u.id) });
      return { id: u.id, cb, row: ctx.h('label', { className: 'check' }, cb, u.fullName) };
    });
    const conductors = ctx.h('div', { className: 'check-list' }, boxes.length ? boxes.map((b) => b.row) : [ctx.h('span', { className: 'muted' }, 'No conductors yet. Add them under Staff.')]);
    return { driver: pick('driver', bus?.driverId), standby: pick('driver', bus?.standbyDriverId), conductors, conductorIds: () => boxes.filter((b) => b.cb.checked).map((b) => b.id) };
  };
  const crewBody = (crew) => ({ driverId: idOrNull(crew.driver), standbyDriverId: idOrNull(crew.standby), conductorIds: crew.conductorIds() });
  const crewFields = (crew) => [field('Main driver', crew.driver), field('Standby driver', crew.standby), ctx.h('div', {}, ctx.h('label', {}, 'Conductors'), crew.conductors)];
  const idOrNull = (el) => (el.value ? Number(el.value) : null);
  const routeSelect = (routes, current) => {
    const el = select([['', '(no fixed route)'], ...routes.filter((r) => r.active || r.id === current).map((r) => [r.id, r.name])]);
    el.value = current == null ? '' : String(current);
    return el;
  };

  const detailFields = (b = {}) => {
    const f = {
      registration: input({ maxLength: 20, required: true, value: b.registration ?? '' }),
      make: input({ maxLength: 50, value: b.make ?? '', placeholder: 'for example Toyota' }),
      model: input({ maxLength: 50, value: b.model ?? '', placeholder: 'for example Quantum' }),
      year: input({ type: 'number', min: 1950, max: new Date().getFullYear() + 1, value: b.yearOfManufacture ?? '' }),
      standing: input({ type: 'number', min: 0, max: 100, value: b.standingCapacity ?? 0 }),
    };
    f.nodes = [
      field('Registration number', f.registration),
      ctx.h('div', { className: 'row' }, field('Brand', f.make), field('Model', f.model)),
      ctx.h('div', { className: 'row' }, field('Year of manufacture', f.year), field('Standing places allowed', f.standing)),
    ];
    f.values = () => ({
      registration: f.registration.value.trim(), make: optText(f.make.value), model: optText(f.model.value),
      yearOfManufacture: optYear(f.year.value), standingCapacity: Number(f.standing.value || 0),
    });
    return f;
  };

  async function busNew() {
    const [staff, routes] = await Promise.all([ctx.api('GET', '/admin/staff'), ctx.api('GET', '/admin/routes')]);
    const f = detailFields();
    const crew = crewSelects(staff);
    const route = routeSelect(routes, null);
    let photo = null;
    const editor = SeatEditor.create({ h: ctx.h });
    const count = input({ type: 'number', min: 1, max: 100, value: '15' });
    const layout = select(LAYOUT_CHOICES, '2+2');
    const draw = () => run(async () => {
      const n = Number(count.value);
      if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error('Number of seats must be a whole number from 1 to 100');
      const p = await ctx.api('GET', `/admin/seat-pattern?layout=${encodeURIComponent(layout.value)}&count=${n}`);
      editor.load(p.columns, p.seats, true);
    });
    const save = button('Add vehicle', () => run(async () => {
      const seats = editor.getSeats();
      if (!f.registration.value.trim()) throw new Error('Enter the vehicle registration number');
      if (!seats.length) throw new Error('Draw at least one seat');
      const bus = await ctx.api('POST', '/admin/buses', { ...f.values(), ...crewBody(crew), routeId: idOrNull(route), seats });
      let note = 'Vehicle added. Print its seat QR codes from the Seat plan section below.';
      if (photo) {
        try { await ctx.upload('PUT', `/admin/buses/${bus.id}/photo`, photo); } catch (err) { note = `Vehicle added, but the photo was not saved (${err.message}). You can add it again below.`; }
      }
      busView = { name: 'bus', id: bus.id };
      await go('buses');
      ctx.say(note, 'ok');
    }));
    const preview = photoPicker({ url: null, onPick: (blob) => { photo = blob; }, onRemove: () => { photo = null; } });
    const toList = () => button('Back to vehicles', () => { busView = { name: 'list' }; go('buses'); }, 'secondary');
    draw();
    return [
      head('Add a vehicle', toList()),
      ctx.h('div', { className: 'two-col' },
        card('Details', ...f.nodes),
        card('Route and crew', ctx.h('p', { className: 'muted' }, 'Optional. Conductors can only start trips on the route assigned to the vehicle. A vehicle can have several conductors and a standby driver; when a vehicle has conductors, only they can start it (owners always can). Add people under Staff first.'),
          field('Route', route), ...crewFields(crew))),
      card('Photo of the vehicle', ctx.h('p', { className: 'muted' }, 'Optional. Shown to you and to passengers who scan the door code. It is shrunk on this device before it is sent.'), preview),
      card('Seats',
        ctx.h('p', { className: 'muted' }, 'Choose how many seats and a starting layout, then adjust: remove a seat from any row, or add rows.'),
        ctx.h('div', { className: 'row' }, field('Number of seats', count), field('Starting layout', layout)),
        button('Draw seats', draw, 'secondary'),
        editor.el),
      ctx.h('div', { className: 'inline-actions' }, save, toList()),
    ];
  }

  async function busPage(id) {
    const [buses, seatData, staff, routes, faults] = await Promise.all([ctx.api('GET', '/admin/buses'), ctx.api('GET', `/admin/buses/${id}/seats`), ctx.api('GET', '/admin/staff'), ctx.api('GET', '/admin/routes'), ctx.api('GET', `/admin/buses/${id}/faults`)]);
    const bus = buses.find((b) => b.id === id);
    if (!bus) { busView = { name: 'list' }; return busesList(); }
    const back = button('Back to vehicles', () => { busView = { name: 'list' }; go('buses'); }, 'secondary');

    const f = detailFields(bus);
    const details = ctx.h('form', {}, ...f.nodes, ctx.h('button', { type: 'submit', textContent: 'Save details' }));
    details.onsubmit = (e) => { e.preventDefault(); run(async () => { await ctx.api('PUT', `/admin/buses/${id}`, f.values()); await refresh(); ctx.say('Details saved', 'ok'); }); };

    const crew = crewSelects(staff, bus);
    const route = routeSelect(routes, bus.routeId);
    const crewCard = card('Route and crew',
      ctx.h('p', { className: 'muted' }, 'Conductors can only start trips on the route assigned here. A vehicle can have several conductors, and when it has some, only they can start it. Owners can always start any vehicle on any route. The standby driver is offered to the conductor when a trip starts.'),
      field('Route', route), ...crewFields(crew),
      ctx.h('div', { className: 'inline-actions' },
        button('Save route and crew', () => run(async () => { await ctx.api('PUT', `/admin/buses/${id}/route`, { routeId: idOrNull(route) }); await ctx.api('PUT', `/admin/buses/${id}/crew`, crewBody(crew)); await refresh(); ctx.say(`Saved for ${bus.registration}`, 'ok'); })),
        button('Manage staff', () => go('staff'), 'secondary')));

    const photoCard = card('Photo of the vehicle', photoPicker({
      url: bus.photoUrl,
      onPick: (blob) => ctx.upload('PUT', `/admin/buses/${id}/photo`, blob),
      onRemove: () => ctx.api('DELETE', `/admin/buses/${id}/photo`),
    }));

    // Seat plan
    const unsaved = ctx.h('span', { className: 'pill warn hidden', textContent: 'Unsaved changes' });
    const editor = SeatEditor.create({ h: ctx.h, onChange: ({ dirty }) => unsaved.classList.toggle('hidden', !dirty) });
    editor.load(seatData.layoutColumns, seatData.seats.filter((s) => s.row != null && s.col != null).map((s) => ({ row: s.row, col: s.col, seatNumber: s.seatNumber, hasHistory: s.hasHistory, blocked: s.blocked })), false);
    const renumber = input({ type: 'checkbox' });
    renumber.onchange = () => editor.setRenumber(renumber.checked);
    const renumberRow = ctx.h('label', { className: 'check' }, renumber, 'Renumber all seats in order, front to back (you will need to reprint the stickers)');
    renumberRow.classList.toggle('hidden', editor.hasHistory());
    const pattern = select(LAYOUT_CHOICES, seatData.layout === 'custom' ? '2+2' : seatData.layout);
    const savePlan = button('Save seat plan', () => run(async () => {
      const seats = editor.getSeats();
      if (!seats.length) throw new Error('A vehicle needs at least one seat');
      await ctx.api('PUT', `/admin/buses/${id}/layout`, { seats, renumber: renumber.checked && !editor.hasHistory() });
      await refresh();
      ctx.say(`Seat plan saved (${seats.length} seats). Print QR codes for any new seats.`, 'ok');
    }));
    const planCard = card('Seat plan', ctx.h('div', { className: 'inline-actions' }, ctx.h('span', { className: 'muted' }, `${bus.layout === 'custom' ? 'Custom layout' : `Layout ${bus.layout}`}`), unsaved),
      editor.el, renumberRow,
      ctx.h('div', { className: 'inline-actions' }, savePlan, button('Seat QR codes', () => run(() => showQr(id)), 'secondary')),
      ctx.h('details', {}, ctx.h('summary', {}, 'Rearrange using a standard pattern'),
        ctx.h('p', { className: 'muted' }, 'Moves the existing seats into the pattern. Seat numbers, tickets and QR codes stay the same, and any hand edits to the plan are replaced.'),
        field('Pattern', pattern),
        button('Apply pattern', () => run(async () => { await ctx.api('PUT', `/admin/buses/${id}/layout`, { layout: pattern.value }); await refresh(); ctx.say('Pattern applied', 'ok'); }), 'secondary')));

    const status = card('Status', ctx.h('p', { className: 'muted' }, bus.active ? 'The vehicle is in service. Deactivate it when it leaves the fleet; its history is kept.' : 'The vehicle is deactivated and cannot start trips.'),
      ctx.h('div', { className: 'inline-actions' },
        button(bus.active ? 'Deactivate vehicle' : 'Reactivate vehicle', () => run(async () => { await ctx.api('PUT', `/admin/buses/${id}/active`, { active: !bus.active }); await refresh(); }), 'secondary'),
        deleteButton(`vehicle ${bus.registration}`, () => ctx.api('DELETE', `/admin/buses/${id}`), () => { busView = { name: 'list' }; return go('buses'); })),
      ctx.h('p', { className: 'muted' }, 'A vehicle can only be deleted if it has never run a trip. Otherwise deactivate it.'));

    return [
      head(`${bus.registration}${bus.active ? '' : ' (deactivated)'}`, back),
      ctx.h('p', { className: 'muted' }, `${busTitle(bus) || 'Make and model not filled in'} | ${bus.seatCount} seats`),
      ctx.h('div', { className: 'two-col' }, card('Details', details), crewCard),
      faultsCard(bus, faults), photoCard, planCard, status,
    ];
  }

  // ---------- bus faults ----------

  const FAULT_STATUS = { open: 'Open', in_repair: 'Being repaired', resolved: 'Resolved' };
  const SEVERITY = { minor: 'Minor: the vehicle can still run', out_of_service: 'Out of service: the vehicle cannot start trips' };
  const when = (iso) => new Date(iso).toLocaleString([], { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

  function faultHistory(f) {
    return ctx.h('details', {}, ctx.h('summary', {}, `History (${f.updates.length})`),
      ctx.h('ul', { className: 'fault-history' }, f.updates.map((u) => ctx.h('li', {}, `${when(u.at)}: ${FAULT_STATUS[u.status]}${u.severity === 'out_of_service' ? ', out of service' : ''}${u.note ? `. ${u.note}` : ''}${u.by ? ` (${u.by})` : ''}`))));
  }

  function faultItem(f) {
    const header = ctx.h('div', { className: 'fault-head' },
      ctx.h('span', { className: `pill ${f.severity === 'out_of_service' ? 'warn' : ''}`, textContent: f.severity === 'out_of_service' ? 'Out of service' : 'Minor' }),
      ctx.h('span', { className: `pill ${f.status === 'resolved' ? 'ok' : ''}`, textContent: FAULT_STATUS[f.status] }),
      ctx.h('span', { className: 'muted', textContent: `Reported ${when(f.createdAt)}${f.reportedBy ? ` by ${f.reportedBy}` : ''}${f.resolvedAt ? `, resolved ${when(f.resolvedAt)}` : ''}` }));
    const box = ctx.h('div', { className: 'fault-item' }, header, ctx.h('p', {}, f.description));
    if (f.status !== 'resolved') {
      const status = select(Object.entries(FAULT_STATUS), f.status);
      const severity = select(Object.entries(SEVERITY), f.severity);
      const note = input({ maxLength: 1000, placeholder: 'Note (for example: at the garage, parts ordered)' });
      box.append(
        ctx.h('div', { className: 'row' }, field('Status', status), field('How serious', severity)),
        field('Note', note),
        button('Save update', () => run(async () => {
          await ctx.api('PUT', `/admin/faults/${f.id}`, { status: status.value, severity: severity.value, note: optText(note.value) ?? undefined });
          await refresh();
        }, 'Fault updated')));
    } else {
      box.append(button('Reopen', () => run(async () => { await ctx.api('PUT', `/admin/faults/${f.id}`, { status: 'open', note: 'Reopened' }); await refresh(); }), 'secondary'));
    }
    box.append(faultHistory(f));
    return box;
  }

  function faultsCard(bus, faults) {
    const active = faults.filter((f) => f.status !== 'resolved');
    const done = faults.filter((f) => f.status === 'resolved');
    const severity = select(Object.entries(SEVERITY), 'minor');
    const description = ctx.h('textarea', { maxLength: 1000, rows: 3, placeholder: 'What is wrong? For example: gearbox slipping, front tyre worn, cracked windscreen' });
    const form = ctx.h('div', {}, field('How serious', severity), field('What is wrong', description),
      button('Report fault', () => run(async () => {
        if (!description.value.trim()) throw new Error('Describe the fault');
        await ctx.api('POST', `/admin/buses/${bus.id}/faults`, { severity: severity.value, description: description.value.trim() });
        await refresh();
      }, 'Fault reported')));
    return card('Faults',
      bus.outOfService ? ctx.h('p', {}, ctx.h('span', { className: 'pill warn', textContent: 'Out of service' }), ' This vehicle cannot start trips until the fault is resolved.') : ctx.h('p', { className: 'muted' }, active.length ? 'The vehicle can still run. Update the faults below as they are repaired.' : 'No open faults.'),
      ...active.map(faultItem),
      ctx.h('details', {}, ctx.h('summary', {}, 'Report a new fault'), form),
      done.length ? ctx.h('details', {}, ctx.h('summary', {}, `Resolved faults (${done.length})`), ...done.map(faultItem)) : '');
  }

  async function showQr(busId) {
    const data = await ctx.api('GET', `/admin/buses/${busId}/qr`);
    document.getElementById('qrSheet')?.remove();
    const sheet = ctx.h('div', { id: 'qrSheet', className: 'card' },
      ctx.h('div', { className: 'no-print' },
        ctx.h('h2', {}, `Seat QR codes: ${data.registration}`),
        ctx.h('p', { className: 'muted' }, 'Print this page and stick one code on each seat. Each code only identifies the vehicle and seat; the fare is always worked out by the server.'),
        button('Print', () => window.print())),
      ctx.h('div', { className: 'qr-grid' }, [doorCell(data), ...data.seats.map((s) => {
        const cell = ctx.h('div', { className: 'qr-cell' }, ctx.h('div', { className: 'seat-no' }, `Seat ${s.seatNumber}`));
        cell.append(svgNode(s.svg));
        cell.append(ctx.h('div', {}, data.registration));
        if (s.blocked) cell.append(ctx.h('div', { className: 'pill warn' }, 'Out of use'));
        cell.append(ctx.h('div', { className: 'no-print' }, button(s.blocked ? 'Put back in use' : 'Mark out of use', () => run(async () => {
          await ctx.api('PUT', `/admin/buses/${busId}/seats/${s.seatNumber}/blocked`, { blocked: !s.blocked });
          await showQr(busId);
        }), 'secondary')));
        return cell;
      })]));
    root.append(sheet);
    sheet.scrollIntoView({ block: 'start' });
  }

  const svgNode = (svg) => document.importNode(new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement, true);

  // One code for the whole bus, for the door: passengers scan it to see the seat map and choose their own seat.
  function doorCell(data) {
    const cell = ctx.h('div', { className: 'qr-cell' }, ctx.h('div', { className: 'seat-no' }, 'Door code'));
    cell.append(svgNode(data.bus.svg), ctx.h('div', {}, data.registration), ctx.h('div', { className: 'muted' }, 'Scan to choose your own seat'));
    return cell;
  }

  // ---------- staff ----------

  let staffOpen = null;
  let addStaffOpen = false;

  async function staffPage() {
    const [staff, buses] = await Promise.all([ctx.api('GET', '/admin/staff'), ctx.api('GET', '/admin/buses')]);
    const activeBuses = buses.filter((b) => b.active);
    const f = filters.staff;

    const roleLabel = { conductor: 'Conductor', driver: 'Driver', owner: 'Owner', admin: 'Admin' };
    const busChoices = [['', '(no vehicle)'], ...activeBuses.map((b) => [b.id, b.registration])];
    const placeLabel = { driver: 'main driver', standby: 'standby driver' };
    const isCrew = (u) => u.role === 'conductor' || u.role === 'driver';

    // Editing a person: their details and, for conductors and drivers, the vehicle they work on.
    const form = (u) => {
      const name = input({ maxLength: 100, required: true, value: u.fullName });
      const email = input({ type: 'email', maxLength: 200, value: u.email ?? '' });
      const phone = input({ maxLength: 30, value: u.phone ?? '' });
      const vehicle = select(busChoices, u.busId ?? '');
      const place = u.role === 'driver' ? select([['driver', 'Main driver'], ['standby', 'Standby driver']], u.busRole === 'standby' ? 'standby' : 'driver') : null;
      vehicle.disabled = !u.active;
      if (place) place.disabled = !u.active;
      const crewFields = isCrew(u) ? [
        field('Works on vehicle', vehicle), place ? field('Place on the vehicle', place) : '',
        ctx.h('p', { className: 'muted' }, u.active
          ? 'A conductor joins the conductors of this vehicle (it can have several) and leaves their previous vehicle. A driver becomes its main or standby driver, replacing whoever held that place.'
          : 'This person is deactivated, so they cannot be put on a vehicle. Reactivate them first.'),
      ] : [];
      const f2 = ctx.h('form', { className: 'staff-edit' }, field('Full name', name), ctx.h('div', { className: 'row' }, field('Email', email), field('Phone', phone)), ...crewFields,
        ctx.h('div', { className: 'inline-actions' }, ctx.h('button', { type: 'submit', textContent: 'Save' }), button('Cancel', () => { staffOpen = null; go('staff'); }, 'secondary')));
      f2.onsubmit = (e) => {
        e.preventDefault();
        run(async () => {
          await ctx.api('PUT', `/admin/staff/${u.id}`, { fullName: name.value.trim(), email: optText(email.value) ?? undefined, phone: optText(phone.value) ?? undefined });
          const moved = isCrew(u) && u.active && ((vehicle.value || '') !== String(u.busId ?? '') || (place && vehicle.value && (place.value === 'standby') !== (u.busRole === 'standby')));
          if (moved) await ctx.api('PUT', `/admin/staff/${u.id}/bus`, { busId: vehicle.value ? Number(vehicle.value) : null, standby: place ? place.value === 'standby' : undefined });
          staffOpen = null;
          await refresh();
          ctx.say('Saved', 'ok');
        });
      };
      return f2;
    };
    const passwordForm = (u) => {
      const pw = input({ type: 'password', minLength: 10, maxLength: 200, autocomplete: 'new-password', required: true });
      const f2 = ctx.h('form', { className: 'staff-edit' }, field(`New password for ${u.fullName} (at least 10 characters)`, pw),
        ctx.h('p', { className: 'muted' }, 'They are signed out everywhere and must sign in with the new password. Tell them in person, not by message.'),
        ctx.h('div', { className: 'inline-actions' }, ctx.h('button', { type: 'submit', textContent: 'Set password' }), button('Cancel', () => { staffOpen = null; go('staff'); }, 'secondary')));
      f2.onsubmit = (e) => { e.preventDefault(); run(async () => { await ctx.api('PUT', `/admin/staff/${u.id}/password`, { password: pw.value }); pw.value = ''; staffOpen = null; await refresh(); ctx.say(`Password changed for ${u.fullName}`, 'ok'); }); };
      return f2;
    };

    const listBox = ctx.h('div', { className: 'scroll staff-table' });
    const count = ctx.h('p', { className: 'muted' });
    const draw = () => {
      const shown = staff.filter((u) =>
        (f.role === 'all' || (f.role === 'owners' ? ['owner', 'admin'].includes(u.role) : u.role === f.role)) &&
        (f.status === 'all' || (f.status === 'active') === u.active) &&
        (f.vehicle === 'all' || (f.vehicle === 'assigned' ? !!u.busId : isCrew(u) && !u.busId)) &&
        matches(f.text, [u.fullName, u.email, u.phone, u.busRegistration]));
      count.textContent = shown.length === staff.length ? '' : `Showing ${shown.length} of ${staff.length}`;
      const rows = [];
      for (const u of shown) {
        const actions = isCrew(u) ? ctx.h('div', { className: 'inline-actions' },
          button('Edit', () => { staffOpen = { id: u.id, mode: 'edit' }; draw(); }, 'secondary'),
          u.role === 'conductor' ? button('Password', () => { staffOpen = { id: u.id, mode: 'password' }; draw(); }, 'secondary') : '',
          button(u.active ? 'Deactivate' : 'Reactivate', () => run(async () => { await ctx.api('PUT', `/admin/staff/${u.id}/active`, { active: !u.active }); await refresh(); }), 'secondary'),
          deleteButton(u.fullName, () => ctx.api('DELETE', `/admin/staff/${u.id}`), refresh)) : '';
        rows.push(ctx.h('tr', {},
          ctx.h('td', {}, u.fullName), ctx.h('td', {}, roleLabel[u.role] ?? u.role), ctx.h('td', {}, [u.email, u.phone].filter(Boolean).join(' / ') || '-'),
          ctx.h('td', {}, u.busRegistration ? `${u.busRegistration}${placeLabel[u.busRole] ? ` (${placeLabel[u.busRole]})` : ''}` : '-'),
          ctx.h('td', {}, ctx.h('span', { className: `pill ${u.active ? 'ok' : 'warn'}`, textContent: u.active ? 'Active' : 'Deactivated' })),
          ctx.h('td', {}, actions)));
        if (staffOpen?.id === u.id) rows.push(ctx.h('tr', {}, ctx.h('td', { colSpan: 6 }, staffOpen.mode === 'password' ? passwordForm(u) : form(u))));
      }
      if (!rows.length) rows.push(ctx.h('tr', {}, ctx.h('td', { colSpan: 6, className: 'muted' }, staff.length ? 'No one matches these filters.' : 'Nothing added yet')));
      listBox.replaceChildren(ctx.h('table', {},
        ctx.h('thead', {}, ctx.h('tr', {}, ['Name', 'Role', 'Contact', 'Vehicle', 'Status', ''].map((x) => ctx.h('th', {}, x)))),
        ctx.h('tbody', {}, rows)));
    };
    draw();

    const bar = filterBar(f, [
      { key: 'role', label: 'Role', options: [['all', 'All'], ['conductor', 'Conductors'], ['driver', 'Drivers'], ['owners', 'Owners']] },
      { key: 'status', label: 'Status', options: [['all', 'All'], ['active', 'Active'], ['inactive', 'Deactivated']] },
      { key: 'vehicle', label: 'Vehicle', options: [['all', 'All'], ['assigned', 'On a vehicle'], ['unassigned', 'Not on a vehicle']] },
    ], 'Search by name, phone, email or vehicle', draw);

    const role = select([['conductor', 'Conductor (signs in to the app)'], ['driver', 'Driver (record only)']]);
    const name = input({ maxLength: 100, required: true });
    const email = input({ type: 'email', maxLength: 200 });
    const phone = input({ maxLength: 30 });
    const pw = input({ type: 'password', minLength: 10, autocomplete: 'new-password' });
    const pwField = field('Password (at least 10 characters)', pw);
    const busPick = select([['', '(no vehicle yet)'], ...activeBuses.map((b) => [b.id, b.registration])]);
    const placePick = select([['driver', 'Main driver'], ['standby', 'Standby driver']]);
    const placeField = field('Place on the vehicle (drivers)', placePick);
    placeField.classList.toggle('hidden', role.value !== 'driver');
    role.onchange = () => { pwField.classList.toggle('hidden', role.value === 'driver'); placeField.classList.toggle('hidden', role.value !== 'driver'); };
    const add = ctx.h('form', { className: `card${addStaffOpen ? '' : ' hidden'}` }, ctx.h('h2', {}, 'Add staff'),
      ctx.h('p', { className: 'muted' }, 'Conductors sign in with their email or phone and password. Share the password in person, not by message.'),
      field('Role', role), field('Full name', name), ctx.h('div', { className: 'row' }, field('Email', email), field('Phone', phone)), pwField, field('Works on vehicle', busPick), placeField,
      ctx.h('div', { className: 'inline-actions' }, ctx.h('button', { type: 'submit', textContent: 'Add staff member' }), button('Cancel', () => { addStaffOpen = false; add.classList.add('hidden'); }, 'secondary')));
    add.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        const created = await ctx.api('POST', '/admin/staff', {
          role: role.value, fullName: name.value.trim(), email: optText(email.value) ?? undefined, phone: optText(phone.value) ?? undefined,
          password: role.value === 'conductor' ? pw.value : undefined,
        });
        if (busPick.value) await ctx.api('PUT', `/admin/staff/${created.id}/bus`, { busId: Number(busPick.value), standby: role.value === 'driver' ? placePick.value === 'standby' : undefined });
        addStaffOpen = false;
        await refresh();
      }, 'Staff member added');
    };

    return [
      head(`Staff (${staff.length})`, button('Add staff', () => { addStaffOpen = true; add.classList.remove('hidden'); name.focus(); })),
      add,
      ctx.h('div', { className: 'card' }, bar, count, listBox,
        ctx.h('p', { className: 'muted' }, 'Use Edit to change someone\'s details or the vehicle they work on. A deactivated person is taken off their vehicle and signed out. Only people with no trips, tickets or payments on record can be deleted.')),
    ];
  }

  // ---------- stops ----------

  async function stopsPage() {
    const stops = await ctx.api('GET', '/admin/stops');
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
        await refresh();
      }, 'Stop added');
    };
    const sf = filters.stops;
    const stopsBox = ctx.h('div', {});
    const stopsCount = ctx.h('p', { className: 'muted' });
    const drawStops = () => {
      const shown = stops.filter((x) => matches(sf.text, [x.name]));
      stopsCount.textContent = shown.length === stops.length ? '' : `Showing ${shown.length} of ${stops.length}`;
      stopsBox.replaceChildren(table(['Name', 'Latitude', 'Longitude', ''], shown.map((x) => [x.name, x.latitude ?? '-', x.longitude ?? '-', deleteButton(`stop ${x.name}`, () => ctx.api('DELETE', `/admin/stops/${x.id}`), refresh)])));
    };
    drawStops();
    return [card('Stops', filterBar(sf, [], 'Search stops', drawStops), stopsCount, stopsBox,
      ctx.h('h3', {}, 'Add a stop'), form)];
  }

  // ---------- routes ----------

  async function routesPage() {
    const [routes, stops] = await Promise.all([ctx.api('GET', '/admin/routes'), ctx.api('GET', '/admin/stops')]);
    const name = input({ maxLength: 100, required: true });
    const rows = ctx.h('div', {});
    const addRow = () => {
      const sel = select([['', 'Choose a stop...'], ...stops.map((s) => [s.id, s.name])]);
      const dist = input({ type: 'number', min: 0, step: 'any', placeholder: 'km from the first stop', value: rows.children.length === 0 ? '0' : '' });
      rows.append(ctx.h('div', { className: 'stop-row' }, sel, dist));
    };
    addRow(); addRow();
    const form = ctx.h('form', {}, field('Route name', name),
      ctx.h('p', { className: 'muted' }, 'List the stops in order along the first direction of travel, with the distance in km from the first stop. Vehicles travelling the other way use the same list in reverse.'),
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
        await go('fares');
        ctx.say('Route created. Now set its fares.', 'ok');
      });
    };
    const rf = filters.routes;
    const routeBox = ctx.h('div', {});
    const routeCount = ctx.h('p', { className: 'muted' });
    const drawRoutes = () => {
      const shown = routes.filter((r) => (rf.status === 'all' || (rf.status === 'active') === r.active) && matches(rf.text, [r.name, ...r.stops.map((x) => x.name)]));
      routeCount.textContent = shown.length === routes.length ? '' : `Showing ${shown.length} of ${routes.length}`;
      routeBox.replaceChildren(table(['Route', 'Stops in order', ''], shown.map((r) => [
        ctx.h('span', {}, r.name, r.active ? '' : ctx.h('span', { className: 'pill warn', textContent: 'Deactivated' })),
        r.stops.map((s) => `${s.name} (${(s.distanceFromStartM / 1000).toFixed(1)} km)`).join(' > '),
        ctx.h('div', { className: 'inline-actions' },
          button(r.active ? 'Deactivate' : 'Reactivate', () => run(async () => { await ctx.api('PUT', `/admin/routes/${r.id}/active`, { active: !r.active }); await refresh(); }), 'secondary'),
          deleteButton(`route ${r.name}`, () => ctx.api('DELETE', `/admin/routes/${r.id}`), refresh)),
      ])));
    };
    drawRoutes();
    return [card('Routes', filterBar(rf, [{ key: 'status', label: 'Status', options: [['all', 'All'], ['active', 'In service'], ['inactive', 'Deactivated']] }], 'Search by route or stop name', drawRoutes), routeCount, routeBox,
      ctx.h('h3', {}, 'Add a route'), stops.length < 2 ? ctx.h('p', { className: 'muted' }, 'Add at least two stops first.') : form)];
  }

  // ---------- fares ----------

  // The fare in force for a pair of stops, taken from its rules (newest start that has begun and not ended).
  function inForce(fares, a, b) {
    const now = Date.now();
    const pair = fares.filter((f) => (f.stopAId === a && f.stopBId === b) || (f.stopAId === b && f.stopBId === a));
    return pair.filter((f) => new Date(f.effectiveFrom) <= now && (!f.effectiveTo || new Date(f.effectiveTo) > now))
      .sort((x, y) => new Date(y.effectiveFrom) - new Date(x.effectiveFrom))[0] ?? null;
  }

  // Corrects the amount of a fare nobody has paid yet. The server refuses once tickets were sold at it.
  function fixButton(route, f) {
    const box = ctx.h('span', { className: 'confirm-delete' });
    const idle = () => box.replaceChildren(button('Fix amount', ask, 'secondary'));
    function ask() {
      const amount = input({ type: 'number', min: 0, step: '0.01', value: (f.amountCents / 100).toFixed(2), className: 'fare-input' });
      box.replaceChildren(amount,
        button('Save', async () => {
          try {
            await ctx.api('PUT', `/admin/routes/${route.id}/fares/${f.id}`, { amountCents: cents(amount.value) });
            await refresh();
            ctx.say('Fare corrected', 'ok');
          } catch (err) { ctx.say(err.message, 'err'); idle(); }
        }),
        button('Cancel', idle, 'secondary'));
    }
    idle();
    return box;
  }

  async function faresPage() {
    const routes = await ctx.api('GET', '/admin/routes');
    if (!routes.length) return [card('Fares', ctx.h('p', { className: 'muted' }, 'Create a route first.'))];
    if (!routes.some((r) => r.id === routeForFares)) routeForFares = routes[0].id;
    const route = routes.find((r) => r.id === routeForFares);
    const fares = await ctx.api('GET', `/admin/routes/${route.id}/fares`);

    const picker = select(routes.map((r) => [r.id, r.name]), route.id);
    picker.onchange = () => { routeForFares = Number(picker.value); refresh(); };

    // The fare table: one box per pair of stops, in route order. Change any boxes and save them all together.
    const stops = route.stops;
    const originals = new Map();
    const boxes = new Map();
    const status = ctx.h('span', { className: 'muted' });
    const grid = ctx.h('table', { className: 'fare-matrix' });
    const head = ctx.h('tr', {}, ctx.h('th', {}, 'From \\ To'), ...stops.slice(1).map((s) => ctx.h('th', {}, s.name)));
    const body = stops.slice(0, -1).map((from, i) => ctx.h('tr', {}, ctx.h('th', {}, from.name), ...stops.slice(1).map((to, j) => {
      if (j + 1 <= i) return ctx.h('td', { className: 'none' });
      const f = inForce(fares, from.stopId, to.stopId);
      const key = `${from.stopId}-${to.stopId}`;
      const start = f ? (f.amountCents / 100).toFixed(2) : '';
      const box = input({ type: 'number', min: 0, step: '0.01', value: start, className: 'fare-input', placeholder: '-' });
      box.setAttribute('aria-label', `Fare from ${from.name} to ${to.name}`);
      box.oninput = () => { box.classList.toggle('changed', box.value !== start); changed(); };
      originals.set(key, start);
      boxes.set(key, { box, from, to });
      return ctx.h('td', {}, box);
    })));
    grid.replaceChildren(ctx.h('thead', {}, head), ctx.h('tbody', {}, body));
    const changed = () => {
      const n = [...boxes.entries()].filter(([k, b]) => b.box.value !== originals.get(k)).length;
      status.textContent = n ? `${n} changed` : '';
      save.disabled = !n;
    };
    const starts = input({ type: 'datetime-local' });
    const save = button('Save changed fares', () => run(async () => {
      const list = [];
      for (const [key, { box, from, to }] of boxes) {
        if (box.value === originals.get(key)) continue;
        if (box.value === '') throw new Error(`The fare from ${from.name} to ${to.name} was cleared. To remove a fare use Delete in the list below.`);
        list.push({ stopAId: from.stopId, stopBId: to.stopId, amountCents: cents(box.value) });
      }
      if (!list.length) return;
      await ctx.api('POST', `/admin/routes/${route.id}/fares/bulk`, { fares: list, effectiveFrom: starts.value ? new Date(starts.value).toISOString() : undefined });
      await refresh();
      ctx.say(`${list.length} fare${list.length === 1 ? '' : 's'} saved`, 'ok');
    }));
    save.disabled = true;

    const day = (iso) => (iso ? new Date(iso).toLocaleString() : '-');
    return [
      card('Fares', field('Route', picker),
        ctx.h('p', { className: 'muted' }, 'Type the fare in emalangeni for each pair of stops. A fare works in both directions. Changing a fare keeps the old one as history. Check fares against the approved tariff before using them.'),
        ctx.h('div', { className: 'scroll' }, grid),
        field('New fares start (leave empty for now)', starts),
        ctx.h('div', { className: 'inline-actions' }, save, status)),
      card('Fare history', table(['Between', 'Fare', 'Starts', 'Ends', ''], fares.map((f) => [`${f.stopA} and ${f.stopB}`, ctx.money(f.amountCents), day(f.effectiveFrom), f.effectiveTo ? day(f.effectiveTo) : 'In force',
        ctx.h('div', { className: 'inline-actions' }, fixButton(route, f),
          deleteButton(`the ${ctx.money(f.amountCents)} fare for ${f.stopA} and ${f.stopB}`, () => ctx.api('DELETE', `/admin/routes/${route.id}/fares/${f.id}`), refresh))])),
      ctx.h('p', { className: 'muted' }, 'Fix amount and Delete only work on fares nobody has paid. Once tickets were sold at a fare it stays as history; set a new fare instead. Deleting the newest fare for two stops puts the one before it back in force.'))];
  }

  // ---------- company and my account ----------

  async function companyPage() {
    const [co, me] = await Promise.all([ctx.api('GET', '/admin/company'), ctx.api('GET', '/admin/me')]);
    const owners = me.role === 'owner' ? await ctx.api('GET', '/admin/owners') : null;

    const name = input({ maxLength: 100, required: true, value: co.name });
    const permit = input({ maxLength: 60, value: co.permitNumber ?? '' });
    const address = input({ maxLength: 300, value: co.address ?? '' });
    const phone = input({ maxLength: 30, value: co.contactPhone ?? '' });
    const email = input({ type: 'email', maxLength: 200, value: co.contactEmail ?? '' });
    const companyForm = ctx.h('form', {}, field('Company name', name), field('Operating permit number', permit), field('Address', address),
      ctx.h('div', { className: 'row' }, field('Contact phone', phone), field('Contact email', email)),
      ctx.h('button', { type: 'submit', textContent: 'Save company details' }));
    companyForm.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        await ctx.api('PUT', '/admin/company', { name: name.value.trim(), permitNumber: optText(permit.value) ?? undefined, address: optText(address.value) ?? undefined, contactPhone: optText(phone.value) ?? undefined, contactEmail: optText(email.value) ?? undefined });
        await refresh();
        ctx.say('Company details saved', 'ok');
      });
    };

    const myName = input({ maxLength: 100, required: true, value: me.fullName });
    const myEmail = input({ type: 'email', maxLength: 200, value: me.email ?? '' });
    const myPhone = input({ maxLength: 30, value: me.phone ?? '' });
    const meForm = ctx.h('form', {}, field('Your full name', myName), ctx.h('div', { className: 'row' }, field('Email (you sign in with it)', myEmail), field('Phone', myPhone)),
      ctx.h('button', { type: 'submit', textContent: 'Save my details' }));
    meForm.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        await ctx.api('PUT', '/admin/me', { fullName: myName.value.trim(), email: optText(myEmail.value) ?? undefined, phone: optText(myPhone.value) ?? undefined });
        await refresh();
        ctx.say('Your details are saved', 'ok');
      });
    };

    const current = input({ type: 'password', autocomplete: 'current-password', maxLength: 200 });
    const next = input({ type: 'password', autocomplete: 'new-password', minLength: 10, maxLength: 200 });
    const again = input({ type: 'password', autocomplete: 'new-password', minLength: 10, maxLength: 200 });
    const pwForm = ctx.h('form', {}, field('Current password', current), field('New password (at least 10 characters)', next), field('Repeat the new password', again),
      ctx.h('p', { className: 'muted' }, 'Other devices where you are signed in are signed out.'),
      ctx.h('button', { type: 'submit', textContent: 'Change password' }));
    pwForm.onsubmit = (e) => {
      e.preventDefault();
      run(async () => {
        if (next.value !== again.value) throw new Error('The two new passwords are not the same');
        await ctx.api('PUT', '/admin/me/password', { currentPassword: current.value, newPassword: next.value });
        current.value = ''; next.value = ''; again.value = '';
      }, 'Password changed');
    };

    // Co-owners: other people who can do everything the owner can.
    let ownersCard = '';
    if (owners) {
      const name = input({ maxLength: 100, required: true });
      const email = input({ type: 'email', maxLength: 200, required: true });
      const phone = input({ maxLength: 30 });
      const pw = input({ type: 'password', minLength: 10, maxLength: 200, autocomplete: 'new-password', required: true });
      const form = ctx.h('form', {}, ctx.h('h3', {}, 'Add a co-owner'),
        ctx.h('p', { className: 'muted' }, 'A co-owner can do everything you can: see all payments, change fares and staff, and add or deactivate other owners. Only add people you trust, and give them the password in person, not by message.'),
        field('Full name', name), ctx.h('div', { className: 'row' }, field('Email (they sign in with it)', email), field('Phone', phone)),
        field('Password (at least 10 characters)', pw), ctx.h('button', { type: 'submit', textContent: 'Add co-owner' }));
      form.onsubmit = (e) => {
        e.preventDefault();
        run(async () => {
          await ctx.api('POST', '/admin/owners', { fullName: name.value.trim(), email: email.value.trim(), phone: optText(phone.value) ?? undefined, password: pw.value });
          pw.value = '';
          await refresh();
          ctx.say('Co-owner added', 'ok');
        });
      };
      const rows = owners.map((o) => [
        ctx.h('span', {}, o.fullName, o.id === me.id ? ctx.h('span', { className: 'pill', textContent: 'You' }) : ''),
        [o.email, o.phone].filter(Boolean).join(' / ') || '-',
        ctx.h('span', { className: `pill ${o.active ? 'ok' : 'warn'}`, textContent: o.active ? 'Active' : 'Deactivated' }),
        o.id === me.id ? '' : button(o.active ? 'Deactivate' : 'Reactivate', () => run(async () => { await ctx.api('PUT', `/admin/owners/${o.id}/active`, { active: !o.active }); await refresh(); }), 'secondary'),
      ]);
      ownersCard = card('Owners', table(['Name', 'Contact', 'Status', ''], rows),
        ctx.h('p', { className: 'muted' }, 'You cannot deactivate yourself; ask another owner. A deactivated owner is signed out at once. If an owner forgets their password, the platform operator can reset it.'), form);
    }

    return [
      head('Company', ctx.h('span', { className: `pill ${co.status === 'active' ? 'ok' : 'warn'}`, textContent: co.status === 'active' ? 'Active' : co.status })),
      ctx.h('p', { className: 'muted' }, 'Your company is separate from every other company on iTicket: only you and your staff can see your vehicles, routes, fares, tickets and payments.'),
      ctx.h('div', { className: 'two-col' }, card('Company details', companyForm), card('Your details', meForm)),
      ownersCard,
      card('Change your password', pwForm),
    ];
  }

  const PAGES = {
    buses: () => (busView.name === 'new' ? busNew() : busView.name === 'bus' ? busPage(busView.id) : busesList()),
    staff: staffPage,
    stops: stopsPage,
    routes: routesPage,
    fares: faresPage,
    company: companyPage,
  };

  return {
    show(context, element) {
      ctx = context;
      root = element;
      nav = ctx.h('nav', { className: 'subtabs no-print' });
      nav.setAttribute('aria-label', 'Setup sections');
      body = ctx.h('div', { id: 'setupBody' });
      root.replaceChildren(nav, body);
      busView = { name: 'list' };
      return go(section);
    },
  };
})();
