const token = decodeURIComponent(location.pathname.split('/')[2] ?? '');
const $ = (id) => document.getElementById(id);
const money = (c) => `E${(c / 100).toFixed(2)}`;
const store = {
  get: () => { try { return JSON.parse(localStorage.getItem(`ticket:bus:${token}`)); } catch { return null; } },
  set: (v) => localStorage.setItem(`ticket:bus:${token}`, JSON.stringify(v)),
};
let map;
let free = new Set();
let chosen = null;
let quoted = false;
const pendingId = crypto.randomUUID();

function say(text, kind = '') {
  const m = $('msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
  m.classList.toggle('hidden', !text);
}

async function call(path, opts) {
  const res = await fetch(path, { ...opts, headers: { 'content-type': 'application/json' } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.message ?? 'Something went wrong');
  return json;
}

// Seats come with a row and column; seats without them (older buses) are laid out four to a row.
function placed() {
  const complete = map.seats.every((s) => s.row != null && s.col != null);
  if (complete) return { cols: map.columns, seats: map.seats };
  return { cols: 4, seats: map.seats.map((s, i) => ({ ...s, row: Math.floor(i / 4) + 1, col: (i % 4) + 1 })) };
}

function drawSeats() {
  const { cols, seats } = placed();
  const grid = $('seatmap');
  grid.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
  grid.replaceChildren(...seats.map((s) => {
    const open = quoted && free.has(s.seatNumber);
    const cls = ['seat', s.blocked ? 'blocked' : open ? 'free' : 'taken', chosen === s.seatNumber && 'sel'].filter(Boolean).join(' ');
    const b = Object.assign(document.createElement('button'), { type: 'button', className: cls, textContent: String(s.seatNumber), disabled: !open });
    b.setAttribute('aria-label', `Seat ${s.seatNumber}, ${s.blocked ? 'out of use' : open ? 'free' : quoted ? 'taken' : 'choose your journey first'}`);
    b.style.gridRow = String(s.row);
    b.style.gridColumn = String(s.col);
    b.addEventListener('click', () => choose(s.seatNumber));
    return b;
  }));
}

function choose(seatNumber) {
  chosen = seatNumber;
  $('chosen').textContent = `Seat ${seatNumber}`;
  $('form').classList.remove('hidden');
  drawSeats();
  $('form').scrollIntoView({ block: 'nearest' });
}

async function refresh() {
  const board = $('board').value;
  const alight = $('alight').value;
  quoted = false;
  free = new Set();
  $('fare').textContent = '';
  if (!board || !alight) { drawSeats(); return; }
  try {
    const a = await call(`/public/buses/${encodeURIComponent(token)}/availability?board=${board}&alight=${alight}`);
    free = new Set(a.freeSeats);
    quoted = true;
    $('fare').textContent = money(a.amountCents);
    $('hint').textContent = a.freeSeats.length ? 'Tap a free seat.' : 'No seat is free for this whole journey. Please ask the conductor.';
    if (chosen != null && !free.has(chosen)) { chosen = null; $('form').classList.add('hidden'); }
    say('');
  } catch (e) {
    chosen = null;
    $('form').classList.add('hidden');
    say(e.message, 'err');
  }
  drawSeats();
}

function showTicket(t) {
  const row = (label, value) => {
    const p = document.createElement('p');
    p.append(`${label}: `, Object.assign(document.createElement('strong'), { textContent: value }));
    return p;
  };
  $('ticket').replaceChildren(
    Object.assign(document.createElement('h2'), { textContent: 'Your ticket' }),
    Object.assign(document.createElement('div'), { className: 'ticket no', textContent: t.ticketNo }),
    TicketQr.draw(t.ticketNo),
    row('Bus', map.bus.registration), row('Seat', String(t.seatNumber)), row('Journey', `${t.boardStop} to ${t.alightStop}`),
    row('Fare', money(t.fareCents)), row('Payment', t.paid ? 'Paid' : `Pay the conductor ${money(t.dueCents)}`),
    Object.assign(document.createElement('p'), { className: 'muted', textContent: 'Show this screen to the conductor.' }),
    Object.assign(document.createElement('a'), { href: `/lost/${encodeURIComponent(token)}`, textContent: 'Lost something on this bus later? Report it here.' }),
  );
  $('ticket').classList.remove('hidden');
  $('trip').classList.add('hidden');
}

async function init() {
  try {
    map = await call(`/public/buses/${encodeURIComponent(token)}`);
  } catch (e) {
    $('title').textContent = 'This bus is not available';
    say(e.message === 'This bus has no active trip' ? 'There is no trip running on this bus right now. Please ask the conductor.' : e.message, 'err');
    return;
  }
  $('title').textContent = `Bus ${map.bus.registration}`;
  if (map.bus.photoUrl) { $('busPhoto').src = map.bus.photoUrl; $('busPhoto').classList.remove('hidden'); }
  const saved = store.get();
  if (saved && saved.tripId === map.tripId) { showTicket(saved.ticket); return; }
  const fill = (sel) => sel.replaceChildren(new Option('Choose...', ''), ...map.stops.map((s) => new Option(s.name, s.stopId)));
  fill($('board'));
  fill($('alight'));
  $('trip').classList.remove('hidden');
  drawSeats();
  setInterval(() => { if (!$('trip').classList.contains('hidden') && $('board').value && $('alight').value) refresh(); }, 20000);
}

$('board').addEventListener('change', refresh);
$('alight').addEventListener('change', refresh);
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('confirm').disabled = true;
  try {
    const ticket = await call(`/public/buses/${encodeURIComponent(token)}/tickets`, {
      method: 'POST',
      body: JSON.stringify({
        seatNumber: chosen, boardStopId: Number($('board').value), alightStopId: Number($('alight').value),
        passengerName: $('name').value.trim() || undefined, clientTicketId: pendingId,
      }),
    });
    store.set({ tripId: map.tripId, ticket });
    showTicket(ticket);
  } catch (err) {
    say(err.message, 'err');
    $('confirm').disabled = false;
    await refresh();
  }
});

init();
