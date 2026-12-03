import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_crew_test_${process.pid}`;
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
       (1,'owner','Owner A','owner@a.test',$1),
       (1,'conductor','Con One','c1@a.test',$1),
       (1,'conductor','Con Two','c2@a.test',$1),
       (2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO users(company_id, role, full_name) VALUES (1,'driver','Driver One'),(1,'driver','Driver Two'),(2,'driver','Foreign Driver')`);
  await db.query(`INSERT INTO buses(company_id, registration, seat_count) VALUES (1,'BUS 1',2),(1,'BUS 2',2)`);
  await db.query(`INSERT INTO seats(bus_id, seat_number, qr_token) VALUES (1,1,'a1'),(1,2,'a2'),(2,1,'b1'),(2,2,'b2')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R'),(1,'R2')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence) VALUES (1,1,1),(1,2,2),(2,1,1),(2,2,2)`);
  await db.end();

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (l) => (await api('POST', '/auth/login', { body: { login: l, password: PW } })).json.token;
  s.owner = await login('owner@a.test');
  s.c1 = await login('c1@a.test');
  s.c2 = await login('c2@a.test');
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

test('assigning a crew validates role, company and activity', { skip }, async () => {
  const staff = (await api('GET', '/admin/staff', { token: s.owner })).json;
  const id = (name) => staff.find((u) => u.fullName === name).id;
  s.ids = { c1: id('Con One'), c2: id('Con Two'), d1: id('Driver One'), d2: id('Driver Two') };
  const crew = (busId, body, token = s.owner) => api('PUT', `/admin/buses/${busId}/crew`, { token, body });

  assert.equal((await crew(1, { driverId: s.ids.c1 })).status, 422);
  assert.equal((await crew(1, { conductorIds: [s.ids.d1] })).status, 422);
  assert.equal((await crew(1, { driverId: 9999 })).status, 422);
  assert.equal((await crew(99, { driverId: s.ids.d1 })).status, 404);
  assert.equal((await crew(1, { driverId: s.ids.d1 }, s.ownerB)).status, 404);
  assert.equal((await crew(1, { driverId: s.ids.d1 }, s.c1)).status, 403);

  assert.equal((await crew(1, { driverId: s.ids.d1, conductorIds: [s.ids.c1] })).status, 204);
  const bus = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === 1);
  assert.deepEqual([bus.driverName, bus.conductors.map((c) => c.fullName)], ['Driver One', ['Con One']]);
});

test('a bus assigned to one conductor is hidden from and refused to another', { skip }, async () => {
  const opts1 = (await api('GET', '/setup-options', { token: s.c1 })).json;
  const opts2 = (await api('GET', '/setup-options', { token: s.c2 })).json;
  assert.deepEqual(opts1.buses.map((b) => b.registration), ['BUS 1', 'BUS 2']);
  assert.deepEqual(opts2.buses.map((b) => b.registration), ['BUS 2']);
  assert.deepEqual(opts1.drivers.map((d) => d.fullName), ['Driver One', 'Driver Two']);
  assert.equal(opts1.buses[0].driverId, s.ids.d1);

  const start = (token, body) => api('POST', '/trips', { token, body: { routeId: 1, direction: 'outbound', ...body } });
  const refused = await start(s.c2, { busId: 1 });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error, 'NOT_ASSIGNED');
});

test('the assigned driver is used by default and can be overridden; bad drivers are refused', { skip }, async () => {
  const start = (token, body) => api('POST', '/trips', { token, body: { routeId: 1, direction: 'outbound', ...body } });
  const t = await start(s.c1, { busId: 1 });
  assert.equal(t.status, 201);
  const fleet = (await api('GET', '/admin/fleet', { token: s.owner })).json;
  assert.equal(fleet.find((b) => b.busId === 1).driver, 'Driver One');
  await api('POST', `/trips/${t.json.id}/complete`, { token: s.c1 });

  const t2 = await start(s.c1, { busId: 1, driverId: s.ids.d2 });
  assert.equal((await api('GET', '/admin/fleet', { token: s.owner })).json.find((b) => b.busId === 1).driver, 'Driver Two');
  await api('POST', `/trips/${t2.json.id}/complete`, { token: s.c1 });

  assert.equal((await start(s.c1, { busId: 1, driverId: s.ids.c2 })).status, 404);
  assert.equal((await start(s.c1, { busId: 1, driverId: 9999 })).status, 404);
});

test('owners can start trips on any bus; clearing the assignment frees it', { skip }, async () => {
  const t = await api('POST', '/trips', { token: s.owner, body: { busId: 1, routeId: 1, direction: 'outbound' } });
  assert.equal(t.status, 201);
  await api('POST', `/trips/${t.json.id}/complete`, { token: s.owner });

  assert.equal((await api('PUT', '/admin/buses/1/crew', { token: s.owner, body: { driverId: null, conductorIds: [] } })).status, 204);
  assert.deepEqual((await api('GET', '/setup-options', { token: s.c2 })).json.buses.map((b) => b.registration), ['BUS 1', 'BUS 2']);
  const t2 = await api('POST', '/trips', { token: s.c2, body: { busId: 1, routeId: 1, direction: 'outbound' } });
  assert.equal(t2.status, 201);
  await api('POST', `/trips/${t2.json.id}/complete`, { token: s.c2 });
});

test('deactivated buses and routes disappear from the apps and cannot start trips', { skip }, async () => {
  assert.equal((await api('PUT', '/admin/buses/2/active', { token: s.owner, body: { active: false } })).status, 204);
  assert.equal((await api('PUT', '/admin/routes/2/active', { token: s.owner, body: { active: false } })).status, 204);
  const opts = (await api('GET', '/setup-options', { token: s.c1 })).json;
  assert.deepEqual(opts.buses.map((b) => b.registration), ['BUS 1']);
  assert.deepEqual(opts.routes.map((r) => r.name), ['R']);
  assert.equal((await api('POST', '/trips', { token: s.c1, body: { busId: 2, routeId: 1, direction: 'outbound' } })).status, 404);
  assert.equal((await api('POST', '/trips', { token: s.c1, body: { busId: 1, routeId: 2, direction: 'outbound' } })).status, 404);

  assert.equal((await api('PUT', '/admin/buses/2/active', { token: s.ownerB, body: { active: true } })).status, 404);
  assert.equal((await api('PUT', '/admin/buses/2/active', { token: s.owner, body: { active: 'yes' } })).status, 400);
  assert.equal((await api('PUT', '/admin/buses/2/active', { token: s.owner, body: { active: true } })).status, 204);
  assert.equal((await api('GET', '/setup-options', { token: s.c1 })).json.buses.length, 2);
  assert.equal((await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === 2).active, true);
});
