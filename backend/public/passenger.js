const token = decodeURIComponent(location.pathname.split('/')[2] ?? '');
const $ = (id) => document.getElementById(id);
const money = (c) => `E${(c / 100).toFixed(2)}`;
const store = {
  get: () => { try { return JSON.parse(localStorage.getItem(`ticket:${token}`)); } catch { return null; } },
  set: (v) => localStorage.setItem(`ticket:${token}`, JSON.stringify(v)),
};
let info, pendingId = crypto.randomUUID();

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

function option(select, stops) {
  select.replaceChildren(new Option('Choose...', ''), ...stops.map((s) => new Option(s.name, s.stopId)));
}

function showTicket(t) {
  const box = $('ticket');
  const line = (label, value) => {
    const p = document.createElement('p');
    p.append(`${label}: `);
    const b = document.createElement('strong');
    b.textContent = value;
    p.append(b);
    return p;
  };
  const no = document.createElement('div');
  no.className = 'ticket no';
  no.textContent = t.ticketNo;
  box.replaceChildren(
    Object.assign(document.createElement('h2'), { textContent: 'Your ticket' }),
    no,
    TicketQr.draw(t.ticketNo),
    line('Bus', info.bus.registration),
    line('Seat', String(t.seatNumber)),
    line('Journey', `${t.boardStop} to ${t.alightStop}`),
    line('Fare', money(t.fareCents)),
    line('Payment', t.paid ? 'Paid' : `Pay the conductor ${money(t.dueCents)}`),
    Object.assign(document.createElement('p'), { className: 'muted', textContent: 'Show this screen to the conductor.' }),
    Object.assign(document.createElement('a'), { href: `/lost/${encodeURIComponent(info.busToken)}`, textContent: 'Lost something on this bus later? Report it here.' }),
  );
  box.classList.remove('hidden');
  $('form').classList.add('hidden');
}

async function refreshQuote() {
  const board = $('board').value;
  const alight = $('alight').value;
  $('confirm').disabled = true;
  $('fare').textContent = '';
  if (!board || !alight) return;
  try {
    const q = await call(`/public/seats/${encodeURIComponent(token)}/quote?board=${board}&alight=${alight}`);
    $('fare').textContent = money(q.amountCents);
    $('confirm').disabled = false;
    say('');
  } catch (e) {
    say(e.message, 'err');
  }
}

async function init() {
  const saved = store.get();
  try {
    info = await call(`/public/seats/${encodeURIComponent(token)}`);
  } catch (e) {
    $('title').textContent = 'This seat is not available';
    say(e.message === 'This seat has no active trip' ? 'There is no trip running on this bus right now. Please ask the conductor.' : e.message, 'err');
    return;
  }
  $('title').textContent = `Bus ${info.bus.registration}`;
  if (saved && saved.tripId === info.tripId) { showTicket(saved.ticket); return; }
  if (info.seat.blocked) { say('This seat is out of use. Please choose another seat.', 'err'); return; }
  $('seatline').textContent = `Seat ${info.seat.number}`;
  $('otherSeat').href = `/b/${encodeURIComponent(info.busToken)}`;
  option($('board'), info.stops);
  option($('alight'), info.stops);
  $('form').classList.remove('hidden');
}

$('board').addEventListener('change', refreshQuote);
$('alight').addEventListener('change', refreshQuote);
$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('confirm').disabled = true;
  try {
    const ticket = await call(`/public/seats/${encodeURIComponent(token)}/tickets`, {
      method: 'POST',
      body: JSON.stringify({
        boardStopId: Number($('board').value), alightStopId: Number($('alight').value),
        passengerName: $('name').value.trim() || undefined, clientTicketId: pendingId,
      }),
    });
    store.set({ tripId: info.tripId, ticket });
    showTicket(ticket);
  } catch (err) {
    say(err.message, 'err');
    $('confirm').disabled = false;
  }
});

init();
