const $ = (id) => document.getElementById(id);
const money = (c) => `E${(c / 100).toFixed(2)}`;
let token = sessionStorage.getItem('iticket.owner.token');
let timer;

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  Object.assign(el, props);
  el.append(...kids.flat().filter((x) => x != null));
  return el;
}

function say(text, kind = '') {
  const m = $('msg');
  m.textContent = text;
  m.className = `msg ${kind}`;
  m.classList.toggle('hidden', !text);
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = res.status === 204 ? null : await res.json();
  if (res.status === 401 && path !== '/auth/login') { signOut(); throw new Error('Session expired, sign in again'); }
  if (!res.ok) throw new Error(json.message ?? 'Request failed');
  return json;
}

function table(headers, rows) {
  return h('div', { className: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, headers.map((x, i) => h('th', { className: i ? 'num' : '' }, x)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, r.map((c, i) => h('td', { className: i ? 'num' : '' }, c)))))));
}

function ago(iso) {
  if (!iso) return 'never';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

async function loadFleet() {
  const fleet = await api('GET', '/admin/fleet');
  $('fleet').replaceChildren(table(
    ['Bus', 'Status', 'Route', 'On board', 'Driver / Conductor', 'Last seen', 'Location'],
    fleet.map((b) => {
      const l = b.lastLocation;
      return [
        b.registration, h('span', { className: `pill ${b.status === 'moving' || b.status === 'stationary' ? 'ok' : 'warn'}`, textContent: b.status.replace('_', ' ') }),
        b.route ? `${b.route} (${b.direction})` : '-', b.tripId ? String(b.onBoard) : '-', `${b.driver ?? '-'} / ${b.conductor ?? '-'}`,
        l ? ago(l.recordedAt) : '-',
        l ? h('a', { href: `https://www.openstreetmap.org/?mlat=${l.latitude}&mlon=${l.longitude}#map=14/${l.latitude}/${l.longitude}`, target: '_blank', rel: 'noopener noreferrer', textContent: `${l.latitude.toFixed(4)}, ${l.longitude.toFixed(4)}` }) : '-',
      ];
    }),
  ));
}

const METHOD_LABEL = { cash: 'Cash', mobile_money: 'Mobile money', card: 'Card', wallet: 'Wallet' };

async function loadPayments() {
  const r = await api('GET', '/admin/payments?limit=100');
  const when = (iso) => new Date(iso).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const methods = Object.entries(r.totals.byMethod).map(([m, v]) => `${METHOD_LABEL[m] ?? m} ${money(v.amountCents)}`).join(' | ') || 'none';
  $('payments').replaceChildren(
    h('p', {}, h('strong', {}, `${r.totals.count} payments, ${money(r.totals.amountCents)}`), ` (${methods})${r.truncated ? ' | showing the newest 100' : ''}`),
    table(['When', 'Bus', 'Ticket', 'Seat', 'Method', 'Paid', 'Change', 'Recorded by'], r.payments.map((p) => [
      when(p.createdAt), p.registration, p.ticketNo, p.seatNumber ? String(p.seatNumber) : 'Standing', METHOD_LABEL[p.method] ?? p.method,
      money(p.amountCents), p.changeCents ? money(p.changeCents) : '-', p.recordedBy ?? '-',
    ])),
  );
}

let mapMounted = false;
async function loadMap() {
  if (!mapMounted) { FleetMap.mount($('map')); mapMounted = true; }
  FleetMap.update(await api('GET', '/admin/map'));
}

async function loadReport() {
  const q = new URLSearchParams();
  if ($('from').value) q.set('from', new Date(`${$('from').value}T00:00:00`).toISOString());
  if ($('to').value) q.set('to', new Date(`${$('to').value}T23:59:59`).toISOString());
  q.set('period', $('period').value);
  const r = await api('GET', `/admin/reports/revenue?${q}`);
  const rows = (list) => list.map((x) => [x.name, String(x.tickets), money(x.expectedCents), money(x.collectedCents), money(x.outstandingCents)]);
  const heads = (first) => [first, 'Tickets', 'Expected', 'Collected', 'Outstanding'];
  const methods = Object.entries(r.totals.collectedByMethod).map(([m, c]) => `${m.replace('_', ' ')}: ${money(c)}`).join(' | ') || 'none';
  const section = (title, first, list) => h('div', { className: 'card' }, h('h2', {}, title), table(heads(first), rows(list)));
  $('report').replaceChildren(
    h('div', { className: 'card' }, h('h2', {}, 'Totals'),
      h('p', {}, `${r.totals.tickets} tickets (${r.totals.paidTickets} paid). Expected ${money(r.totals.expectedCents)}, collected ${money(r.totals.collectedCents)}, outstanding ${money(r.totals.outstandingCents)}.`),
      h('p', { className: 'muted' }, `Collected by method: ${methods}`)),
    section('By bus', 'Bus', r.byBus), section('By route', 'Route', r.byRoute),
    section('By conductor', 'Conductor', r.byConductor), section(`By ${r.period}`, { day: 'Day', week: 'Week starting', month: 'Month' }[r.period], r.byPeriod),
  );
}

function show() {
  $('loginForm').classList.toggle('hidden', !!token);
  $('app').classList.toggle('hidden', !token);
  $('logoutBtn').classList.toggle('hidden', !token);
  clearInterval(timer);
  if (!token) return;
  const to = new Date();
  $('to').value ||= to.toISOString().slice(0, 10);
  $('from').value ||= new Date(to - 29 * 86400000).toISOString().slice(0, 10);
  Promise.all([loadMap(), loadFleet(), loadPayments(), loadReport()]).catch((e) => say(e.message, 'err'));
  refreshCounts().catch(() => {});
  timer = setInterval(() => { loadFleet().catch(() => {}); loadMap().catch(() => {}); refreshCounts().catch(() => {}); }, 15000);
}

function signOut() {
  token = null;
  sessionStorage.removeItem('iticket.owner.token');
  show();
}

$('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('POST', '/auth/login', { login: $('login').value.trim(), password: $('password').value });
    if (!['owner', 'admin'].includes(r.user.role)) throw new Error('This page is for owners and admins');
    $('password').value = '';
    token = r.token;
    sessionStorage.setItem('iticket.owner.token', token);
    say('');
    show();
  } catch (err) { say(err.message, 'err'); }
});
$('rangeForm').addEventListener('submit', (e) => { e.preventDefault(); loadReport().catch((err) => say(err.message, 'err')); });
$('logoutBtn').addEventListener('click', async () => { try { await api('POST', '/auth/logout'); } catch { /* cleared locally */ } signOut(); });

show();

// Open incidents and lost-property reports waiting for the owner: shown on the tab and in the page title.
// A new incident since the last check raises a notice, so the owner sees it without opening the Reports tab.
let lastIncidentCount = null;
async function refreshCounts() {
  const c = await api('GET', '/admin/inbox-counts');
  const total = c.incidents + c.lostProperty;
  $('tabReports').textContent = total ? `Reports (${total})` : 'Reports';
  document.title = total ? `(${total}) iTicket Owner` : 'iTicket Owner Dashboard';
  if (lastIncidentCount != null && c.incidents > lastIncidentCount) say('A new incident has been reported. Open the Reports tab.', 'err');
  lastIncidentCount = c.incidents;
}

function openTab(name) {
  for (const n of ['overview', 'reports', 'setup']) {
    $(n).classList.toggle('hidden', name !== n);
    $(`tab${n[0].toUpperCase()}${n.slice(1)}`).classList.toggle('active', name === n);
  }
  say('');
  if (name === 'setup') Setup.show({ api, h, say, money }, $('setup'));
  else if (name === 'reports') InboxUi.show({ api, h, say, refreshCounts }, $('reports'));
  else Promise.all([loadMap(), loadFleet(), loadPayments(), loadReport()]).catch((e) => say(e.message, 'err'));
  refreshCounts().catch(() => {});
}
$('tabOverview').addEventListener('click', () => openTab('overview'));
$('tabReports').addEventListener('click', () => openTab('reports'));
$('tabSetup').addEventListener('click', () => openTab('setup'));
