import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_admin_test_${process.pid}`;
const PW = 'test-only-password';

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
       (1,'owner','Owner A','owner@a.test',$1), (2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );
  await db.end();

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  s.a = (await api('POST', '/auth/login', { body: { login: 'owner@a.test', password: PW } })).json.token;
  s.b = (await api('POST', '/auth/login', { body: { login: 'owner@b.test', password: PW } })).json.token;
});

after(async () => {
  if (skip) return;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
});

test('admin endpoints need an owner/admin session', { skip }, async () => {
  assert.equal((await api('GET', '/admin/buses')).status, 401);
  const staff = await api('POST', '/admin/staff', { token: s.a, body: { role: 'conductor', fullName: 'Con', email: 'con@a.test', password: 'conductor-pass-1' } });
  assert.equal(staff.status, 201);
  const con = await api('POST', '/auth/login', { body: { login: 'con@a.test', password: 'conductor-pass-1' } });
  assert.equal((await api('GET', '/admin/buses', { token: con.json.token })).status, 403);
});

test('staff validation and uniqueness', { skip }, async () => {
  const post = (body) => api('POST', '/admin/staff', { token: s.a, body });
  assert.equal((await post({ role: 'conductor', fullName: 'X', email: 'x@a.test', password: 'short' })).json.error, 'BAD_INPUT');
  assert.equal((await post({ role: 'conductor', fullName: 'X', password: 'conductor-pass-1' })).json.error, 'BAD_INPUT');
  assert.equal((await post({ role: 'owner', fullName: 'X', email: 'x@a.test', password: 'conductor-pass-1' })).json.error, 'BAD_INPUT');
  assert.equal((await post({ role: 'conductor', fullName: 'Dup', email: 'CON@a.test', password: 'conductor-pass-1' })).json.error, 'USER_EXISTS');
  const driver = await post({ role: 'driver', fullName: 'Driver One', phone: '76000000' });
  assert.equal(driver.status, 201);
  s.driverId = driver.json.id;
  const list = await api('GET', '/admin/staff', { token: s.a });
  assert.ok(list.json.every((u) => !('passwordHash' in u) && !('password_hash' in u)));
  assert.equal((await api('PUT', `/admin/staff/${s.driverId}/active`, { token: s.b, body: { active: false } })).status, 404);
  assert.equal((await api('PUT', `/admin/staff/${s.driverId}/active`, { token: s.a, body: { active: false } })).status, 204);
});

test('bus creation generates unique seats with opaque QR tokens', { skip }, async () => {
  const bus = await api('POST', '/admin/buses', { token: s.a, body: { registration: 'SSD 473 AH', seatCount: 15, standingCapacity: 2 } });
  assert.equal(bus.status, 201);
  s.busId = bus.json.id;
  assert.equal((await api('POST', '/admin/buses', { token: s.a, body: { registration: 'SSD 473 AH', seatCount: 15 } })).json.error, 'BUS_EXISTS');
  assert.equal((await api('POST', '/admin/buses', { token: s.a, body: { registration: 'BAD', seatCount: 0 } })).json.error, 'BAD_INPUT');

  const seats = await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.a });
  assert.equal(seats.json.seats.length, 15);
  assert.equal(new Set(seats.json.seats.map((x) => x.qrToken)).size, 15);
  assert.deepEqual(seats.json.seats.map((x) => x.seatNumber), Array.from({ length: 15 }, (_, i) => i + 1));
  assert.equal((await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.b })).status, 404);

  assert.equal((await api('PUT', `/admin/buses/${s.busId}/seats/3/blocked`, { token: s.a, body: { blocked: true } })).status, 204);
  assert.equal((await api('PUT', `/admin/buses/${s.busId}/seats/3/blocked`, { token: s.b, body: { blocked: true } })).status, 404);
  assert.equal((await api('GET', '/admin/buses', { token: s.b })).json.length, 0);
});

test('stops, routes and fares', { skip }, async () => {
  const mk = async (name) => (await api('POST', '/admin/stops', { token: s.a, body: { name, latitude: -26.3, longitude: 31.1 } })).json.id;
  const [a, b, c] = [await mk('Mbabane'), await mk('Manzini'), await mk('Nhlangano')];
  assert.equal((await api('POST', '/admin/stops', { token: s.a, body: { name: 'Mbabane' } })).json.error, 'STOP_EXISTS');
  assert.equal((await api('POST', '/admin/stops', { token: s.a, body: { name: 'Far', latitude: 200 } })).json.error, 'BAD_INPUT');

  const route = (stops, name = 'Mbabane-Nhlangano') => api('POST', '/admin/routes', { token: s.a, body: { name, stops } });
  assert.equal((await route([{ stopId: a }, { stopId: a, distanceFromStartM: 5 }])).json.error, 'DUPLICATE_STOP');
  assert.equal((await route([{ stopId: a }, { stopId: 9999, distanceFromStartM: 5 }])).json.error, 'UNKNOWN_STOP');
  assert.equal((await route([{ stopId: a }, { stopId: b, distanceFromStartM: 50 }, { stopId: c, distanceFromStartM: 10 }])).json.error, 'BAD_INPUT');
  assert.equal((await route([{ stopId: a }])).json.error, 'BAD_INPUT');
  const ok = await route([{ stopId: a, distanceFromStartM: 0 }, { stopId: b, distanceFromStartM: 35000 }, { stopId: c, distanceFromStartM: 120000 }]);
  assert.equal(ok.status, 201);
  assert.equal((await route([{ stopId: a }, { stopId: b, distanceFromStartM: 1 }])).json.error, 'ROUTE_EXISTS');
  const rid = ok.json.id;

  const fare = (body) => api('POST', `/admin/routes/${rid}/fares`, { token: s.a, body });
  const first = await fare({ stopAId: a, stopBId: c, amountCents: 10000, effectiveFrom: '2026-01-01T00:00:00Z' });
  assert.equal(first.status, 201);
  assert.equal((await fare({ stopAId: c, stopBId: c, amountCents: 1 })).json.error, 'BAD_INPUT');
  assert.equal((await fare({ stopAId: a, stopBId: 9999, amountCents: 1 })).json.error, 'UNKNOWN_STOP');
  assert.equal((await fare({ stopAId: a, stopBId: c, amountCents: 12.5 })).json.error, 'BAD_INPUT');

  const raise = await fare({ stopAId: c, stopBId: a, amountCents: 11000, effectiveFrom: '2026-06-01T00:00:00Z' });
  assert.equal(raise.status, 201);
  assert.equal((await fare({ stopAId: a, stopBId: c, amountCents: 9000, effectiveFrom: '2026-03-01T00:00:00Z' })).json.error, 'FARE_OVERLAP');

  const list = (await api('GET', `/admin/routes/${rid}/fares`, { token: s.a })).json;
  assert.equal(list.length, 2);
  assert.equal(list[0].effectiveTo, '2026-06-01T00:00:00.000Z');
  assert.equal(list[1].effectiveTo, null);
  assert.equal((await api('GET', `/admin/routes/${rid}/fares`, { token: s.b })).status, 404);
  assert.equal((await api('POST', `/admin/routes/${rid}/fares`, { token: s.b, body: { stopAId: a, stopBId: c, amountCents: 1 } })).status, 404);

  const routes = (await api('GET', '/admin/routes', { token: s.a })).json;
  assert.deepEqual(routes[0].stops.map((x) => x.name), ['Mbabane', 'Manzini', 'Nhlangano']);
  s.route = { id: rid, a, b, c };
});

test('admin-built data drives a real trip end to end', { skip }, async () => {
  const con = (await api('POST', '/auth/login', { body: { login: 'con@a.test', password: 'conductor-pass-1' } })).json.token;
  const trip = await api('POST', '/trips', { token: con, body: { busId: s.busId, routeId: s.route.id, direction: 'outbound' } });
  assert.equal(trip.status, 201);

  const seats = (await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.a })).json.seats;
  const blocked = seats.find((x) => x.seatNumber === 3);
  const seat1 = seats.find((x) => x.seatNumber === 1);
  const issue = (seatId) => api('POST', `/trips/${trip.json.id}/tickets`, {
    token: con, body: { seatId, boardStopId: s.route.a, alightStopId: s.route.c, clientTicketId: randomUUID() },
  });
  assert.equal((await issue(blocked.id)).json.error, 'SEAT_BLOCKED');
  const t = await issue(seat1.id);
  assert.equal(t.status, 201);
  assert.equal(t.json.fareCents, 11000);

  const info = await api('GET', `/public/seats/${seat1.qrToken}`);
  assert.equal(info.json.seat.number, 1);
  assert.equal(info.json.stops.length, 3);
});

test('seat QR sheet: one link and QR image per seat, built from the public address, company scoped', { skip }, async () => {
  const qr = await api('GET', `/admin/buses/${s.busId}/qr`, { token: s.a });
  assert.equal(qr.status, 200);
  assert.equal(qr.json.registration, 'SSD 473 AH');
  assert.equal(qr.json.seats.length, 15);
  const seats = (await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.a })).json.seats;
  const first = qr.json.seats[0];
  assert.equal(first.seatNumber, 1);
  assert.ok(first.url.endsWith(`/s/${encodeURIComponent(seats[0].qrToken)}`), first.url);
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/s\//);
  assert.ok(first.svg.startsWith('<svg'));
  assert.ok(!/style=|<script/i.test(first.svg));
  assert.equal(new Set(qr.json.seats.map((x) => x.svg)).size, 15);
  assert.equal(qr.json.seats[2].blocked, true);

  process.env.PUBLIC_BASE_URL = 'https://tickets.example.test/';
  try {
    const configured = (await api('GET', `/admin/buses/${s.busId}/qr`, { token: s.a })).json.seats[0].url;
    assert.ok(configured.startsWith('https://tickets.example.test/s/'), configured);
  } finally {
    delete process.env.PUBLIC_BASE_URL;
  }

  assert.equal((await api('GET', `/admin/buses/${s.busId}/qr`, { token: s.b })).status, 404);
  assert.equal((await api('GET', `/admin/buses/${s.busId}/qr`)).status, 401);
});
