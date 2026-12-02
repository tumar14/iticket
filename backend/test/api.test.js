import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

// Needs a reachable Postgres: set PGUSER (and PGPASSFILE) to a role that can CREATE DATABASE.
const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_test_${process.pid}`;
const TEST_PASSWORD = 'test-only-password';

let server, base, admin;
const state = {};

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
  admin = new pg.Client({ host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);

  const db = new pg.Client({ host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER, database: dbName });
  await db.connect();
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.query(await readFile(new URL(f, dir), 'utf8'));
  }

  process.env.PGDATABASE = dbName;
  const { hashPassword } = await import('../src/auth.js');
  const hash = await hashPassword(TEST_PASSWORD);

  await db.query(`INSERT INTO companies(name) VALUES ('Co A'),('Co B')`);
  await db.query(
    `INSERT INTO users(company_id, role, full_name, email, password_hash) VALUES
       (1,'conductor','Conductor A','cond@a.test',$1),
       (2,'conductor','Conductor B','cond@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO buses(company_id, registration, seat_count, standing_capacity) VALUES (1,'TEST 001',3,1)`);
  await db.query(`INSERT INTO seats(bus_id, seat_number, qr_token) VALUES (1,1,'qr-seat-1'),(1,2,'qr-seat-2'),(1,3,'qr-seat-3')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'A to D')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B'),(1,'C'),(1,'D')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence, distance_from_start_m) VALUES (1,1,1,0),(1,2,2,35000),(1,3,3,40000),(1,4,4,120000)`);
  await db.query(`INSERT INTO fare_rules(route_id, stop_a_id, stop_b_id, amount_cents) VALUES (1,1,2,2500),(1,1,4,10000),(1,2,4,7500)`);
  await db.end();

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
});

test('login rejects bad credentials and accepts good ones', { skip }, async () => {
  assert.equal((await api('POST', '/auth/login', { body: { login: 'cond@a.test', password: 'nope' } })).status, 401);
  assert.equal((await api('POST', '/auth/login', { body: { login: 'ghost@a.test', password: 'nope' } })).status, 401);
  const ok = await api('POST', '/auth/login', { body: { login: 'COND@a.test', password: TEST_PASSWORD } });
  assert.equal(ok.status, 200);
  state.tokenA = ok.json.token;
  state.tokenB = (await api('POST', '/auth/login', { body: { login: 'cond@b.test', password: TEST_PASSWORD } })).json.token;
  assert.equal((await api('GET', '/trips/1/dashboard')).status, 401);
});

test('trip start: one active trip per bus', { skip }, async () => {
  const body = { busId: 1, routeId: 1, direction: 'outbound' };
  const first = await api('POST', '/trips', { token: state.tokenA, body });
  assert.equal(first.status, 201);
  state.tripId = first.json.id;
  assert.equal((await api('POST', '/trips', { token: state.tokenA, body })).status, 409);
  assert.equal((await api('POST', '/trips', { token: state.tokenB, body })).status, 404);
});

test('ticket issue: fare from table, idempotent replay, seat overlap rules', { skip }, async () => {
  const t = (over) => api('POST', `/trips/${state.tripId}/tickets`, {
    token: state.tokenA,
    body: { seatId: 1, boardStopId: 1, alightStopId: 2, clientTicketId: randomUUID(), ...over },
  });

  const cid = randomUUID();
  const a = await t({ clientTicketId: cid, passengerName: 'Passenger 1' });
  assert.equal(a.status, 201);
  assert.equal(a.json.fareCents, 2500);
  assert.equal(a.json.paid, false);
  state.ticketA = a.json.id;

  const replay = await t({ clientTicketId: cid });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.id, a.json.id);

  assert.equal((await t({ boardStopId: 1, alightStopId: 4 })).json.error, 'SEAT_TAKEN');
  const reuse = await t({ boardStopId: 2, alightStopId: 4 });
  assert.equal(reuse.status, 201);
  assert.equal(reuse.json.fareCents, 7500);
  state.ticketReuse = reuse.json.id;

  assert.equal((await t({ seatId: 2, boardStopId: 1, alightStopId: 3 })).json.error, 'NO_FARE_RULE');
  assert.equal((await t({ seatId: 2, boardStopId: 4, alightStopId: 1 })).json.error, 'WRONG_DIRECTION');
  assert.equal((await t({ seatId: 99 })).json.error, 'SEAT_NOT_ON_BUS');
  assert.equal((await t({ seatId: 2, clientTicketId: 'not-a-uuid' })).json.error, 'BAD_INPUT');

  const standing1 = await t({ seatId: null, boardStopId: 1, alightStopId: 4 });
  assert.equal(standing1.status, 201);
  assert.equal((await t({ seatId: null, boardStopId: 1, alightStopId: 4 })).json.error, 'NO_STANDING_ROOM');
});

test('payments: change, idempotent replay, no double payment, no cancel after paying', { skip }, async () => {
  const pay = (id, body) => api('POST', `/tickets/${id}/payments`, { token: state.tokenA, body });
  const cid = randomUUID();

  const under = await pay(state.ticketA, { method: 'cash', tenderedCents: 1000, clientPaymentId: randomUUID() });
  assert.equal(under.json.error, 'UNDERPAID');

  const ok = await pay(state.ticketA, { method: 'cash', tenderedCents: 10000, clientPaymentId: cid });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.payment.changeCents, 7500);
  assert.equal(ok.json.ticket.paid, true);

  const replay = await pay(state.ticketA, { method: 'cash', tenderedCents: 10000, clientPaymentId: cid });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.payment.changeCents, 7500);

  assert.equal((await pay(state.ticketA, { method: 'cash', tenderedCents: 2500, clientPaymentId: randomUUID() })).json.error, 'ALREADY_PAID');
  assert.equal((await api('POST', `/tickets/${state.ticketA}/cancel`, { token: state.tokenA })).json.error, 'HAS_PAYMENTS');
  assert.equal((await api('POST', `/tickets/${state.ticketA}/payments`, { token: state.tokenB, body: { method: 'cash', tenderedCents: 1, clientPaymentId: randomUUID() } })).status, 404);

  const momo = await pay(state.ticketReuse, { method: 'mobile_money', clientPaymentId: randomUUID() });
  assert.equal(momo.json.payment.changeCents, 0);
  assert.equal(momo.json.ticket.paid, true);
});

test('cancel frees the seat; dashboard totals add up', { skip }, async () => {
  const extra = await api('POST', `/trips/${state.tripId}/tickets`, {
    token: state.tokenA, body: { seatId: 2, boardStopId: 1, alightStopId: 4, clientTicketId: randomUUID() },
  });
  assert.equal(extra.status, 201);
  assert.equal((await api('POST', `/tickets/${extra.json.id}/cancel`, { token: state.tokenA })).json.status, 'cancelled');

  const d = (await api('GET', `/trips/${state.tripId}/dashboard`, { token: state.tokenA })).json;
  assert.equal(d.totals.passengers, 3);
  assert.equal(d.totals.paidPassengers, 2);
  assert.equal(d.totals.outstandingPassengers, 1);
  assert.equal(d.totals.expectedCents, 2500 + 7500 + 10000);
  assert.equal(d.totals.collectedCents, 10000);
  assert.deepEqual(d.totals.collectedByMethod, { cash: 2500, mobile_money: 7500 });
  assert.equal(d.totals.occupiedSeats, 1);
  assert.equal(d.seats[0].tickets.length, 2);
  assert.equal(d.standing.length, 1);
  assert.equal((await api('GET', `/trips/${state.tripId}/dashboard`, { token: state.tokenB })).status, 404);
});

test('passenger QR flow uses the seat token and server-side fare', { skip }, async () => {
  const info = await api('GET', '/public/seats/qr-seat-3');
  assert.equal(info.status, 200);
  assert.equal(info.json.seat.number, 3);
  assert.deepEqual(info.json.stops.map((s) => s.name), ['A', 'B', 'C', 'D']);
  assert.equal((await api('GET', '/public/seats/unknown-token')).status, 404);

  const quote = await api('GET', '/public/seats/qr-seat-3/quote?board=1&alight=4');
  assert.equal(quote.json.amountCents, 10000);

  const tk = await api('POST', '/public/seats/qr-seat-3/tickets', {
    body: { boardStopId: 1, alightStopId: 4, passengerName: 'Walk-up', clientTicketId: randomUUID(), fareCents: 1 },
  });
  assert.equal(tk.status, 201);
  assert.equal(tk.json.fareCents, 10000);
  assert.equal(tk.json.source, 'passenger_qr');

  const clash = await api('POST', '/public/seats/qr-seat-3/tickets', {
    body: { boardStopId: 2, alightStopId: 4, clientTicketId: randomUUID() },
  });
  assert.equal(clash.json.error, 'SEAT_TAKEN');
});

test('alight confirmation and trip completion', { skip }, async () => {
  const alight = await api('POST', `/tickets/${state.ticketA}/alight`, { token: state.tokenA });
  assert.equal(alight.json.status, 'completed');

  const done = await api('POST', `/trips/${state.tripId}/complete`, { token: state.tokenA });
  assert.equal(done.json.trip.status, 'completed');
  assert.equal(done.json.standing.length, 0);

  const late = await api('POST', `/trips/${state.tripId}/tickets`, {
    token: state.tokenA, body: { seatId: 2, boardStopId: 1, alightStopId: 2, clientTicketId: randomUUID() },
  });
  assert.equal(late.json.error, 'TRIP_NOT_ACTIVE');
  assert.equal((await api('GET', '/public/seats/qr-seat-1')).status, 404);
});

test('logout revokes the session', { skip }, async () => {
  assert.equal((await api('POST', '/auth/logout', { token: state.tokenA })).status, 204);
  assert.equal((await api('GET', `/trips/${state.tripId}/dashboard`, { token: state.tokenA })).status, 401);
});
