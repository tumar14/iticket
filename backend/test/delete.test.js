import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_delete_test_${process.pid}`;
const PW = 'test-only-password';

let server, base, admin, db;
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
  db = new pg.Client({ ...cfg, database: dbName });
  await db.connect();
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));

  process.env.PGDATABASE = dbName;
  const { hashPassword } = await import('../src/auth.js');
  const hash = await hashPassword(PW);
  await db.query(`INSERT INTO companies(name) VALUES ('Co A'),('Co B')`);
  await db.query(
    `INSERT INTO users(company_id, role, full_name, email, password_hash) VALUES
       (1,'owner','Owner A','owner@a.test',$1),(1,'conductor','Con A','con@a.test',$1),(2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );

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
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
});

const del = (path, token = s.owner) => api('DELETE', `/admin${path}`, { token });
const seat = (row, col) => ({ row, col });

async function network() {
  const stop = async (name) => (await api('POST', '/admin/stops', { token: s.owner, body: { name } })).json.id;
  s.a = await stop('Alpha');
  s.b = await stop('Bravo');
  s.c = await stop('Charlie');
  s.spare = await stop('Spare');
  const route = await api('POST', '/admin/routes', { token: s.owner, body: { name: 'R1', stops: [{ stopId: s.a, distanceFromStartM: 0 }, { stopId: s.b, distanceFromStartM: 5000 }, { stopId: s.c, distanceFromStartM: 9000 }] } });
  s.route = route.json.id;
  s.fare = (await api('POST', `/admin/routes/${s.route}/fares`, { token: s.owner, body: { stopAId: s.a, stopBId: s.b, amountCents: 1000, effectiveFrom: '2026-01-01T00:00:00Z' } })).json.id;
}

test('an unused bus is deleted with its seats and photo; others cannot touch it', { skip }, async () => {
  const bus = (await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'DEL 1', seats: [seat(1, 1), seat(1, 2)] } })).json;
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(50, 3)]);
  await fetch(`${base}/admin/buses/${bus.id}/photo`, { method: 'PUT', headers: { 'content-type': 'image/jpeg', authorization: `Bearer ${s.owner}` }, body: jpeg });
  assert.equal((await del(`/buses/${bus.id}`, s.ownerB)).status, 404);
  assert.equal((await del(`/buses/${bus.id}`, s.con)).status, 403);
  assert.equal((await api('DELETE', `/admin/buses/${bus.id}`)).status, 401);
  assert.equal((await del(`/buses/${bus.id}`)).status, 204);
  assert.equal((await api('GET', '/admin/buses', { token: s.owner })).json.some((b) => b.id === bus.id), false);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM seats WHERE bus_id = $1', [bus.id])).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM bus_photos WHERE bus_id = $1', [bus.id])).rows[0].n, 0);
  assert.equal((await del(`/buses/${bus.id}`)).status, 404);
  assert.equal((await del('/buses/abc')).status, 400);
  // The registration can be used again.
  assert.equal((await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'DEL 1', seatCount: 4 } })).status, 201);
});

test('a bus that has run a trip is refused with a pointer to Deactivate; the bus is left intact', { skip }, async () => {
  await network();
  const bus = (await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'RUN 1', seatCount: 4 } })).json;
  s.runBus = bus.id;
  const trip = await api('POST', '/trips', { token: s.owner, body: { busId: bus.id, routeId: s.route, direction: 'outbound' } });
  assert.equal(trip.status, 201, JSON.stringify(trip.json));
  s.trip = trip.json.id;
  const refused = await del(`/buses/${bus.id}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'IN_USE');
  assert.match(refused.json.message, /1 trip on record.*Deactivate/);
  assert.equal((await api('GET', '/admin/buses', { token: s.owner })).json.some((b) => b.id === bus.id), true);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM seats WHERE bus_id = $1', [bus.id])).rows[0].n, 4);
});

test('staff: an unused person is deleted and freed from their bus; people with history are refused', { skip }, async () => {
  const add = (body) => api('POST', '/admin/staff', { token: s.owner, body });
  const fresh = (await add({ role: 'driver', fullName: 'Spare Driver', phone: '+26876000111' })).json;
  const bus = (await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'CREW 1', seatCount: 4, driverId: fresh.id } })).json;
  assert.equal((await del(`/staff/${fresh.id}`, s.ownerB)).status, 404);
  assert.equal((await del(`/staff/${fresh.id}`, s.con)).status, 403);
  assert.equal((await del(`/staff/${fresh.id}`)).status, 204);
  const after = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === bus.id);
  assert.equal(after.driverId, null, 'the bus no longer points at the deleted driver');
  assert.equal((await api('GET', '/admin/staff', { token: s.owner })).json.some((u) => u.id === fresh.id), false);

  // A conductor with a trip on record (Con A ran the trip below) is kept.
  const conId = (await api('GET', '/admin/staff', { token: s.owner })).json.find((u) => u.fullName === 'Con A').id;
  const bus2 = (await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'CREW 2', seatCount: 4, conductorIds: [conId] } })).json;
  const trip = await api('POST', '/trips', { token: s.con, body: { busId: bus2.id, routeId: s.route, direction: 'outbound' } });
  assert.equal(trip.status, 201, JSON.stringify(trip.json));
  const refused = await del(`/staff/${conId}`);
  assert.equal(refused.status, 409);
  assert.match(refused.json.message, /Con A has trips.*Deactivate/);
  // Owners are not staff to delete here.
  const ownerId = (await api('GET', '/admin/staff', { token: s.owner })).json.find((u) => u.role === 'owner').id;
  assert.equal((await del(`/staff/${ownerId}`)).status, 404);
  await api('POST', `/trips/${trip.json.id}/complete`, { token: s.con });
});

test('stops: unused ones go; ones on a route or on tickets are refused with the route names', { skip }, async () => {
  assert.equal((await del(`/stops/${s.spare}`, s.ownerB)).status, 404);
  assert.equal((await del(`/stops/${s.spare}`)).status, 204);
  const used = await del(`/stops/${s.a}`);
  assert.equal(used.status, 409);
  assert.match(used.json.message, /Stop Alpha is on route R1\. Delete that route first\./);
  assert.equal((await api('GET', '/admin/stops', { token: s.owner })).json.some((x) => x.id === s.a), true);
});

test('fares: a fare with tickets is kept; a mistaken newest fare can be taken back and reopens the old one', { skip }, async () => {
  const fares = async () => (await api('GET', `/admin/routes/${s.route}/fares`, { token: s.owner })).json;
  const bus = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.registration === 'RUN 1');
  const token = (await api('GET', `/admin/buses/${bus.id}/seats`, { token: s.owner })).json.qrToken;
  const sold = await api('POST', `/public/buses/${token}/tickets`, { body: { seatNumber: 1, boardStopId: s.a, alightStopId: s.b, clientTicketId: randomUUID(), passengerName: 'Pax' } });
  assert.equal(sold.status, 201, JSON.stringify(sold.json));

  const refused = await del(`/routes/${s.route}/fares/${s.fare}`);
  assert.equal(refused.status, 409);
  assert.match(refused.json.message, /1 ticket was sold at this fare.*Set a new fare instead/);

  // A newer fare replaces it; taking the newer one back reopens the older one.
  const newer = (await api('POST', `/admin/routes/${s.route}/fares`, { token: s.owner, body: { stopAId: s.a, stopBId: s.b, amountCents: 1500, effectiveFrom: '2026-06-01T00:00:00Z' } })).json;
  assert.ok((await fares()).find((f) => f.id === s.fare).effectiveTo, 'old fare was closed');
  assert.equal((await del(`/routes/${s.route}/fares/${newer.id}`, s.ownerB)).status, 404);
  assert.equal((await del(`/routes/${s.route}/fares/${newer.id}`)).status, 204);
  const left = await fares();
  assert.deepEqual(left.map((f) => [f.id, f.effectiveTo]), [[s.fare, null]], 'the earlier fare is in force again');
  assert.equal((await del(`/routes/${s.route}/fares/${newer.id}`)).status, 404);
  assert.equal((await del(`/routes/${s.route}/fares/${s.fare}`, s.ownerB)).status, 404);
});

test('routes: one that has run is refused; an unused one is deleted with its stops list and fares', { skip }, async () => {
  const refused = await del(`/routes/${s.route}`);
  assert.equal(refused.status, 409);
  assert.match(refused.json.message, /Route R1 has \d+ trips? on record.*Deactivate/);

  const stops = (await api('GET', '/admin/stops', { token: s.owner })).json;
  const spare = (await api('POST', '/admin/stops', { token: s.owner, body: { name: 'Delta' } })).json.id;
  const r2 = (await api('POST', '/admin/routes', { token: s.owner, body: { name: 'R2', stops: [{ stopId: spare, distanceFromStartM: 0 }, { stopId: stops[0].id, distanceFromStartM: 1000 }] } })).json;
  await api('POST', `/admin/routes/${r2.id}/fares`, { token: s.owner, body: { stopAId: spare, stopBId: stops[0].id, amountCents: 500 } });
  assert.equal((await del(`/routes/${r2.id}`, s.ownerB)).status, 404);
  assert.equal((await del(`/routes/${r2.id}`)).status, 204);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM route_stops WHERE route_id = $1', [r2.id])).rows[0].n, 0);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM fare_rules WHERE route_id = $1', [r2.id])).rows[0].n, 0);
  // With the route gone, its stop can be deleted.
  assert.equal((await del(`/stops/${spare}`)).status, 204);
});
