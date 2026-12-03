import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_seatmap_test_${process.pid}`;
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
       (1,'owner','Owner A','owner@a.test',$1),(1,'conductor','Con A','con@a.test',$1),(2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B'),(1,'C')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence, distance_from_start_m) VALUES (1,1,1,0),(1,2,2,10000),(1,3,3,30000)`);
  await db.query(`INSERT INTO fare_rules(route_id, stop_a_id, stop_b_id, amount_cents) VALUES (1,1,2,1000),(1,1,3,3000),(1,2,3,2500)`);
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

test('buses get a layout: default 2+2, chosen patterns, invalid ones refused; seats carry row and column', { skip }, async () => {
  const mk = (body) => api('POST', '/admin/buses', { token: s.owner, body });
  const def = await mk({ registration: 'DEF 1', seatCount: 6 });
  assert.equal(def.json.layout, '2+2');
  const seats = (await api('GET', `/admin/buses/${def.json.id}/seats`, { token: s.owner })).json.seats;
  assert.deepEqual(seats.map((x) => [x.seatNumber, x.row, x.col]), [[1, 1, 1], [2, 1, 2], [3, 1, 4], [4, 1, 5], [5, 2, 1], [6, 2, 2]]);

  const mini = await mk({ registration: 'MINI 1', seatCount: 4, layout: '2+1' });
  assert.equal(mini.status, 201);
  s.busId = mini.json.id;
  const mseats = (await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.owner })).json.seats;
  assert.deepEqual(mseats.map((x) => [x.row, x.col]), [[1, 1], [1, 2], [1, 4], [2, 1]]);
  s.busToken = (await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.owner })).json.qrToken;
  assert.ok(s.busToken.length >= 16);

  assert.equal((await mk({ registration: 'BAD 1', seatCount: 4, layout: '9+9' })).status, 400);
  assert.equal((await mk({ registration: 'BAD 2', seatCount: 4, layout: 'x' })).status, 400);
  const list = (await api('GET', '/admin/buses', { token: s.owner })).json;
  assert.equal(list.find((b) => b.registration === 'MINI 1').layout, '2+1');
});

test('changing the layout moves seats but keeps ids and QR tokens; company scoped', { skip }, async () => {
  const before = (await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.owner })).json.seats;
  assert.equal((await api('PUT', `/admin/buses/${s.busId}/layout`, { token: s.owner, body: { layout: '1+2' } })).status, 204);
  const after = (await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.owner })).json;
  assert.equal(after.layout, '1+2');
  assert.deepEqual(after.seats.map((x) => [x.row, x.col]), [[1, 1], [1, 3], [1, 4], [2, 1]]);
  assert.deepEqual(after.seats.map((x) => [x.id, x.qrToken]), before.map((x) => [x.id, x.qrToken]));
  assert.equal((await api('PUT', `/admin/buses/${s.busId}/layout`, { token: s.owner, body: { layout: '7+7' } })).status, 400);
  assert.equal((await api('PUT', `/admin/buses/${s.busId}/layout`, { token: s.ownerB, body: { layout: '2+2' } })).status, 404);
  assert.equal((await api('PUT', `/admin/buses/${s.busId}/layout`, { token: s.con, body: { layout: '2+2' } })).status, 403);
  await api('PUT', `/admin/buses/${s.busId}/layout`, { token: s.owner, body: { layout: '2+1' } });
});

test('the QR sheet includes a door code that opens the seat map for this bus', { skip }, async () => {
  const qr = (await api('GET', `/admin/buses/${s.busId}/qr`, { token: s.owner })).json;
  assert.ok(qr.bus.url.endsWith(`/b/${encodeURIComponent(s.busToken)}`), qr.bus.url);
  assert.ok(qr.bus.svg.startsWith('<svg'));
  assert.ok(!/style=|<script/i.test(qr.bus.svg));
});

test('conductor trip data carries the layout so the apps can draw the bus', { skip }, async () => {
  const trip = await api('POST', '/trips', { token: s.con, body: { busId: s.busId, routeId: 1, direction: 'outbound' } });
  assert.equal(trip.status, 201);
  s.tripId = trip.json.id;
  const pack = (await api('GET', `/trips/${s.tripId}/pack`, { token: s.con })).json;
  assert.equal(pack.trip.layoutColumns, 4);
  assert.deepEqual(pack.seats.map((x) => [x.seatNumber, x.row, x.col]), [[1, 1, 1], [2, 1, 2], [3, 1, 4], [4, 2, 1]]);
  const dash = (await api('GET', `/trips/${s.tripId}/dashboard`, { token: s.con })).json;
  assert.equal(dash.trip.layoutColumns, 4);
  assert.deepEqual(dash.seats.map((x) => [x.row, x.col]), pack.seats.map((x) => [x.row, x.col]));
});

test('passenger door flow: seat map, availability per journey, pick a seat', { skip }, async () => {
  const map = await api('GET', `/public/buses/${s.busToken}`);
  assert.equal(map.status, 200);
  assert.equal(map.json.bus.registration, 'MINI 1');
  assert.equal(map.json.columns, 4);
  assert.deepEqual(map.json.stops.map((x) => x.name), ['A', 'B', 'C']);
  assert.deepEqual(map.json.seats.map((x) => [x.seatNumber, x.row, x.col, x.blocked]), [[1, 1, 1, false], [2, 1, 2, false], [3, 1, 4, false], [4, 2, 1, false]]);
  assert.ok(map.json.seats.every((x) => !('id' in x) && !('qrToken' in x)));
  assert.equal((await api('GET', '/public/buses/not-a-token')).status, 404);

  const avail = async (from, to) => (await api('GET', `/public/buses/${s.busToken}/availability?board=${from}&alight=${to}`)).json;
  assert.deepEqual(await avail(1, 3), { amountCents: 3000, distanceM: 30000, freeSeats: [1, 2, 3, 4] });

  const buy = (seatNumber, from, to, extra = {}) => api('POST', `/public/buses/${s.busToken}/tickets`, {
    body: { seatNumber, boardStopId: from, alightStopId: to, clientTicketId: randomUUID(), passengerName: 'Pax', ...extra },
  });
  const t = await buy(1, 1, 2, { fareCents: 1 });
  assert.equal(t.status, 201);
  assert.equal(t.json.fareCents, 1000);
  assert.equal(t.json.source, 'passenger_seatmap');
  assert.equal(t.json.seatNumber, 1);

  assert.deepEqual((await avail(1, 3)).freeSeats, [2, 3, 4]);
  assert.deepEqual((await avail(2, 3)).freeSeats, [1, 2, 3, 4]);
  assert.equal((await buy(1, 1, 3)).json.error, 'SEAT_TAKEN');
  const again = await buy(1, 2, 3);
  assert.equal(again.status, 201);
  assert.equal(again.json.fareCents, 2500);
});

test('door flow guards: replay, blocked seats, unknown seats, wrong direction, no trip', { skip }, async () => {
  const cid = randomUUID();
  const body = { seatNumber: 2, boardStopId: 1, alightStopId: 2, clientTicketId: cid };
  const first = await api('POST', `/public/buses/${s.busToken}/tickets`, { body });
  const replay = await api('POST', `/public/buses/${s.busToken}/tickets`, { body });
  assert.deepEqual([first.status, replay.status, replay.json.id === first.json.id], [201, 200, true]);

  assert.equal((await api('POST', `/public/buses/${s.busToken}/tickets`, { body: { ...body, seatNumber: 99, clientTicketId: randomUUID() } })).json.error, 'SEAT_NOT_FOUND');
  assert.equal((await api('POST', `/public/buses/${s.busToken}/tickets`, { body: { ...body, boardStopId: 3, alightStopId: 1, clientTicketId: randomUUID() } })).json.error, 'WRONG_DIRECTION');
  assert.equal((await api('GET', `/public/buses/${s.busToken}/availability?board=3&alight=1`)).json.error, 'WRONG_DIRECTION');
  assert.equal((await api('GET', `/public/buses/${s.busToken}/availability?board=x&alight=1`)).status, 400);

  await api('PUT', `/admin/buses/${s.busId}/seats/4/blocked`, { token: s.owner, body: { blocked: true } });
  const map = (await api('GET', `/public/buses/${s.busToken}`)).json;
  assert.equal(map.seats.find((x) => x.seatNumber === 4).blocked, true);
  assert.ok(!(await api('GET', `/public/buses/${s.busToken}/availability?board=1&alight=2`)).json.freeSeats.includes(4));
  assert.equal((await api('POST', `/public/buses/${s.busToken}/tickets`, { body: { ...body, seatNumber: 4, clientTicketId: randomUUID() } })).json.error, 'SEAT_BLOCKED');

  await api('POST', `/trips/${s.tripId}/complete`, { token: s.con });
  assert.equal((await api('GET', `/public/buses/${s.busToken}`)).json.error, 'BUS_NOT_ACTIVE');
  assert.equal((await api('POST', `/public/buses/${s.busToken}/tickets`, { body: { ...body, clientTicketId: randomUUID() } })).status, 404);
});

test('a seat QR page links to the bus seat map', { skip }, async () => {
  const seats = (await api('GET', `/admin/buses/${s.busId}/seats`, { token: s.owner })).json.seats;
  const trip = await api('POST', '/trips', { token: s.con, body: { busId: s.busId, routeId: 1, direction: 'outbound' } });
  const info = (await api('GET', `/public/seats/${encodeURIComponent(seats[0].qrToken)}`)).json;
  assert.equal(info.busToken, s.busToken);
  assert.equal((await api('GET', `/public/buses/${info.busToken}`)).status, 200);
  await api('POST', `/trips/${trip.json.id}/complete`, { token: s.con });
});
