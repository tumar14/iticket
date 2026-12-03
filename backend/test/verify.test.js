import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_verify_test_${process.pid}`;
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
       (1,'conductor','Con A','con@a.test',$1), (2,'conductor','Con B','con@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO buses(company_id, registration, seat_count) VALUES (1,'BUS 1',2)`);
  await db.query(`INSERT INTO seats(bus_id, seat_number, qr_token) VALUES (1,1,'v1'),(1,2,'v2')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence) VALUES (1,1,1),(1,2,2)`);
  await db.query(`INSERT INTO fare_rules(route_id, stop_a_id, stop_b_id, amount_cents) VALUES (1,1,2,2500)`);

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (l) => (await api('POST', '/auth/login', { body: { login: l, password: PW } })).json.token;
  s.a = await login('con@a.test');
  s.b = await login('con@b.test');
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

test('ticket verification reports valid, unpaid/paid, ended and cancelled states', { skip }, async () => {
  s.tripId = (await api('POST', '/trips', { token: s.a, body: { busId: 1, routeId: 1, direction: 'outbound' } })).json.id;
  const issue = (seatId) => api('POST', `/trips/${s.tripId}/tickets`, {
    token: s.a, body: { seatId, boardStopId: 1, alightStopId: 2, clientTicketId: randomUUID() },
  });
  const t1 = (await issue(1)).json;
  const t2 = (await issue(2)).json;

  const v1 = await api('GET', `/tickets/verify/${t1.ticketNo.toLowerCase()}`, { token: s.a });
  assert.equal(v1.status, 200);
  assert.equal(v1.json.valid, true);
  assert.equal(v1.json.paid, false);
  assert.equal(v1.json.registration, 'BUS 1');
  assert.equal(v1.json.ticket.dueCents, 2500);

  await api('POST', `/tickets/${t1.id}/payments`, { token: s.a, body: { method: 'cash', tenderedCents: 2500, clientPaymentId: randomUUID() } });
  assert.equal((await api('GET', `/tickets/verify/${t1.ticketNo}`, { token: s.a })).json.paid, true);

  await api('POST', `/tickets/${t2.id}/cancel`, { token: s.a });
  const v2 = (await api('GET', `/tickets/verify/${t2.ticketNo}`, { token: s.a })).json;
  assert.deepEqual([v2.valid, v2.reason], [false, 'CANCELLED']);

  await api('POST', `/tickets/${t1.id}/alight`, { token: s.a });
  assert.equal((await api('GET', `/tickets/verify/${t1.ticketNo}`, { token: s.a })).json.reason, 'ALREADY_ALIGHTED');

  await api('POST', `/trips/${s.tripId}/complete`, { token: s.a });
  assert.equal((await api('GET', `/tickets/verify/${t1.ticketNo}`, { token: s.a })).json.reason, 'TRIP_ENDED');
  s.ticketNo = t1.ticketNo;
});

test('verification is staff-only, company-scoped and validates the number', { skip }, async () => {
  assert.equal((await api('GET', `/tickets/verify/${s.ticketNo}`)).status, 401);
  assert.equal((await api('GET', `/tickets/verify/${s.ticketNo}`, { token: s.b })).status, 404);
  assert.equal((await api('GET', '/tickets/verify/TK99999999', { token: s.a })).status, 404);
  assert.equal((await api('GET', '/tickets/verify/abc', { token: s.a })).status, 400);
  assert.equal((await api('GET', `/tickets/verify/${encodeURIComponent("TK00000001' OR 1=1--")}`, { token: s.a })).status, 400);
});

test('expired sessions are purged at the next login and no longer work', { skip }, async () => {
  const { rows } = await db.query(`INSERT INTO sessions(token_hash, user_id, expires_at) VALUES (decode('00ff','hex'), 1, now() - interval '1 day') RETURNING 1`);
  assert.equal(rows.length, 1);
  await api('POST', '/auth/login', { body: { login: 'con@a.test', password: PW } });
  assert.equal((await db.query(`SELECT 1 FROM sessions WHERE expires_at < now()`)).rowCount, 0);
  assert.equal((await db.query('SELECT 1 FROM sessions')).rowCount > 0, true);
});

test('trip payment history lists each payment with totals, company scoped', { skip }, async () => {
  const r = await api('GET', `/trips/${s.tripId}/payments`, { token: s.a });
  assert.equal(r.status, 200);
  assert.equal(r.json.payments.length, 1);
  const p = r.json.payments[0];
  assert.equal(p.ticketNo, s.ticketNo);
  assert.deepEqual([p.method, p.amountCents, p.tenderedCents, p.changeCents, p.seatNumber, p.recordedBy], ['cash', 2500, 2500, 0, 1, 'Con A']);
  assert.deepEqual(r.json.totals, { count: 1, amountCents: 2500, tenderedCents: 2500, changeGivenCents: 0, byMethod: { cash: { count: 1, amountCents: 2500 } } });
  assert.equal((await api('GET', `/trips/${s.tripId}/payments`, { token: s.b })).status, 404);
  assert.equal((await api('GET', `/trips/${s.tripId}/payments`)).status, 401);
  assert.equal((await api('GET', '/admin/payments', { token: s.a })).status, 403);
});
