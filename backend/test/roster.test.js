import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_roster_test_${process.pid}`;
const oldDbName = `iticket_rostermig_test_${process.pid}`;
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
const migrations = new URL('../db/migrations/', import.meta.url);
const files = async () => (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort();

before(async () => {
  if (skip) return;
  const cfg = { host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER };
  admin = new pg.Client({ ...cfg, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  db = new pg.Client({ ...cfg, database: dbName });
  await db.connect();
  for (const f of await files()) await db.query(await readFile(new URL(f, migrations), 'utf8'));

  process.env.PGDATABASE = dbName;
  const { hashPassword } = await import('../src/auth.js');
  const hash = await hashPassword(PW);
  await db.query(`INSERT INTO companies(name) VALUES ('Co A'),('Co B')`);
  await db.query(
    `INSERT INTO users(company_id, role, full_name, email, password_hash) VALUES
       (1,'owner','Owner A','owner@a.test',$1),(1,'conductor','Con 1','c1@a.test',$1),(1,'conductor','Con 2','c2@a.test',$1),
       (1,'conductor','Con 3','c3@a.test',$1),(2,'owner','Owner B','owner@b.test',$1),(2,'conductor','Con B','cb@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO users(company_id, role, full_name, phone) VALUES (1,'driver','Main Driver','+26870000001'),(1,'driver','Standby Driver','+26870000002'),(1,'driver','Third Driver','+26870000003'),(2,'driver','Driver B','+26870000009')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence, distance_from_start_m) VALUES (1,1,1,0),(1,2,2,10000)`);

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (l) => (await api('POST', '/auth/login', { body: { login: l, password: PW } })).json.token;
  s.owner = await login('owner@a.test');
  s.ownerB = await login('owner@b.test');
  for (const n of [1, 2, 3]) s[`c${n}`] = await login(`c${n}@a.test`);
  const staff = (await api('GET', '/admin/staff', { token: s.owner })).json;
  const id = (name) => staff.find((u) => u.fullName === name).id;
  Object.assign(s, { con1: id('Con 1'), con2: id('Con 2'), con3: id('Con 3'), main: id('Main Driver'), standby: id('Standby Driver'), third: id('Third Driver') });
  s.driverB = (await api('GET', '/admin/staff', { token: s.ownerB })).json.find((u) => u.role === 'driver').id;
  s.conB = (await api('GET', '/admin/staff', { token: s.ownerB })).json.find((u) => u.role === 'conductor').id;
});

after(async () => {
  if (skip) return;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`DROP DATABASE IF EXISTS ${oldDbName}`);
  await admin.end();
});

const buses = async () => (await api('GET', '/admin/buses', { token: s.owner })).json;
const names = (list) => list.map((c) => c.fullName);

test('a bus is created with a main driver, a standby driver and several conductors', { skip }, async () => {
  const res = await api('POST', '/admin/buses', { token: s.owner, body: {
    registration: 'TEAM 1', seatCount: 4, driverId: s.main, standbyDriverId: s.standby, conductorIds: [s.con1, s.con2],
  } });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.deepEqual([res.json.driverId, res.json.standbyDriverId, res.json.conductorIds], [s.main, s.standby, [s.con1, s.con2]]);
  s.bus = res.json.id;
  const listed = (await buses()).find((b) => b.id === s.bus);
  assert.equal(listed.driverName, 'Main Driver');
  assert.equal(listed.standbyDriverName, 'Standby Driver');
  assert.deepEqual(names(listed.conductors), ['Con 1', 'Con 2']);
});

test('crew validation: roles, company, duplicates, the same person as main and standby', { skip }, async () => {
  const mk = (body) => api('POST', '/admin/buses', { token: s.owner, body: { registration: `V ${Math.random()}`.slice(0, 12), seatCount: 4, ...body } });
  assert.equal((await mk({ driverId: s.main, standbyDriverId: s.main })).json.error, 'SAME_DRIVER');
  assert.equal((await mk({ standbyDriverId: s.con1 })).json.error, 'STANDBY_NOT_FOUND', 'a conductor cannot be a standby driver');
  assert.equal((await mk({ standbyDriverId: s.driverB })).status, 422, 'another company');
  assert.equal((await mk({ conductorIds: [s.conB] })).json.error, 'CONDUCTOR_NOT_FOUND');
  assert.equal((await mk({ conductorIds: [s.main] })).json.error, 'CONDUCTOR_NOT_FOUND');
  assert.equal((await mk({ conductorIds: [s.con1, s.con1] })).status, 400, 'the same person twice');
  assert.equal((await mk({ conductorIds: 'x' })).status, 400);
  assert.equal((await mk({ conductorIds: Array.from({ length: 11 }, (_, i) => i + 1) })).status, 400, 'at most 10 conductors');
  assert.equal((await mk({ conductorIds: [] })).status, 201, 'none is fine');
});

test('the crew is replaced as a whole; the standby driver and conductors can be added and removed', { skip }, async () => {
  const put = (body, token = s.owner) => api('PUT', `/admin/buses/${s.bus}/crew`, { token, body });
  assert.equal((await put({ driverId: s.main, standbyDriverId: s.standby, conductorIds: [s.con1, s.con2, s.con3] })).status, 204);
  assert.deepEqual(names((await buses()).find((b) => b.id === s.bus).conductors), ['Con 1', 'Con 2', 'Con 3']);
  assert.equal((await put({ driverId: s.main, standbyDriverId: s.standby, conductorIds: [s.con2] })).status, 204);
  assert.deepEqual(names((await buses()).find((b) => b.id === s.bus).conductors), ['Con 2']);
  assert.equal((await put({ driverId: s.standby, standbyDriverId: s.standby, conductorIds: [] })).json.error, 'SAME_DRIVER');
  assert.equal((await put({ driverId: s.main, standbyDriverId: s.standby, conductorIds: [s.con1] }, s.ownerB)).status, 404);
  assert.equal((await put({ driverId: s.main, standbyDriverId: s.standby, conductorIds: [s.con1] }, s.c1)).status, 403);
  assert.equal((await put({ driverId: s.main, standbyDriverId: null, conductorIds: [s.con1, s.con2] })).status, 204);
  const b = (await buses()).find((x) => x.id === s.bus);
  assert.equal(b.standbyDriverId, null);
  assert.deepEqual(names(b.conductors), ['Con 1', 'Con 2']);
});

test('any assigned conductor may start the bus; one who is not assigned may not and does not see it', { skip }, async () => {
  const start = (token, body = {}) => api('POST', '/trips', { token, body: { busId: s.bus, routeId: 1, direction: 'outbound', ...body } });
  const seen = async (token) => (await api('GET', '/setup-options', { token })).json.buses.map((b) => b.registration);
  assert.ok((await seen(s.c1)).includes('TEAM 1'));
  assert.ok((await seen(s.c2)).includes('TEAM 1'));
  assert.ok(!(await seen(s.c3)).includes('TEAM 1'), 'Con 3 is not on this bus');

  const outsider = await start(s.c3);
  assert.equal(outsider.status, 403);
  assert.equal(outsider.json.error, 'NOT_ASSIGNED');
  const first = await start(s.c1);
  assert.equal(first.status, 201, JSON.stringify(first.json));
  assert.equal((await start(s.c2)).json.error, 'BUS_BUSY', 'only one trip at a time, whoever starts it');
  await api('POST', `/trips/${first.json.id}/complete`, { token: s.c1 });
  const second = await start(s.c2);
  assert.equal(second.status, 201, 'the second conductor can run it after the first');
  await api('POST', `/trips/${second.json.id}/complete`, { token: s.c2 });
});

test('a conductor reports faults on any bus they are assigned to', { skip }, async () => {
  const report = (token) => api('POST', `/buses/${s.bus}/faults`, { token, body: { severity: 'minor', description: 'Rattle' } });
  assert.equal((await report(s.c1)).status, 201);
  assert.equal((await report(s.c2)).status, 201);
  assert.equal((await report(s.c3)).json.error, 'NOT_YOUR_BUS');
});

test('the standby driver is offered with the bus and can be chosen when starting a trip', { skip }, async () => {
  const opt = (await api('GET', '/setup-options', { token: s.c1 })).json.buses.find((b) => b.id === s.bus);
  assert.equal(opt.driverId, s.main);
  await api('PUT', `/admin/buses/${s.bus}/crew`, { token: s.owner, body: { driverId: s.main, standbyDriverId: s.standby, conductorIds: [s.con1, s.con2] } });
  const withStandby = (await api('GET', '/setup-options', { token: s.c1 })).json.buses.find((b) => b.id === s.bus);
  assert.equal(withStandby.standbyDriverId, s.standby);
  const trip = await api('POST', '/trips', { token: s.c1, body: { busId: s.bus, routeId: 1, direction: 'outbound', driverId: s.standby } });
  assert.equal(trip.status, 201);
  const fleet = (await api('GET', '/admin/fleet', { token: s.owner })).json.find((b) => b.busId === s.bus);
  assert.equal(fleet.driver, 'Standby Driver');
  await api('POST', `/trips/${trip.json.id}/complete`, { token: s.c1 });
});

test('staff side: conductors join a bus, drivers take the main or standby place, people move rather than duplicate', { skip }, async () => {
  const assign = (id, body, token = s.owner) => api('PUT', `/admin/staff/${id}/bus`, { token, body });
  const staff = async () => (await api('GET', '/admin/staff', { token: s.owner })).json;
  const row = async (id) => (await staff()).find((u) => u.id === id);

  assert.equal((await assign(s.con3, { busId: s.bus })).status, 204);
  assert.deepEqual(names((await buses()).find((b) => b.id === s.bus).conductors), ['Con 1', 'Con 2', 'Con 3'], 'joined, nobody displaced');
  assert.deepEqual([(await row(s.con3)).busRegistration, (await row(s.con3)).busRole], ['TEAM 1', 'conductor']);

  const other = (await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'TEAM 2', seatCount: 4 } })).json;
  assert.equal((await assign(s.con3, { busId: other.id })).status, 204);
  assert.deepEqual(names((await buses()).find((b) => b.id === s.bus).conductors), ['Con 1', 'Con 2'], 'moved off the first bus');
  assert.deepEqual(names((await buses()).find((b) => b.id === other.id).conductors), ['Con 3']);

  // Drivers: standby, then main, replacing the holder of the place
  assert.equal((await assign(s.third, { busId: other.id, standby: true })).status, 204);
  assert.deepEqual([(await row(s.third)).busRegistration, (await row(s.third)).busRole], ['TEAM 2', 'standby']);
  assert.equal((await assign(s.standby, { busId: other.id, standby: true })).status, 204);
  let b2 = (await buses()).find((b) => b.id === other.id);
  assert.equal(b2.standbyDriverId, s.standby, 'the new standby driver replaced the old one');
  assert.equal((await row(s.third)).busRegistration, null);
  assert.equal((await buses()).find((b) => b.id === s.bus).standbyDriverId, null, 'and left their previous bus');
  assert.equal((await assign(s.main, { busId: other.id })).status, 204);
  b2 = (await buses()).find((b) => b.id === other.id);
  assert.deepEqual([b2.driverId, b2.standbyDriverId], [s.main, s.standby]);

  assert.equal((await assign(s.con1, { busId: other.id, standby: true })).json.error, 'NOT_A_DRIVER');
  assert.equal((await assign(s.con1, { busId: other.id, standby: 'yes' })).status, 400);
  assert.equal((await assign(s.con1, { busId: 99999 })).status, 404);
  assert.equal((await assign(s.con1, { busId: other.id }, s.ownerB)).status, 404);
  assert.equal((await assign(s.con1, { busId: null })).status, 204);
  assert.equal((await row(s.con1)).busRegistration, null);
  s.other = other.id;
});

test('deactivating or deleting a person takes them off every bus they were on', { skip }, async () => {
  assert.equal((await api('PUT', `/admin/staff/${s.standby}/active`, { token: s.owner, body: { active: false } })).status, 204);
  assert.equal((await buses()).find((b) => b.id === s.other).standbyDriverId, null);
  await api('PUT', `/admin/staff/${s.standby}/active`, { token: s.owner, body: { active: true } });

  assert.equal((await api('PUT', `/admin/staff/${s.con3}/active`, { token: s.owner, body: { active: false } })).status, 204);
  assert.deepEqual((await buses()).find((b) => b.id === s.other).conductors, []);
  assert.equal((await api('PUT', `/admin/staff/${s.con3}/bus`, { token: s.owner, body: { busId: s.other } })).json.error, 'USER_INACTIVE');

  // Con 3 never ran a trip, so can be deleted. They were already off their bus; delete someone who is still on one.
  assert.equal((await api('PUT', `/admin/staff/${s.con1}/bus`, { token: s.owner, body: { busId: s.other } })).status, 204);
  const del = await api('DELETE', `/admin/staff/${s.con3}`, { token: s.owner });
  assert.equal(del.status, 204);
  assert.deepEqual(names((await buses()).find((b) => b.id === s.other).conductors), ['Con 1'], 'deleting one conductor leaves the others');
  const refused = await api('DELETE', `/admin/staff/${s.main}`, { token: s.owner });
  assert.equal(refused.status, 409, 'a driver who drove trips stays on record');
  await api('PUT', `/admin/staff/${s.third}/bus`, { token: s.owner, body: { busId: s.other } });
  assert.equal((await api('DELETE', `/admin/staff/${s.third}`, { token: s.owner })).status, 204, 'a driver with no trips can be deleted');
  assert.equal((await buses()).find((b) => b.id === s.other).driverId, null, 'and the bus no longer points at them');
});

test('deleting a bus removes its conductor list; the people stay', { skip }, async () => {
  const b = (await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'GONE 1', seatCount: 4, conductorIds: [s.con2] } })).json;
  assert.equal((await db.query('SELECT count(*)::int AS n FROM bus_conductors WHERE bus_id = $1', [b.id])).rows[0].n, 1);
  assert.equal((await api('DELETE', `/admin/buses/${b.id}`, { token: s.owner })).status, 204);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM bus_conductors WHERE bus_id = $1', [b.id])).rows[0].n, 0);
  assert.ok((await api('GET', '/admin/staff', { token: s.owner })).json.some((u) => u.id === s.con2));
});

test('migration 010 keeps existing conductor assignments', { skip }, async () => {
  const cfg = { host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER };
  await admin.query(`CREATE DATABASE ${oldDbName}`);
  const old = new pg.Client({ ...cfg, database: oldDbName });
  await old.connect();
  const all = await files();
  for (const f of all.filter((n) => n < '010')) await old.query(await readFile(new URL(f, migrations), 'utf8'));
  await old.query(`INSERT INTO companies(name) VALUES ('Old Co')`);
  await old.query(`INSERT INTO users(company_id, role, full_name, email) VALUES (1,'conductor','Old Con','old@x.test'),(1,'driver','Old Driver',NULL)`);
  await old.query(`INSERT INTO buses(company_id, registration, seat_count, driver_id, conductor_id) VALUES (1,'OLD 1',4,2,1),(1,'OLD 2',4,NULL,NULL)`);
  await old.query(await readFile(new URL('010_crew_roster.sql', migrations), 'utf8'));
  const rows = (await old.query('SELECT bus_id, user_id FROM bus_conductors')).rows;
  assert.deepEqual(rows, [{ bus_id: 1, user_id: 1 }]);
  const cols = (await old.query(`SELECT column_name FROM information_schema.columns WHERE table_name = 'buses' AND column_name IN ('conductor_id', 'standby_driver_id') ORDER BY 1`)).rows;
  assert.deepEqual(cols.map((c) => c.column_name), ['standby_driver_id']);
  assert.equal((await old.query('SELECT driver_id FROM buses WHERE id = 1')).rows[0].driver_id, 2, 'the main driver is untouched');
  await old.end();
});
