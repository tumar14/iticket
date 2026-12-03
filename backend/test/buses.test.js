import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_buses_test_${process.pid}`;
const PW = 'test-only-password';

let server, base, admin;
const s = {};

async function api(method, path, { token, body, raw, type } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(raw ? { 'content-type': type } : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const isJson = (res.headers.get('content-type') ?? '').includes('json');
  return { status: res.status, headers: res.headers, buf, json: isJson && buf.length ? JSON.parse(buf.toString()) : null };
}

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50, 1)]);
const seat = (row, col, seatNumber) => (seatNumber == null ? { row, col } : { row, col, seatNumber });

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
       (1,'owner','Owner A','owner@a.test',$1),(1,'conductor','Con A','con@a.test',$1),(2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO users(company_id, role, full_name, phone) VALUES (1,'driver','Driver A','+26876000001'),(2,'driver','Driver B','+26876000002')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence, distance_from_start_m) VALUES (1,1,1,0),(1,2,2,10000)`);
  await db.query(`INSERT INTO fare_rules(route_id, stop_a_id, stop_b_id, amount_cents) VALUES (1,1,2,1000)`);
  await db.end();

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (l) => (await api('POST', '/auth/login', { body: { login: l, password: PW } })).json.token;
  s.owner = await login('owner@a.test');
  s.con = await login('con@a.test');
  s.ownerB = await login('owner@b.test');
  const staff = (await api('GET', '/admin/staff', { token: s.owner })).json;
  s.driver = staff.find((u) => u.role === 'driver').id;
  s.conductor = staff.find((u) => u.role === 'conductor').id;
  s.driverB = (await api('GET', '/admin/staff', { token: s.ownerB })).json.find((u) => u.role === 'driver').id;
});

after(async () => {
  if (skip) return;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
});

const post = (body, token = s.owner) => api('POST', '/admin/buses', { token, body });
const seatsOf = async (busId) => (await api('GET', `/admin/buses/${busId}/seats`, { token: s.owner })).json;
const grid = (seats) => seats.map((x) => [x.seatNumber, x.row, x.col]);

test('a bus is registered with its details, crew and a hand-drawn seat plan in one step', { skip }, async () => {
  const res = await post({
    registration: 'FULL 1', make: 'Toyota', model: 'Quantum', yearOfManufacture: 2019, standingCapacity: 2,
    driverId: s.driver, conductorIds: [s.conductor],
    seats: [seat(2, 4), seat(1, 1), seat(1, 2), seat(1, 4), seat(2, 1), seat(2, 2)],
  });
  assert.equal(res.status, 201);
  assert.deepEqual(
    { make: res.json.make, model: res.json.model, y: res.json.yearOfManufacture, n: res.json.seatCount, layout: res.json.layout, cols: res.json.layoutColumns, d: res.json.driverId, c: res.json.conductorIds },
    { make: 'Toyota', model: 'Quantum', y: 2019, n: 6, layout: 'custom', cols: 4, d: s.driver, c: [s.conductor] });
  s.full = res.json.id;
  // Numbered in reading order, whatever order the plan arrived in. The aisle is simply column 3.
  assert.deepEqual(grid((await seatsOf(s.full)).seats), [[1, 1, 1], [2, 1, 2], [3, 1, 4], [4, 2, 1], [5, 2, 2], [6, 2, 4]]);
  const list = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === s.full);
  assert.equal(list.driverName, 'Driver A');
  assert.equal(list.photoUrl, null);
});

test('registration checks: details, year, crew from another company, seat plans', { skip }, async () => {
  const bad = async (body, code = 400) => assert.equal((await post({ registration: `X${Math.random()}`.slice(0, 10), seatCount: 4, ...body })).status, code, JSON.stringify(body));
  await bad({ yearOfManufacture: 1900 });
  await bad({ yearOfManufacture: 2999 });
  await bad({ yearOfManufacture: 'old' });
  await bad({ make: 'x'.repeat(51) });
  await bad({ driverId: s.driverB }, 422);
  await bad({ conductorIds: [s.driver] }, 422);
  await bad({ seats: [] });
  await bad({ seats: [seat(1, 1), seat(1, 1)] });
  await bad({ seats: [seat(1, 10)] });
  await bad({ seats: [seat(0, 1)] });
  await bad({ seats: Array.from({ length: 121 }, (_, i) => seat(i % 40 + 1, Math.floor(i / 40) + 1)) });
  assert.equal((await post({ registration: 'FULL 1', seatCount: 4 })).status, 409);
  assert.equal((await post({ registration: 'NOPE', seatCount: 4 }, s.con)).status, 403);
  // The quick pattern still works and the width comes from it.
  const quick = await post({ registration: 'QUICK 1', seatCount: 5, layout: '3+2' });
  assert.equal(quick.json.layoutColumns, 6);
});

test('details can be edited; another company cannot touch the bus', { skip }, async () => {
  const body = { registration: 'FULL 1', make: 'Toyota', model: 'HiAce', yearOfManufacture: 2021, standingCapacity: 0 };
  const ok = await api('PUT', `/admin/buses/${s.full}`, { token: s.owner, body });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.model, 'HiAce');
  assert.equal((await api('PUT', `/admin/buses/${s.full}`, { token: s.ownerB, body })).status, 404);
  const other = (await post({ registration: 'OTHER 1', seatCount: 4 })).json;
  assert.equal((await api('PUT', `/admin/buses/${other.id}`, { token: s.owner, body })).json.error, 'BUS_EXISTS');
});

test('seat plan edit: remove a seat from a row, add a row, existing seats keep number and QR code', { skip }, async () => {
  const before = (await seatsOf(s.full)).seats;
  const tokenOf = (n, list) => list.find((x) => x.seatNumber === n).qrToken;
  // Seat 2 is taken out of row 1, a new row 3 with three seats is added.
  const plan = [seat(1, 1, 1), seat(1, 4, 3), seat(2, 1, 4), seat(2, 2, 5), seat(2, 4, 6), seat(3, 1), seat(3, 2), seat(3, 4)];
  assert.equal((await api('PUT', `/admin/buses/${s.full}/layout`, { token: s.owner, body: { seats: plan } })).status, 204);
  const after = await seatsOf(s.full);
  assert.deepEqual(grid(after.seats), [[1, 1, 1], [3, 1, 4], [4, 2, 1], [5, 2, 2], [6, 2, 4], [7, 3, 1], [8, 3, 2], [9, 3, 4]]);
  assert.equal(after.layout, 'custom');
  for (const n of [1, 3, 4, 5, 6]) assert.equal(tokenOf(n, after.seats), tokenOf(n, before), `seat ${n} kept its QR code`);
  const list = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === s.full);
  assert.equal(list.seatCount, 8);
});

test('seat plan edit is validated and company scoped', { skip }, async () => {
  const put = (body, token = s.owner) => api('PUT', `/admin/buses/${s.full}/layout`, { token, body });
  assert.equal((await put({ seats: [seat(1, 1, 99)] })).status, 422);
  assert.equal((await put({ seats: [seat(1, 1, 1), seat(1, 2, 1)] })).status, 400);
  assert.equal((await put({ seats: [seat(1, 1, 1)] }, s.ownerB)).status, 404);
  assert.equal((await put({ seats: [seat(1, 1, 1)] }, s.con)).status, 403);
  assert.equal((await put({ seats: [] })).status, 400);
  assert.equal((await seatsOf(s.full)).seats.length, 8, 'failed edits changed nothing');
});

test('a seat with ticket history cannot be removed, but can be moved; renumbering is refused after tickets', { skip }, async () => {
  await api('PUT', `/admin/buses/${s.full}/crew`, { token: s.owner, body: { driverId: null, standbyDriverId: null, conductorIds: [s.conductor] } });
  const trip = await api('POST', '/trips', { token: s.con, body: { busId: s.full, routeId: 1, direction: 'outbound' } });
  assert.equal(trip.status, 201, JSON.stringify(trip.json));
  const bus = await seatsOf(s.full);
  const sold = await api('POST', `/public/buses/${bus.qrToken}/tickets`, {
    body: { seatNumber: 4, boardStopId: 1, alightStopId: 2, clientTicketId: randomUUID(), passengerName: 'Pax' },
  });
  assert.equal(sold.status, 201, JSON.stringify(sold.json));
  assert.equal((await seatsOf(s.full)).seats.find((x) => x.seatNumber === 4).hasHistory, true);
  assert.equal((await seatsOf(s.full)).seats.find((x) => x.seatNumber === 5).hasHistory, false);

  const put = (seats, extra = {}) => api('PUT', `/admin/buses/${s.full}/layout`, { token: s.owner, body: { seats, ...extra } });
  const without4 = (await seatsOf(s.full)).seats.filter((x) => x.seatNumber !== 4).map((x) => seat(x.row, x.col, x.seatNumber));
  const refused = await put(without4);
  assert.equal(refused.status, 409);
  assert.equal(refused.json.error, 'SEAT_HAS_HISTORY');
  assert.match(refused.json.message, /Seat 4 has tickets/);

  const all = (await seatsOf(s.full)).seats.map((x) => seat(x.row, x.col, x.seatNumber));
  assert.equal((await put(all, { renumber: true })).json.error, 'CANNOT_RENUMBER');
  // Moving seat 4 to a new cell is fine, and its ticket still points at it.
  const moved = all.map((x) => (x.seatNumber === 4 ? seat(5, 1, 4) : x));
  assert.equal((await put(moved)).status, 204);
  assert.deepEqual((await seatsOf(s.full)).seats.find((x) => x.seatNumber === 4), { ...(await seatsOf(s.full)).seats.find((x) => x.seatNumber === 4), row: 5, col: 1 });
  // The passenger seat map follows the new plan.
  const map = (await api('GET', `/public/buses/${bus.qrToken}`)).json;
  assert.deepEqual(map.seats.find((x) => x.seatNumber === 4).row, 5);
  assert.equal(map.columns, 4);
  await api('POST', `/trips/${trip.json.id}/complete`, { token: s.con });
});

test('seats can be renumbered in reading order while a bus has no tickets', { skip }, async () => {
  const bus = (await post({ registration: 'RENUM 1', seats: [seat(1, 1), seat(1, 2), seat(2, 1), seat(2, 2)] })).json;
  const before = (await seatsOf(bus.id)).seats;
  // Remove seat 2 (leaving 1, 3, 4) and add a seat at the front of row 1's right side.
  const plan = [seat(1, 1, 1), seat(1, 3), seat(2, 1, 3), seat(2, 2, 4)];
  assert.equal((await api('PUT', `/admin/buses/${bus.id}/layout`, { token: s.owner, body: { seats: plan } })).status, 204);
  assert.deepEqual(grid((await seatsOf(bus.id)).seats).map((x) => x[0]), [1, 3, 4, 5], 'numbers stay; the new seat takes the next free number');
  assert.equal((await api('PUT', `/admin/buses/${bus.id}/layout`, { token: s.owner, body: { seats: plan.map((x, i) => (i === 1 ? seat(1, 3, 5) : x)), renumber: true } })).status, 204);
  const after = (await seatsOf(bus.id)).seats;
  assert.deepEqual(grid(after), [[1, 1, 1], [2, 1, 3], [3, 2, 1], [4, 2, 2]]);
  assert.equal(after[0].qrToken, before[0].qrToken);
});

test('a pattern can still be applied to a bus whose seat numbers have gaps', { skip }, async () => {
  const bus = (await post({ registration: 'GAP 1', seats: [seat(1, 1), seat(1, 2), seat(1, 3), seat(1, 4)] })).json;
  await api('PUT', `/admin/buses/${bus.id}/layout`, { token: s.owner, body: { seats: [seat(1, 1, 1), seat(1, 2, 3), seat(1, 3, 4)] } });
  assert.equal((await api('PUT', `/admin/buses/${bus.id}/layout`, { token: s.owner, body: { layout: '2+1' } })).status, 204);
  const after = await seatsOf(bus.id);
  assert.deepEqual(grid(after.seats), [[1, 1, 1], [3, 1, 2], [4, 1, 4]]);
  assert.equal(after.layoutColumns, 4);
  assert.equal(after.layout, '2+1');
});

test('bus photo: upload, replace, served by the door token, validated, removed', { skip }, async () => {
  const put = (raw, type, token = s.owner, id = s.full) => api('PUT', `/admin/buses/${id}/photo`, { token, raw, type });
  assert.equal((await put(JPEG, 'image/jpeg')).status, 204);
  const list = () => api('GET', '/admin/buses', { token: s.owner }).then((r) => r.json.find((b) => b.id === s.full));
  const url = (await list()).photoUrl;
  assert.match(url, /^\/bus-photo\/[\w-]+\?v=\d+$/);
  const got = await api('GET', url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(got.buf.equals(JPEG));
  assert.equal((await put(PNG, 'image/png')).status, 204);
  assert.equal((await api('GET', url)).headers.get('content-type'), 'image/png');

  assert.equal((await put(Buffer.from('<svg onload=alert(1)>'), 'image/jpeg')).json.error, 'BAD_IMAGE', 'bytes, not the claimed type, decide');
  assert.equal((await put(Buffer.from('<svg/>'), 'image/svg+xml')).status, 415);
  assert.equal((await put(Buffer.alloc(3 * 1024 * 1024, 1), 'image/jpeg')).status, 413);
  assert.equal((await put(JPEG, 'image/jpeg', s.ownerB)).status, 404);
  assert.equal((await put(JPEG, 'image/jpeg', s.con)).status, 403);
  assert.equal((await api('GET', '/bus-photo/not-a-token')).status, 404);

  assert.equal((await api('DELETE', `/admin/buses/${s.full}/photo`, { token: s.ownerB })).status, 404);
  assert.equal((await api('DELETE', `/admin/buses/${s.full}/photo`, { token: s.owner })).status, 204);
  assert.equal((await list()).photoUrl, null);
  assert.equal((await api('GET', url)).status, 404);
});

test('the door page data carries the photo address once a photo exists', { skip }, async () => {
  const bus = (await seatsOf(s.full));
  await api('PUT', `/admin/buses/${s.full}/photo`, { token: s.owner, raw: JPEG, type: 'image/jpeg' });
  const trip = await api('POST', '/trips', { token: s.con, body: { busId: s.full, routeId: 1, direction: 'outbound' } });
  const map = (await api('GET', `/public/buses/${bus.qrToken}`)).json;
  assert.match(map.bus.photoUrl, /^\/bus-photo\//);
  await api('POST', `/trips/${trip.json.id}/complete`, { token: s.con });
});

test('staff: list shows the assigned bus; edit contact; reset password signs the conductor out; assign from the staff side', { skip }, async () => {
  const list = async () => (await api('GET', '/admin/staff', { token: s.owner })).json;
  assert.equal((await list()).find((u) => u.id === s.conductor).busRegistration, 'FULL 1');

  const edit = await api('PUT', `/admin/staff/${s.driver}`, { token: s.owner, body: { fullName: 'Driver Renamed', phone: '+26876111222', email: 'driver@a.test' } });
  assert.equal(edit.status, 200);
  assert.equal(edit.json.fullName, 'Driver Renamed');
  assert.equal((await api('PUT', `/admin/staff/${s.driver}`, { token: s.owner, body: { fullName: '' } })).status, 400);
  assert.equal((await api('PUT', `/admin/staff/${s.conductor}`, { token: s.owner, body: { fullName: 'Con A' } })).status, 400, 'a conductor keeps a way to sign in');
  assert.equal((await api('PUT', `/admin/staff/${s.driver}`, { token: s.ownerB, body: { fullName: 'x', phone: '1' } })).status, 404);
  assert.equal((await api('PUT', `/admin/staff/${s.conductor}`, { token: s.owner, body: { fullName: 'Con A', email: 'driver@a.test' } })).json.error, 'USER_EXISTS');

  assert.equal((await api('PUT', `/admin/staff/${s.conductor}/password`, { token: s.owner, body: { password: 'short' } })).status, 400);
  assert.equal((await api('PUT', `/admin/staff/${s.driver}/password`, { token: s.owner, body: { password: 'a-long-new-password' } })).json.error, 'NO_SIGN_IN');
  assert.equal((await api('GET', '/admin/staff', { token: s.con })).status, 403);
  assert.equal((await api('GET', '/trips/1/dashboard', { token: s.con })).status !== 401, true, 'session works before the reset');
  assert.equal((await api('PUT', `/admin/staff/${s.conductor}/password`, { token: s.owner, body: { password: 'a-long-new-password' } })).status, 204);
  assert.equal((await api('GET', '/trips/1/dashboard', { token: s.con })).status, 401, 'old session is gone');
  assert.equal((await api('POST', '/auth/login', { body: { login: 'con@a.test', password: PW } })).status, 401);
  const relog = await api('POST', '/auth/login', { body: { login: 'con@a.test', password: 'a-long-new-password' } });
  assert.equal(relog.status, 200);
  s.con = relog.json.token;

  // Assign the driver to FULL 1 from the staff side: they take the driver place on that bus.
  assert.equal((await api('PUT', `/admin/staff/${s.driver}/bus`, { token: s.owner, body: { busId: s.full } })).status, 204);
  assert.equal((await list()).find((u) => u.id === s.driver).busRegistration, 'FULL 1');
  // Moving them to another bus frees the first one.
  const other = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.registration === 'OTHER 1');
  await api('PUT', `/admin/staff/${s.driver}/bus`, { token: s.owner, body: { busId: other.id } });
  const buses = (await api('GET', '/admin/buses', { token: s.owner })).json;
  assert.equal(buses.find((b) => b.id === s.full).driverId, null);
  assert.equal(buses.find((b) => b.id === other.id).driverId, s.driver);
  assert.equal((await api('PUT', `/admin/staff/${s.driver}/bus`, { token: s.ownerB, body: { busId: other.id } })).status, 404);
  assert.equal((await api('PUT', `/admin/staff/${s.driverB}/bus`, { token: s.owner, body: { busId: other.id } })).status, 404);
  assert.equal((await api('PUT', `/admin/staff/${s.driver}/bus`, { token: s.owner, body: { busId: 99999 } })).status, 404);
  await api('PUT', `/admin/staff/${s.driver}/bus`, { token: s.owner, body: { busId: null } });
  assert.equal((await list()).find((u) => u.id === s.driver).busRegistration, null);
});

test('deactivating a conductor frees their bus and ends their sessions', { skip }, async () => {
  assert.equal((await api('PUT', `/admin/staff/${s.conductor}/active`, { token: s.owner, body: { active: false } })).status, 204);
  const bus = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === s.full);
  assert.deepEqual(bus.conductors, [], 'the bus is not locked to someone who can no longer sign in');
  assert.equal((await api('GET', '/trips/1/dashboard', { token: s.con })).status, 401);
  assert.equal((await api('PUT', `/admin/staff/${s.conductor}/bus`, { token: s.owner, body: { busId: s.full } })).json.error, 'USER_INACTIVE');
  await api('PUT', `/admin/staff/${s.conductor}/active`, { token: s.owner, body: { active: true } });
});

test('new staff can be added with an email or phone; duplicates are refused', { skip }, async () => {
  const add = (body) => api('POST', '/admin/staff', { token: s.owner, body });
  assert.equal((await add({ role: 'driver', fullName: 'D2', phone: '+26876999999' })).status, 201);
  assert.equal((await add({ role: 'driver', fullName: 'D3', phone: '+26876999999' })).json.error, 'USER_EXISTS');
  assert.equal((await add({ role: 'conductor', fullName: 'C2', email: 'c2@a.test', password: 'long-enough-pass' })).status, 201);
});
