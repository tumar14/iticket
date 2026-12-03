import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { haversineM, nearbyStops, busStatus } from '../src/gps.js';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_track_test_${process.pid}`;
const PW = 'test-only-password';
const MBABANE = { latitude: -26.3167, longitude: 31.1333 };
const MANZINI = { latitude: -26.4833, longitude: 31.3667 };

test('haversine is about 29 km Mbabane to Manzini and zero for the same point', () => {
  const d = haversineM(MBABANE.latitude, MBABANE.longitude, MANZINI.latitude, MANZINI.longitude);
  assert.ok(d > 28000 && d < 31000, `got ${d}`);
  assert.equal(haversineM(1, 1, 1, 1), 0);
});

test('nearbyStops filters by radius, skips stops without coordinates, sorts by distance', () => {
  const stops = [
    { stopId: 1, name: 'Far', ...MBABANE },
    { stopId: 2, name: 'Close', latitude: -26.4900, longitude: 31.3700 },
    { stopId: 3, name: 'Closer', ...MANZINI },
    { stopId: 4, name: 'NoCoords', latitude: null, longitude: null },
  ];
  assert.deepEqual(nearbyStops(MANZINI, stops).map((s) => s.name), ['Closer', 'Close']);
});

test('busStatus: moving, stationary, offline, no signal', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  const at = (s, speedKmh) => ({ recordedAt: new Date(now - s * 1000), speedKmh });
  assert.equal(busStatus(at(30, 60), now), 'moving');
  assert.equal(busStatus(at(30, 0), now), 'stationary');
  assert.equal(busStatus(at(3600, 60), now), 'offline');
  assert.equal(busStatus(null, now), 'no_signal');
});

let server, base, admin;
const s = {};
async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

before(async () => {
  if (skip) return;
  const cfg = { host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER };
  admin = new pg.Client({ ...cfg, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const db = new pg.Client({ ...cfg, database: dbName });
  await db.connect();
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));

  process.env.PGDATABASE = dbName;
  const { hashPassword } = await import('../src/auth.js');
  const hash = await hashPassword(PW);
  await db.query(`INSERT INTO companies(name) VALUES ('Co A'),('Co B')`);
  await db.query(
    `INSERT INTO users(company_id, role, full_name, email, password_hash) VALUES
       (1,'owner','Owner A','owner@a.test',$1), (1,'conductor','Con A','con@a.test',$1), (2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO buses(company_id, registration, seat_count, standing_capacity) VALUES (1,'BUS 1',3,2),(1,'BUS 2',3,0)`);
  await db.query(`INSERT INTO seats(bus_id, seat_number, qr_token) VALUES (1,1,'t1'),(1,2,'t2'),(1,3,'t3')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'Mbabane-Nhlangano')`);
  await db.query(
    `INSERT INTO stops(company_id, name, latitude, longitude) VALUES (1,'Mbabane',$1,$2),(1,'Manzini',$3,$4),(1,'Nhlangano',-27.1167,31.2)`,
    [MBABANE.latitude, MBABANE.longitude, MANZINI.latitude, MANZINI.longitude],
  );
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence, distance_from_start_m) VALUES (1,1,1,0),(1,2,2,35000),(1,3,3,120000)`);
  await db.query(`INSERT INTO fare_rules(route_id, stop_a_id, stop_b_id, amount_cents) VALUES (1,1,2,2500),(1,1,3,10000),(1,2,3,7500)`);
  await db.end();

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (l) => (await api('POST', '/auth/login', { body: { login: l, password: PW } })).json.token;
  s.owner = await login('owner@a.test');
  s.con = await login('con@a.test');
  s.ownerB = await login('owner@b.test');
});

after(async () => {
  if (skip) return;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
});

test('fleet shows idle bus, then active bus with no signal', { skip }, async () => {
  const fleet = (await api('GET', '/admin/fleet', { token: s.owner })).json;
  assert.deepEqual(fleet.map((b) => b.status), ['idle', 'idle']);

  const trip = await api('POST', '/trips', { token: s.con, body: { busId: 1, routeId: 1, direction: 'outbound' } });
  s.tripId = trip.json.id;
  const after = (await api('GET', '/admin/fleet', { token: s.owner })).json;
  assert.equal(after[0].status, 'no_signal');
  assert.equal(after[0].conductor, 'Con A');
  assert.equal((await api('GET', '/admin/fleet', { token: s.ownerB })).json.length, 0);
});

test('pack and setup options give the conductor what is needed offline', { skip }, async () => {
  const opts = (await api('GET', '/setup-options', { token: s.con })).json;
  assert.equal(opts.buses.length, 2);
  assert.equal(opts.routes[0].name, 'Mbabane-Nhlangano');
  const pack = (await api('GET', `/trips/${s.tripId}/pack`, { token: s.con })).json;
  assert.deepEqual(pack.stops.map((x) => x.name), ['Mbabane', 'Manzini', 'Nhlangano']);
  assert.equal(pack.fareRules.length, 3);
  assert.equal(pack.seats.length, 3);
  assert.equal((await api('GET', `/trips/${s.tripId}/pack`, { token: s.ownerB })).status, 404);
});

test('location batches are validated, idempotent and trip-scoped', { skip }, async () => {
  const loc = (token, points, id = s.tripId) => api('POST', `/trips/${id}/locations`, { token, body: { points } });
  const t0 = new Date(Date.now() - 120_000).toISOString();
  const good = { recordedAt: t0, ...MBABANE, speedKmh: 55 };

  assert.equal((await loc(s.con, [])).status, 400);
  assert.equal((await loc(s.con, [{ ...good, latitude: 95 }])).json.error, 'BAD_INPUT');
  assert.equal((await loc(s.con, [{ ...good, latitude: undefined }])).json.error, 'BAD_INPUT');
  assert.equal((await loc(s.con, [{ ...good, recordedAt: new Date(Date.now() + 3_600_000).toISOString() }])).json.error, 'BAD_INPUT');
  assert.equal((await loc(s.con, [{ ...good, recordedAt: '2020-01-01T00:00:00Z' }])).json.error, 'BAD_INPUT');
  assert.equal((await loc(s.ownerB, [good])).status, 404);

  const first = await loc(s.con, [good]);
  assert.deepEqual(first.json, { stored: 1, received: 1 });
  assert.deepEqual((await loc(s.con, [good])).json, { stored: 0, received: 1 });
});

test('destination alert lists the seats whose stop the bus is near; conductor confirms', { skip }, async () => {
  const issue = (seatId, to, name) => api('POST', `/trips/${s.tripId}/tickets`, {
    token: s.con, body: { seatId, boardStopId: 1, alightStopId: to, passengerName: name, clientTicketId: randomUUID() },
  });
  const a = await issue(1, 2, 'To Manzini');
  const b = await issue(2, 3, 'To Nhlangano');
  const c = await issue(null, 2, 'Standing to Manzini');
  assert.ok([a, b, c].every((r) => r.status === 201));
  s.tickets = { a: a.json.id, b: b.json.id, c: c.json.id };

  const near0 = (await api('GET', `/trips/${s.tripId}/alerts`, { token: s.con })).json;
  assert.equal(near0.status, 'moving');
  assert.deepEqual(near0.alerts, []);

  const now = new Date().toISOString();
  await api('POST', `/trips/${s.tripId}/locations`, { token: s.con, body: { points: [{ recordedAt: now, latitude: -26.480, longitude: 31.360, speedKmh: 20 }] } });
  const alerts = (await api('GET', `/trips/${s.tripId}/alerts`, { token: s.con })).json;
  assert.equal(alerts.alerts.length, 1);
  assert.equal(alerts.alerts[0].stop.name, 'Manzini');
  assert.deepEqual(alerts.alerts[0].passengers.map((p) => p.passengerName), ['To Manzini', 'Standing to Manzini']);
  assert.equal(alerts.alerts[0].passengers[0].seatNumber, 1);

  assert.equal((await api('POST', `/tickets/${s.tickets.a}/alight`, { token: s.con })).json.status, 'completed');
  const after = (await api('GET', `/trips/${s.tripId}/alerts`, { token: s.con })).json;
  assert.deepEqual(after.alerts[0].passengers.map((p) => p.passengerName), ['Standing to Manzini']);

  const fleet = (await api('GET', '/admin/fleet', { token: s.owner })).json;
  assert.equal(fleet[0].status, 'moving');
  assert.equal(fleet[0].onBoard, 2);
  assert.equal(fleet[0].lastLocation.latitude, -26.48);
});

test('trip report: boardings and alightings per stop', { skip }, async () => {
  await api('POST', `/tickets/${s.tickets.b}/payments`, { token: s.con, body: { method: 'cash', tenderedCents: 10000, clientPaymentId: randomUUID() } });
  const r = (await api('GET', `/trips/${s.tripId}/report`, { token: s.con })).json;
  assert.deepEqual(r.byStop.map((x) => [x.name, x.boarded, x.alighting]), [['Mbabane', 3, 0], ['Manzini', 0, 2], ['Nhlangano', 0, 1]]);
  assert.equal(r.totals.expectedCents, 2500 + 10000 + 2500);
  assert.equal(r.totals.collectedCents, 10000);
  assert.equal(r.totals.outstandingCents, 5000);
  assert.deepEqual(r.totals.collectedByMethod, { cash: 10000 });
  assert.equal(r.byStop[0].revenueFromBoardingCents, 15000);
  assert.equal((await api('GET', `/trips/${s.tripId}/report`, { token: s.ownerB })).status, 404);
});

test('revenue report groups by bus, route, conductor and day; company scoped', { skip }, async () => {
  const r = (await api('GET', '/admin/reports/revenue', { token: s.owner })).json;
  assert.equal(r.totals.tickets, 3);
  assert.equal(r.totals.expectedCents, 15000);
  assert.equal(r.totals.collectedCents, 10000);
  assert.equal(r.totals.outstandingCents, 5000);
  assert.equal(r.totals.paidTickets, 1);
  assert.equal(r.byBus[0].name, 'BUS 1');
  assert.equal(r.byRoute[0].name, 'Mbabane-Nhlangano');
  assert.equal(r.byConductor[0].name, 'Con A');
  assert.equal(r.byPeriod.length, 1);
  assert.match(r.byPeriod[0].name, /^\d{4}-\d{2}-\d{2}$/);

  const empty = (await api('GET', '/admin/reports/revenue', { token: s.ownerB })).json;
  assert.equal(empty.totals.tickets, 0);
  const past = (await api('GET', '/admin/reports/revenue?from=2020-01-01T00:00:00Z&to=2020-02-01T00:00:00Z', { token: s.owner })).json;
  assert.equal(past.totals.tickets, 0);
  assert.equal((await api('GET', '/admin/reports/revenue?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z', { token: s.owner })).status, 400);
  assert.equal((await api('GET', '/admin/reports/revenue?from=garbage', { token: s.owner })).status, 400);
  assert.equal((await api('GET', '/admin/reports/revenue', { token: s.con })).status, 403);
});

test('owner map data: running buses with trail, route stops, company scoped, no tiles by default', { skip }, async () => {
  const map = await api('GET', '/admin/map', { token: s.owner });
  assert.equal(map.status, 200);
  assert.equal(map.json.tileUrl, null);
  assert.equal(map.json.buses.length, 1);
  const bus = map.json.buses[0];
  assert.equal(bus.registration, 'BUS 1');
  assert.equal(bus.status, 'moving');
  assert.ok(bus.trail.length >= 2);
  assert.deepEqual(Object.keys(bus.trail[0]).sort(), ['lat', 'lng']);
  assert.deepEqual(map.json.routes[bus.routeId].stops.map((x) => x.name), ['Mbabane', 'Manzini', 'Nhlangano']);

  assert.deepEqual((await api('GET', '/admin/map', { token: s.ownerB })).json, { buses: [], routes: {}, tileUrl: null, attribution: null });
  assert.equal((await api('GET', '/admin/map', { token: s.con })).status, 403);
  assert.equal((await api('GET', '/admin/map')).status, 401);
});

test('revenue can be grouped by day, week (Monday start) or month; totals agree', { skip }, async () => {
  const get = async (q) => (await api('GET', `/admin/reports/revenue${q}`, { token: s.owner })).json;
  const day = await get('');
  const week = await get('?period=week');
  const month = await get('?period=month');

  assert.equal(day.period, 'day');
  assert.equal(week.period, 'week');
  assert.match(week.byPeriod[0].name, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(new Date(`${week.byPeriod[0].name}T00:00:00Z`).getUTCDay(), 1);
  assert.match(month.byPeriod[0].name, /^\d{4}-\d{2}$/);
  for (const r of [week, month]) {
    assert.equal(r.totals.expectedCents, day.totals.expectedCents);
    assert.equal(r.byPeriod.reduce((n, x) => n + x.expectedCents, 0), day.totals.expectedCents);
  }
  assert.equal((await api('GET', '/admin/reports/revenue?period=year', { token: s.owner })).status, 400);
});

test('owner payments list: newest first, totals by method, limit, company scoped, owner only', { skip }, async () => {
  const r = (await api('GET', '/admin/payments', { token: s.owner })).json;
  assert.ok(r.payments.length >= 1);
  const p = r.payments[0];
  assert.deepEqual([p.registration, p.recordedBy, p.method, p.ticketNo.startsWith('TK')], ['BUS 1', 'Con A', 'cash', true]);
  assert.equal(r.totals.count, r.payments.length);
  assert.equal(r.totals.byMethod.cash.amountCents, r.totals.amountCents);
  assert.equal(r.truncated, false);

  const one = (await api('GET', '/admin/payments?limit=1', { token: s.owner })).json;
  assert.equal(one.payments.length, 1);
  assert.equal(one.truncated, r.payments.length > 1, 'truncated only when more payments exist than the limit');
  assert.equal((await api('GET', '/admin/payments?limit=0', { token: s.owner })).status, 400);
  assert.equal((await api('GET', '/admin/payments?limit=abc', { token: s.owner })).status, 400);
  assert.equal((await api('GET', '/admin/payments?from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z', { token: s.owner })).status, 400);
  assert.equal((await api('GET', '/admin/payments?from=2020-01-01T00:00:00Z&to=2020-02-01T00:00:00Z', { token: s.owner })).json.payments.length, 0);
  assert.deepEqual((await api('GET', '/admin/payments', { token: s.ownerB })).json.payments, []);
  assert.equal((await api('GET', '/admin/payments', { token: s.con })).status, 403);
});
