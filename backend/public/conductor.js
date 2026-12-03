import { quoteFare, freeSeatIds, computeChange } from '/shared/fare.js';

const KEY = 'iticket.conductor';
const $ = (id) => document.getElementById(id);
const money = (c) => `E${(c / 100).toFixed(2)}`;
const uuid = () => crypto.randomUUID();

let state = load();
let syncing = false;
let alerts = [];
let addSeat; // undefined = form closed, null = standing, object = seat
let openCollect = null;
let startOptions = null;

function load() {
  try { return JSON.parse(localStorage.getItem(KEY)) ?? {}; } catch { return {}; }
}
function save() { localStorage.setItem(KEY, JSON.stringify(state)); }

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el[k] = v;
  }
  el.append(...kids.flat().filter((x) => x != null));
  return el;
}

function say(text, kind = '') {
  const m = $('msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
  m.classList.toggle('hidden', !text);
}

class Offline extends Error {}
class Rejected extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { 'content-type': 'application/json', ...(state.token ? { authorization: `Bearer ${state.token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch { throw new Offline('No connection'); }
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (res.status === 401 && path !== '/auth/login') {
    state.token = null;
    save();
    render();
    throw new Rejected(401, 'BAD_TOKEN', 'Session expired. Sign in again to continue; your saved work is kept.');
  }
  if (!res.ok) {
    if (res.status >= 500 || res.status === 429) throw new Offline(json?.message ?? 'Server busy');
    throw new Rejected(res.status, json?.error, json?.message ?? 'Request refused');
  }
  return json;
}

// Fare rules arrive as ISO strings; the shared fare engine compares Dates.
function pack() {
  const p = state.trip.pack;
  return { ...p, fareRules: p.fareRules.map((r) => ({ ...r, effectiveFrom: new Date(r.effectiveFrom), effectiveTo: r.effectiveTo ? new Date(r.effectiveTo) : null })) };
}
const stopName = (id) => state.trip.pack.stops.find((s) => s.stopId === id)?.name ?? '?';
const posOf = (id) => state.trip.pack.stops.findIndex((s) => s.stopId === id);
const dueOf = (t) => Math.max(t.fareCents - t.paidCents, 0);

function fromServer(t) {
  return {
    key: `s${t.id}`, id: t.id, ticketNo: t.ticketNo, seatId: t.seatId, seatNumber: t.seatNumber,
    boardStopId: t.boardStopId, alightStopId: t.alightStopId, boardPos: posOf(t.boardStopId), alightPos: posOf(t.alightStopId),
    name: t.passengerName, fareCents: t.fareCents, paidCents: t.paidCents, status: t.status, source: t.source,
  };
}

async function openTrip(tripId) {
  const [p, d] = await Promise.all([api('GET', `/trips/${tripId}/pack`), api('GET', `/trips/${tripId}/dashboard`)]);
  state.trip = { id: tripId, pack: p, tickets: [], queue: [], rejected: [], gps: [] };
  state.trip.tickets = d.tickets.map(fromServer);
  save();
  startGps();
}

function enqueue(op) {
  state.trip.queue.push(op);
  save();
  render();
  sync();
}

function addTicket({ seatId, seatNumber, boardStopId, alightStopId, name }) {
  const p = pack();
  const q = quoteFare({ stops: p.stops, direction: p.trip.direction, fareRules: p.fareRules, boardStopId, alightStopId, at: new Date() });
  const live = state.trip.tickets.filter((t) => t.status !== 'cancelled');
  if (seatId != null) {
    if (freeSeatIds({ seatIds: [seatId], tickets: live, boardPos: q.boardPos, alightPos: q.alightPos }).length === 0) {
      throw new Error('That seat is taken for part of this journey');
    }
  } else {
    const standing = live.filter((t) => t.seatId == null && t.boardPos < q.alightPos && q.boardPos < t.alightPos).length;
    if (standing >= p.trip.standingCapacity) throw new Error('No standing room for this journey');
  }
  const key = uuid();
  state.trip.tickets.push({
    key, id: null, ticketNo: null, seatId, seatNumber, boardStopId, alightStopId, boardPos: q.boardPos, alightPos: q.alightPos,
    name: name || null, fareCents: q.amountCents, paidCents: 0, status: 'issued', source: 'conductor',
  });
  enqueue({ type: 'ticket', key, body: { seatId, boardStopId, alightStopId, passengerName: name || undefined, clientTicketId: key } });
}

function collect(t, tenderedCents) {
  const c = computeChange({ dueCents: dueOf(t), tenderedCents });
  t.paidCents += c.amountCents;
  enqueue({ type: 'payment', key: t.key, body: { method: 'cash', tenderedCents, clientPaymentId: uuid() } });
  return c;
}

function markAlighted(t) {
  t.status = 'completed';
  enqueue({ type: 'alight', key: t.key });
}

function cancelTicket(t) {
  t.status = 'cancelled';
  enqueue({ type: 'cancel', key: t.key });
}

const OP_PATH = {
  ticket: () => ['POST', `/trips/${state.trip.id}/tickets`],
  payment: (id) => ['POST', `/tickets/${id}/payments`],
  alight: (id) => ['POST', `/tickets/${id}/alight`],
  cancel: (id) => ['POST', `/tickets/${id}/cancel`],
  incident: () => ['POST', `/trips/${state.trip.id}/incidents`],
  found: () => ['POST', `/trips/${state.trip.id}/found-items`],
};

async function sync() {
  if (syncing || !state.token || !state.trip) return;
  syncing = true;
  try {
    const trip = state.trip;
    while (trip.queue.length) {
      const op = trip.queue[0];
      const t = trip.tickets.find((x) => x.key === op.key);
      // Incident reports and found items are not tied to a ticket.
      const standalone = op.type === 'incident' || op.type === 'found';
      if (!standalone && op.type !== 'ticket' && !t?.id) {
        trip.rejected.push({ text: `${op.type} for a ticket that was not accepted was dropped`, at: Date.now() });
        trip.queue.shift();
        continue;
      }
      const [method, path] = OP_PATH[op.type](t?.id);
      try {
        const res = await api(method, path, op.body);
        if (op.type === 'ticket') Object.assign(t, fromServer(res), { key: t.key });
        else if (op.type === 'payment') t.paidCents = res.ticket.paidCents;
      } catch (err) {
        if (!(err instanceof Rejected) || err.status === 401) throw err;
        const label = standalone ? (op.type === 'incident' ? 'Incident report' : 'Found item')
          : t ? `${t.seatNumber ? `Seat ${t.seatNumber}` : 'Standing'} ${stopName(t.boardStopId)} to ${stopName(t.alightStopId)}` : op.type;
        trip.rejected.push({ text: `${label}: ${err.message}`, at: Date.now() });
        if (op.type === 'ticket' && t) t.status = 'cancelled';
      }
      trip.queue.shift();
      save();
      render();
    }
    await flushGps();
    await refreshFromServer();
    await refreshAlerts();
    await loadPayments();
    state.lastSync = Date.now();
    save();
  } catch (err) {
    if (err instanceof Rejected) say(err.message, 'err');
  } finally {
    syncing = false;
    render();
  }
}

async function refreshFromServer() {
  const trip = state.trip;
  const d = await api('GET', `/trips/${trip.id}/dashboard`);
  if (trip.queue.length === 0 && state.trip === trip) {
    trip.tickets = d.tickets.map(fromServer);
    save();
  }
}

async function refreshAlerts() {
  try { alerts = (await api('GET', `/trips/${state.trip.id}/alerts`)).alerts; } catch (err) { if (!(err instanceof Rejected)) throw err; alerts = []; }
}

let watchId;
function startGps() {
  if (watchId != null || !('geolocation' in navigator)) return;
  let last = 0;
  watchId = navigator.geolocation.watchPosition((pos) => {
    if (!state.trip || Date.now() - last < 20000) return;
    last = Date.now();
    state.trip.gps.push({
      recordedAt: new Date(pos.timestamp).toISOString(), latitude: pos.coords.latitude, longitude: pos.coords.longitude,
      speedKmh: pos.coords.speed != null ? Math.max(0, pos.coords.speed * 3.6) : undefined,
    });
    state.lastPos = { latitude: pos.coords.latitude, longitude: pos.coords.longitude, at: Date.now() };
    state.trip.gps = state.trip.gps.slice(-1000);
    save();
  }, () => {}, { enableHighAccuracy: true, maximumAge: 10000 });
}
function stopGps() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = undefined;
}

async function flushGps() {
  const trip = state.trip;
  while (trip.gps.length) {
    const batch = trip.gps.slice(0, 200);
    try { await api('POST', `/trips/${trip.id}/locations`, { points: batch }); } catch (err) {
      if (err instanceof Rejected && err.status !== 401) { trip.gps = trip.gps.slice(batch.length); save(); continue; }
      throw err;
    }
    trip.gps = trip.gps.slice(batch.length);
    save();
  }
}

// ---------- rendering ----------

function options(select, items, placeholder) {
  select.replaceChildren(...(placeholder ? [new Option(placeholder, '')] : []), ...items.map(([v, l]) => new Option(l, v)));
}

function render() {
  const signedIn = !!state.token;
  const tripOpen = !!state.trip;
  $('loginForm').classList.toggle('hidden', signedIn);
  $('startForm').classList.toggle('hidden', !(signedIn && !tripOpen));
  $('trip').classList.toggle('hidden', !tripOpen);
  $('logoutBtn').classList.toggle('hidden', !signedIn);
  $('syncBtn').classList.toggle('hidden', !tripOpen);
  $('who').textContent = state.user ? state.user.fullName : 'iTicket';

  const pending = tripOpen ? state.trip.queue.length : 0;
  const net = $('net');
  net.textContent = !navigator.onLine ? (pending ? `Offline, ${pending} to sync` : 'Offline') : pending ? `${pending} to sync` : 'Synced';
  net.className = `pill ${!navigator.onLine || pending ? 'warn' : 'ok'}`;
  if (!tripOpen) return;

  const live = state.trip.tickets.filter((t) => t.status !== 'cancelled');
  const onBoard = live.filter((t) => t.status === 'issued');
  const seatBy = new Map(onBoard.filter((t) => t.seatId != null).map((t) => [t.seatId, t]));
  const expected = live.reduce((n, t) => n + t.fareCents, 0);
  const collected = live.reduce((n, t) => n + Math.min(t.paidCents, t.fareCents), 0);
  const seats = state.trip.pack.seats;
  $('summary').replaceChildren(
    h('h2', {}, `Bus ${state.trip.pack.trip.registration}`),
    h('p', { class: 'muted' }, `Seats: ${seatBy.size} taken, ${seats.filter((s) => !s.blocked).length - seatBy.size} free. Passengers: ${live.length}, paid ${live.filter((t) => t.paidCents >= t.fareCents).length}.`),
    h('p', {}, `Expected ${money(expected)} | Collected ${money(collected)} | Owing `, h('strong', {}, money(expected - collected))),
  );

  // Buses with a row/column layout are drawn like the real bus (aisle included); older buses fall back to a plain grid.
  const laidOut = seats.every((s) => s.row != null && s.col != null);
  $('seats').className = laidOut ? 'seatmap' : 'grid';
  $('seats').style.gridTemplateColumns = laidOut ? `repeat(${state.trip.pack.trip.layoutColumns ?? 4}, 1fr)` : '';
  $('seats').replaceChildren(...seats.map((s) => {
    const t = seatBy.get(s.id);
    const cls = ['seat', s.blocked && 'blocked', t && (t.paidCents >= t.fareCents ? 'paid' : 'taken'), addSeat?.id === s.id && 'sel'].filter(Boolean).join(' ');
    const btn = h('button', { type: 'button', class: cls, disabled: s.blocked, onclick: () => openAdd(s) }, String(s.seatNumber), h('br'), t ? stopName(t.alightStopId) : '');
    if (laidOut) { btn.style.gridRow = String(s.row); btn.style.gridColumn = String(s.col); }
    return btn;
  }));

  $('alerts').replaceChildren(...alerts.map((a) => h('div', { class: 'msg' },
    h('strong', {}, `Approaching ${a.stop.name} (${(a.stop.distanceM / 1000).toFixed(1)} km)`),
    ...a.passengers.map((p) => {
      const t = state.trip.tickets.find((x) => x.id === p.ticketId);
      return h('div', { class: 'row' }, h('span', {}, `${p.seatNumber ? `Seat ${p.seatNumber}` : 'Standing'}${p.passengerName ? ` ${p.passengerName}` : ''}`),
        t && t.status === 'issued' ? h('button', { type: 'button', class: 'secondary', onclick: () => markAlighted(t) }, 'Got off') : h('span', { class: 'muted' }, 'Done'));
    }))));

  $('rejected').replaceChildren(...state.trip.rejected.map((r, i) => h('div', { class: 'msg err' }, `Not saved: ${r.text} `,
    h('button', { type: 'button', class: 'secondary', onclick: () => { state.trip.rejected.splice(i, 1); save(); render(); } }, 'Dismiss'))));

  $('tickets').replaceChildren(...(onBoard.length ? onBoard.map(ticketRow) : [h('p', { class: 'muted' }, 'Nobody on board yet.')]));
  renderPayments();
  renderReportPending();
}

// Mobile money: ask the passenger's phone for approval, then wait for the provider's answer. Needs a connection.
let openMomo = null;
const momo = {};

async function requestMomo(t) {
  const m = (momo[t.key] ??= {});
  const phone = (m.phone ?? '').trim();
  if (!/^[\d\s+()-]{8,20}$/.test(phone)) { m.msg = "Enter the passenger's mobile number."; render(); return; }
  m.id ??= uuid();
  m.busy = true;
  m.msg = 'Request sent. Waiting for the passenger to approve on their phone...';
  render();
  try {
    let r = await api('POST', `/tickets/${t.id}/payment-requests`, { msisdn: phone, clientRequestId: m.id });
    for (let i = 0; i < 40 && r.status === 'pending'; i++) {
      await new Promise((ok) => setTimeout(ok, 3000));
      r = await api('GET', `/payment-requests/${r.id}`);
    }
    if (r.status === 'succeeded') {
      delete momo[t.key];
      openMomo = null;
      say('Paid by mobile money', 'ok');
      await sync();
    } else if (r.status === 'needs_review') {
      m.msg = 'Money was received but needs checking by the owner. Do not take cash again.';
    } else if (r.status === 'pending' || r.status === 'expired') {
      m.msg = 'No answer from the passenger yet. You can ask again or take cash.';
      if (r.status === 'expired') delete m.id;
    } else {
      m.msg = `Not paid: ${r.failureReason ?? r.status}`;
      delete m.id;
    }
  } catch (err) {
    m.msg = err instanceof Offline ? 'Mobile money needs a connection. Take cash or try again.' : err.message;
  } finally {
    m.busy = false;
    render();
  }
}

function ticketRow(t) {
  const due = dueOf(t);
  const row = h('div', { class: 'card' },
    h('strong', {}, `${t.seatNumber ? `Seat ${t.seatNumber}` : 'Standing'}${t.name ? ` ${t.name}` : ''}`),
    h('div', { class: 'muted' }, `${stopName(t.boardStopId)} to ${stopName(t.alightStopId)}${t.ticketNo ? ` | ${t.ticketNo}` : ' | not synced'}`),
    h('div', {}, `${money(t.fareCents)} `, h('span', { class: `pill ${due ? 'warn' : 'ok'}` }, due ? `Owing ${money(due)}` : 'Paid')),
  );
  if (openCollect === t.key && due) {
    const input = h('input', { type: 'number', inputMode: 'decimal', min: '0', step: '0.01', value: (due / 100).toFixed(2) });
    const change = h('div', { class: 'fare' });
    const go = h('button', { type: 'button' }, 'Record payment');
    const update = () => {
      const cents = Math.round(Number(input.value) * 100);
      go.disabled = !(cents >= due);
      change.textContent = cents >= due ? `Change ${money(cents - due)}` : 'Amount is less than the fare';
    };
    input.addEventListener('input', update);
    go.addEventListener('click', () => {
      const c = collect(t, Math.round(Number(input.value) * 100));
      openCollect = null;
      render();
      say(c.changeCents ? `Give change: ${money(c.changeCents)}` : 'Paid, no change due', 'ok');
    });
    row.append(h('label', {}, 'Cash received (E)'), input, change, h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'secondary', onclick: () => { openCollect = null; render(); } }, 'Back')));
    queueMicrotask(update);
  } else if (openMomo === t.key && due) {
    const m = (momo[t.key] ??= {});
    const phone = h('input', { type: 'tel', inputMode: 'tel', placeholder: 'for example 7612 3456', value: m.phone ?? '', disabled: !!m.busy });
    phone.addEventListener('input', () => { m.phone = phone.value; });
    row.append(
      h('label', {}, `Passenger's mobile number (they will be asked to approve ${money(due)})`), phone,
      m.msg ? h('p', { class: 'muted' }, m.msg) : null,
      h('div', { class: 'row' },
        h('button', { type: 'button', disabled: !!m.busy, onclick: () => requestMomo(t) }, m.busy ? 'Waiting...' : 'Send request'),
        h('button', { type: 'button', class: 'secondary', onclick: () => { openMomo = null; render(); } }, 'Back')));
  } else {
    row.append(h('div', { class: 'row' },
      due ? h('button', { type: 'button', onclick: () => { openCollect = t.key; render(); } }, 'Collect') : null,
      due && state.mobileMoney && t.id ? h('button', { type: 'button', class: 'secondary', onclick: () => { openMomo = t.key; render(); } }, 'Mobile money') : null,
      h('button', { type: 'button', class: 'secondary', onclick: () => markAlighted(t) }, 'Got off'),
      !t.paidCents ? h('button', { type: 'button', class: 'secondary', onclick: () => cancelTicket(t) }, 'Cancel') : null));
  }
  return row;
}

function openAdd(seat) {
  addSeat = seat;
  const stops = state.trip.pack.stops.map((s) => [s.stopId, s.name]);
  options($('aBoard'), stops, 'Choose...');
  options($('aAlight'), stops, 'Choose...');
  $('aName').value = '';
  $('aFare').textContent = '';
  $('aIssue').disabled = true;
  $('addTitle').textContent = seat ? `Seat ${seat.seatNumber}` : 'Standing passenger';
  $('addForm').classList.remove('hidden');
  $('addForm').scrollIntoView({ block: 'nearest' });
  render();
}

function previewFare() {
  const board = Number($('aBoard').value);
  const alight = Number($('aAlight').value);
  $('aIssue').disabled = true;
  $('aFare').textContent = '';
  if (!board || !alight) return;
  try {
    const p = pack();
    const q = quoteFare({ stops: p.stops, direction: p.trip.direction, fareRules: p.fareRules, boardStopId: board, alightStopId: alight, at: new Date() });
    $('aFare').textContent = money(q.amountCents);
    $('aIssue').disabled = false;
    say('');
  } catch (e) { say(e.message, 'err'); }
}

// ---------- wiring ----------

$('aBoard').addEventListener('change', previewFare);
$('aAlight').addEventListener('change', previewFare);
$('aCancel').addEventListener('click', () => { addSeat = undefined; $('addForm').classList.add('hidden'); render(); });
$('standingBtn').addEventListener('click', () => openAdd(null));
$('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  try {
    addTicket({
      seatId: addSeat ? addSeat.id : null, seatNumber: addSeat ? addSeat.seatNumber : null,
      boardStopId: Number($('aBoard').value), alightStopId: Number($('aAlight').value), name: $('aName').value.trim(),
    });
    addSeat = undefined;
    $('addForm').classList.add('hidden');
    say('Ticket issued', 'ok');
  } catch (err) { say(err.message, 'err'); }
});

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('POST', '/auth/login', { login: $('login').value.trim(), password: $('password').value });
    $('password').value = '';
    state.token = r.token;
    state.user = r.user;
    save();
    say('');
    await afterLogin();
  } catch (err) { say(err instanceof Offline ? 'No connection. Sign in needs internet.' : err.message, 'err'); }
});

// Whether mobile money is switched on can change on the server, so it is re-read at sign-in and start-up,
// including when a trip is already open on this phone.
async function refreshFlags() {
  try {
    state.mobileMoney = !!(await api('GET', '/setup-options')).mobileMoney;
    save();
    render();
  } catch { /* offline: keep the last known value */ }
}

async function afterLogin() {
  render();
  if (state.trip) { refreshFlags(); sync(); return; }
  const o = await api('GET', '/setup-options');
  if (o.activeTripId) { await openTrip(o.activeTripId); state.mobileMoney = !!o.mobileMoney; save(); render(); sync(); return; }
  startOptions = o;
  options($('bus'), o.buses.map((b) => [b.id, b.label ?? b.registration]));
  options($('route'), o.routes.map((r) => [r.id, r.name]));
  state.mobileMoney = !!o.mobileMoney;
  save();
  options($('driver'), o.drivers.map((d) => [d.id, d.fullName]), '(no driver)');
  useBusDriver();
  render();
}

// Pre-selects the chosen bus's usual driver and route; the conductor can change the driver before starting.
function useBusDriver() {
  const bus = startOptions?.buses.find((b) => b.id === Number($('bus').value));
  // The bus's own drivers are labelled, so a conductor can pick the standby driver when the main one is away.
  for (const opt of $('driver').options) {
    const base = opt.dataset.name ?? (opt.dataset.name = opt.textContent);
    opt.textContent = bus && Number(opt.value) === bus.driverId ? `${base} (main driver)` : bus && Number(opt.value) === bus.standbyDriverId ? `${base} (standby driver)` : base;
  }
  $('driver').value = bus?.driverId ? String(bus.driverId) : '';
  if (bus?.routeId) $('route').value = String(bus.routeId);
}
$('bus').addEventListener('change', useBusDriver);

$('startForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const t = await api('POST', '/trips', {
      busId: Number($('bus').value), routeId: Number($('route').value), direction: $('direction').value,
      driverId: $('driver').value ? Number($('driver').value) : undefined,
    });
    await openTrip(t.id);
    render();
  } catch (err) { say(err instanceof Offline ? 'Starting a trip needs internet.' : err.message, 'err'); }
});

$('syncBtn').addEventListener('click', async () => { say(''); await sync(); if (!state.trip.queue.length) say('Everything is saved', 'ok'); else say('Could not sync yet. Your work is saved on this phone.', ''); });

$('completeBtn').addEventListener('click', async () => {
  if (state.trip.queue.length) await sync();
  if (state.trip.queue.length) { say('Some entries are not synced yet. Connect to the internet, then try again.', 'err'); return; }
  const owing = state.trip.tickets.filter((t) => t.status === 'issued' && t.paidCents < t.fareCents).length;
  if (owing && !confirm(`${owing} passenger(s) still owe fares. Close the trip anyway?`)) return;
  try {
    await api('POST', `/trips/${state.trip.id}/complete`);
    stopGps();
    delete state.trip;
    alerts = [];
    save();
    say('Trip closed', 'ok');
    await afterLogin();
  } catch (err) { say(err.message, 'err'); }
});

$('logoutBtn').addEventListener('click', async () => {
  if (state.trip?.queue.length && !confirm('You have entries not synced. They stay on this phone and sync when you sign in again. Sign out?')) return;
  try { await api('POST', '/auth/logout'); } catch { /* token is cleared locally regardless */ }
  stopGps();
  state.token = null;
  state.user = null;
  save();
  render();
});

// ---------- incident and found-item reports (saved on the phone, sent when there is signal) ----------

function renderReportPending() {
  if (!state.trip) return;
  const n = state.trip.queue.filter((o) => o.type === 'incident' || o.type === 'found').length;
  $('repPending').textContent = n ? `${n} report(s) saved on this phone, waiting to be sent.` : '';
}

function closeReportForms() {
  $('incidentForm').classList.add('hidden');
  $('foundForm').classList.add('hidden');
  $('faultForm').classList.add('hidden');
}

$('repIncidentBtn').addEventListener('click', () => { closeReportForms(); $('incidentForm').classList.remove('hidden'); $('incText').focus(); });
$('repFoundBtn').addEventListener('click', () => { closeReportForms(); $('foundForm').classList.remove('hidden'); $('fndText').focus(); });
$('repFaultBtn').addEventListener('click', () => { closeReportForms(); $('faultForm').classList.remove('hidden'); $('fltText').focus(); });
$('fltCancel').addEventListener('click', closeReportForms);
$('faultForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('POST', `/trips/${state.trip.id}/faults`, { severity: $('fltSeverity').value, description: $('fltText').value.trim() });
    $('faultForm').reset();
    closeReportForms();
    say('Fault sent to the owner.', 'ok');
  } catch (err) {
    say(err instanceof Offline ? 'No connection. Phone the owner to report the fault.' : err.message, 'err');
  }
});
$('incCancel').addEventListener('click', closeReportForms);
$('fndCancel').addEventListener('click', closeReportForms);

$('incidentForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const body = { kind: $('incKind').value, description: $('incText').value.trim(), clientIncidentId: uuid() };
  const pos = state.lastPos;
  if ($('incPos').checked && pos && Date.now() - pos.at < 15 * 60_000) { body.latitude = pos.latitude; body.longitude = pos.longitude; }
  enqueue({ type: 'incident', key: body.clientIncidentId, body });
  $('incidentForm').reset();
  closeReportForms();
  say('Incident report saved. It is sent as soon as there is a connection.', 'ok');
});

$('foundForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const body = { itemDescription: $('fndText').value.trim(), clientItemId: uuid() };
  if ($('fndSeat').value) body.seatNumber = Number($('fndSeat').value);
  enqueue({ type: 'found', key: body.clientItemId, body });
  $('foundForm').reset();
  closeReportForms();
  say('Found item saved. It is sent as soon as there is a connection.', 'ok');
});

// ---------- check a ticket ----------

function normalizeTicketNo(raw) {
  const t = String(raw).trim().toUpperCase().replace(/\s+/g, '');
  const no = /^\d{8}$/.test(t) ? `TK${t}` : t;
  return /^TK\d{8}$/.test(no) ? no : null;
}
const CHECK_REASONS = { CANCELLED: 'This ticket was cancelled', TRIP_ENDED: 'The trip for this ticket has ended', ALREADY_ALIGHTED: 'This passenger already got off' };

function showCheck(r) {
  const paid = r.paidCents >= r.fareCents;
  $('ckResult').className = `result ${r.valid ? 'ok' : 'bad'}`;
  $('ckResult').replaceChildren(
    h('h3', {}, r.valid ? 'Valid ticket' : (CHECK_REASONS[r.reason] ?? 'Not valid')),
    h('div', {}, `${r.ticketNo} | Bus ${r.registration}`),
    h('div', {}, r.seatNumber ? `Seat ${r.seatNumber}` : 'Standing'),
    h('div', {}, `${r.boardStop} to ${r.alightStop}`),
    h('strong', {}, paid ? `${money(r.fareCents)} | Paid` : `${money(r.fareCents)} | Owing ${money(r.fareCents - r.paidCents)}`),
    ...(r.fromPhone ? [h('div', { class: 'muted' }, 'No connection: this is the last saved copy on this phone and may be out of date.')] : []),
  );
}

async function checkTicket(raw) {
  const no = normalizeTicketNo(raw);
  $('ckResult').replaceChildren();
  $('ckResult').className = '';
  if (!no) { say('Ticket numbers are TK followed by 8 digits', 'err'); return; }
  say('');
  try {
    const r = await api('GET', `/tickets/verify/${no}`);
    const t = r.ticket;
    showCheck({ ticketNo: t.ticketNo, registration: r.registration, seatNumber: t.seatNumber, boardStop: t.boardStop, alightStop: t.alightStop, fareCents: t.fareCents, paidCents: t.paidCents, valid: r.valid, reason: r.reason });
  } catch (err) {
    if (err instanceof Offline) {
      const t = state.trip?.tickets.find((x) => x.ticketNo === no);
      if (!t) { say('No connection, and this ticket is not saved on this phone.', 'err'); return; }
      showCheck({
        ticketNo: no, registration: state.trip.pack.trip.registration, seatNumber: t.seatNumber, boardStop: stopName(t.boardStopId), alightStop: stopName(t.alightStopId),
        fareCents: t.fareCents, paidCents: t.paidCents, valid: t.status === 'issued',
        reason: t.status === 'cancelled' ? 'CANCELLED' : t.status === 'completed' ? 'ALREADY_ALIGHTED' : null, fromPhone: true,
      });
    } else say(err.status === 404 ? 'No such ticket for your company' : err.message, 'err');
  }
}

let scanning = null;
function stopScan() {
  if (scanning) { clearInterval(scanning.timer); scanning.stream.getTracks().forEach((t) => t.stop()); scanning = null; }
  $('ckVideo').classList.add('hidden');
  $('ckScan').textContent = 'Scan the ticket QR code';
}
async function startScan() {
  if (scanning) { stopScan(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    const video = $('ckVideo');
    video.srcObject = stream;
    video.classList.remove('hidden');
    await video.play();
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    scanning = {
      stream,
      timer: setInterval(async () => {
        try {
          const hit = (await detector.detect(video)).map((c) => normalizeTicketNo(c.rawValue)).find(Boolean);
          if (hit) { stopScan(); $('ckNo').value = hit; checkTicket(hit); }
        } catch { /* camera frame not ready yet */ }
      }, 300),
    };
    $('ckScan').textContent = 'Stop scanning';
  } catch { say('The camera could not be opened. Allow camera access, or type the ticket number.', 'err'); }
}
// Only phones whose browser can read QR codes get the scan button; everyone can type the number.
if ('BarcodeDetector' in window && navigator.mediaDevices?.getUserMedia) $('ckScan').classList.remove('hidden');
$('ckBtn').addEventListener('click', () => checkTicket($('ckNo').value));
$('ckNo').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); checkTicket($('ckNo').value); } });
$('ckScan').addEventListener('click', startScan);

// ---------- payment history ----------

const METHOD_LABEL = { cash: 'Cash', mobile_money: 'Mobile money', card: 'Card', wallet: 'Wallet' };

async function loadPayments() {
  if (!state.trip || !state.token) return;
  try {
    const r = await api('GET', `/trips/${state.trip.id}/payments`);
    state.trip.payments = { at: Date.now(), payments: r.payments, totals: r.totals };
    save();
  } catch { /* offline: keep the last saved list */ }
  renderPayments();
}

function renderPayments() {
  const box = $('payList');
  if (!state.trip) return;
  const cache = state.trip.payments;
  const pending = state.trip.queue.filter((o) => o.type === 'payment').length;
  const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const parts = [];
  if (cache) {
    const tot = cache.totals;
    const methods = Object.entries(tot.byMethod).map(([m, v]) => `${METHOD_LABEL[m] ?? m} ${money(v.amountCents)}`).join(' | ');
    parts.push(h('p', {}, h('strong', {}, `${tot.count} payments, ${money(tot.amountCents)}`), methods ? ` (${methods})` : '', tot.changeGivenCents ? ` | change given ${money(tot.changeGivenCents)}` : ''));
    parts.push(h('div', { class: 'scroll' }, h('table', {},
      h('thead', {}, h('tr', {}, ['Time', 'Ticket', 'Seat', 'Method', 'Paid', 'Change'].map((x) => h('th', {}, x)))),
      h('tbody', {}, cache.payments.map((p) => h('tr', {}, [time(p.createdAt), p.ticketNo, p.seatNumber ? String(p.seatNumber) : 'Standing', METHOD_LABEL[p.method] ?? p.method, money(p.amountCents), p.changeCents ? money(p.changeCents) : '-'].map((x) => h('td', {}, x))))))));
    if (!navigator.onLine) parts.push(h('p', { class: 'muted' }, `No connection: showing the list as of ${time(cache.at)}.`));
  } else {
    parts.push(h('p', { class: 'muted' }, 'No payments saved yet.'));
  }
  if (pending) parts.push(h('p', { class: 'msg' }, `${pending} payment(s) recorded on this phone are not synced yet. They appear here once they reach the server.`));
  box.replaceChildren(...parts);
}
$('payRefresh').addEventListener('click', () => loadPayments());

window.addEventListener('online', () => { render(); sync(); });
window.addEventListener('offline', render);
setInterval(() => { if (state.trip && state.token) sync(); }, 30000);

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

render();
if (state.token) {
  if (state.trip) { startGps(); refreshFlags(); sync(); } else afterLogin().catch((e) => say(e.message, 'err'));
}
