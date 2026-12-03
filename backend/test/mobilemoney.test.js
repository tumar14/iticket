import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createHmac, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_momo_test_${process.pid}`;
const PW = 'test-only-password';
const WEBHOOK_SECRET = 'test-only-webhook-secret';

let server, base, admin, db, tmp, provider;
const s = {};

async function api(method, path, { token, body, headers = {}, raw } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: raw ?? (body ? JSON.stringify(body) : undefined),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const sign = (raw) => createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
const webhook = (event, { signature, name = 'sandbox' } = {}) => {
  const raw = JSON.stringify(event);
  return api('POST', `/payment-webhooks/${name}`, { raw, headers: { 'x-signature': signature ?? sign(raw) } });
};
const q = async (sql, params) => (await db.query(sql, params)).rows;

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
       (1,'owner','Owner A','owner@a.test',$1),(1,'conductor','Con A','con@a.test',$1),(2,'conductor','Con B','con@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO buses(company_id, registration, seat_count) VALUES (1,'BUS A',40),(2,'BUS B',2)`);
  await db.query(`INSERT INTO seats(bus_id, seat_number, qr_token) SELECT 1, g, 'a' || g FROM generate_series(1,40) g`);
  await db.query(`INSERT INTO seats(bus_id, seat_number, qr_token) VALUES (2,1,'b1')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R'),(2,'R')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B'),(2,'A'),(2,'B')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence) VALUES (1,1,1),(1,2,2),(2,3,1),(2,4,2)`);
  await db.query(`INSERT INTO fare_rules(route_id, stop_a_id, stop_b_id, amount_cents) VALUES (1,1,2,2500),(2,3,4,2500)`);

  tmp = await mkdtemp(join(tmpdir(), 'iticket-momo-'));
  await writeFile(join(tmp, 'secret'), `${WEBHOOK_SECRET}\n`);

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (l) => (await api('POST', '/auth/login', { body: { login: l, password: PW } })).json.token;
  s.owner = await login('owner@a.test');
  s.con = await login('con@a.test');
  s.conB = await login('con@b.test');
  s.trip = (await api('POST', '/trips', { token: s.con, body: { busId: 1, routeId: 1, direction: 'outbound' } })).json.id;
  s.tripB = (await api('POST', '/trips', { token: s.conB, body: { busId: 2, routeId: 2, direction: 'outbound' } })).json.id;
  s.seat = 0;
});

after(async () => {
  if (skip) return;
  delete process.env.PAYMENT_PROVIDER;
  delete process.env.PAYMENT_WEBHOOK_SECRET_FILE;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
  await rm(tmp, { recursive: true, force: true });
});

const newTicket = async (token = s.con, tripId = s.trip) => {
  s.seat += 1;
  const t = await api('POST', `/trips/${tripId}/tickets`, {
    token, body: { seatId: tripId === s.trip ? (await q('SELECT id FROM seats WHERE bus_id = 1 AND seat_number = $1', [s.seat]))[0].id : null, boardStopId: tripId === s.trip ? 1 : 3, alightStopId: tripId === s.trip ? 2 : 4, clientTicketId: randomUUID() },
  });
  assert.equal(t.status, 201, JSON.stringify(t.json));
  return t.json;
};
const requestFor = (ticket, msisdn, extra = {}, token = s.con) => api('POST', `/tickets/${ticket.id}/payment-requests`, { token, body: { msisdn, clientRequestId: randomUUID(), ...extra } });
const paymentsOf = (ticket) => q(`SELECT method, amount_cents FROM payments WHERE ticket_id = $1`, [ticket.id]);

test('with no provider configured, mobile money is off and says so', { skip }, async () => {
  assert.equal((await api('GET', '/setup-options', { token: s.con })).json.mobileMoney, false);
  const t = await newTicket();
  const r = await requestFor(t, '76123456');
  assert.deepEqual([r.status, r.json.error], [503, 'MOBILE_MONEY_OFF']);

  process.env.PAYMENT_PROVIDER = 'sandbox';
  process.env.PAYMENT_WEBHOOK_SECRET_FILE = join(tmp, 'secret');
  provider = (await import('../src/providers/index.js')).activeProvider();
  assert.equal((await api('GET', '/setup-options', { token: s.con })).json.mobileMoney, true);
});

test('a confirmed request becomes exactly one payment and the number is never echoed back', { skip }, async () => {
  const t = await newTicket();
  const cid = randomUUID();
  const first = await requestFor(t, '+268 7612 3456', { clientRequestId: cid });
  assert.equal(first.status, 201);
  assert.deepEqual([first.json.status, first.json.amountCents, first.json.phone, first.json.ticketNo], ['pending', 2500, '********456', t.ticketNo]);
  assert.ok(!JSON.stringify(first.json).includes('26876123456') && !('msisdn' in first.json));

  const replay = await requestFor(t, '76123456', { clientRequestId: cid });
  assert.deepEqual([replay.status, replay.json.id], [200, first.json.id]);

  const polled = await api('GET', `/payment-requests/${first.json.id}`, { token: s.con });
  assert.equal(polled.json.status, 'succeeded');
  assert.deepEqual(await paymentsOf(t), [{ method: 'mobile_money', amount_cents: 2500 }]);
  await api('GET', `/payment-requests/${first.json.id}`, { token: s.con });
  assert.equal((await paymentsOf(t)).length, 1, 'polling again does not pay twice');
  const dash = (await api('GET', `/trips/${s.trip}/dashboard`, { token: s.con })).json;
  assert.equal(dash.tickets.find((x) => x.id === t.id).paid, true);
  assert.equal((await api('GET', `/payment-requests/${first.json.id}`, { token: s.conB })).status, 404);
});

test('a refused payment leaves the ticket unpaid and a new request is allowed', { skip }, async () => {
  const t = await newTicket();
  const r = await requestFor(t, '76123400');
  const polled = (await api('GET', `/payment-requests/${r.json.id}`, { token: s.con })).json;
  assert.deepEqual([polled.status, polled.failureReason], ['failed', 'Insufficient funds (sandbox)']);
  assert.equal((await paymentsOf(t)).length, 0);
  assert.equal((await requestFor(t, '76123456')).status, 201);
});

test('only one pending request per ticket; the passenger approving completes it', { skip }, async () => {
  const t = await newTicket();
  const r = await requestFor(t, '76123411');
  assert.equal((await api('GET', `/payment-requests/${r.json.id}`, { token: s.con })).json.status, 'pending');
  const again = await requestFor(t, '76123411');
  assert.deepEqual([again.status, again.json.error], [409, 'REQUEST_PENDING']);

  const [{ provider_ref }] = await q('SELECT provider_ref FROM payment_requests WHERE id = $1', [r.json.id]);
  provider.approve(provider_ref);
  assert.equal((await api('GET', `/payment-requests/${r.json.id}`, { token: s.con })).json.status, 'succeeded');
  assert.equal((await paymentsOf(t)).length, 1);
});

test('webhooks: signed ones settle the request once; forged, tampered and unknown ones do not', { skip }, async () => {
  const t = await newTicket();
  const r = await requestFor(t, '76123411');
  const [{ provider_ref }] = await q('SELECT provider_ref FROM payment_requests WHERE id = $1', [r.json.id]);
  const event = { providerRef: provider_ref, status: 'succeeded', amountCents: 2500 };

  assert.equal((await webhook(event, { signature: 'ab'.repeat(32) })).status, 401);
  assert.equal((await api('POST', '/payment-webhooks/sandbox', { raw: JSON.stringify(event) })).status, 401);
  const raw = JSON.stringify(event);
  assert.equal((await api('POST', '/payment-webhooks/sandbox', { raw: raw.replace('2500', '1'), headers: { 'x-signature': sign(raw) } })).status, 401);
  assert.equal((await q('SELECT status FROM payment_requests WHERE id = $1', [r.json.id]))[0].status, 'pending');

  assert.deepEqual((await webhook(event)).json, { ok: true });
  assert.equal((await q('SELECT status FROM payment_requests WHERE id = $1', [r.json.id]))[0].status, 'succeeded');
  assert.equal((await webhook(event)).status, 200);
  assert.equal((await paymentsOf(t)).length, 1, 'a repeated webhook does not pay twice');

  assert.deepEqual((await webhook({ providerRef: 'sbx_unknown', status: 'succeeded', amountCents: 2500 })).json, { ok: true, ignored: true });
  assert.equal((await webhook(event, { name: 'nobody' })).status, 404);
});

test('an amount that differs from the request is held for review, not applied', { skip }, async () => {
  const t = await newTicket();
  const r = await requestFor(t, '76123411');
  const [{ provider_ref }] = await q('SELECT provider_ref FROM payment_requests WHERE id = $1', [r.json.id]);
  await webhook({ providerRef: provider_ref, status: 'succeeded', amountCents: 100 });
  const row = (await q('SELECT status, failure_reason FROM payment_requests WHERE id = $1', [r.json.id]))[0];
  assert.deepEqual([row.status, row.failure_reason], ['needs_review', 'The amount received differs from the amount requested']);
  assert.equal((await paymentsOf(t)).length, 0);
});

test('money arriving for a ticket already paid in cash is flagged for refund, never double counted', { skip }, async () => {
  const t = await newTicket();
  const r = await requestFor(t, '76123411');
  assert.equal((await api('POST', `/tickets/${t.id}/payments`, { token: s.con, body: { method: 'cash', tenderedCents: 2500, clientPaymentId: randomUUID() } })).status, 201);
  const [{ provider_ref }] = await q('SELECT provider_ref FROM payment_requests WHERE id = $1', [r.json.id]);
  await webhook({ providerRef: provider_ref, status: 'succeeded', amountCents: 2500 });

  assert.deepEqual(await paymentsOf(t), [{ method: 'cash', amount_cents: 2500 }]);
  const list = (await api('GET', '/admin/payment-requests', { token: s.owner })).json;
  assert.equal(list[0].status, 'needs_review', 'items needing attention come first');
  assert.match(list[0].failureReason, /Refund the passenger/);
});

test('an unanswered request expires, frees the ticket, and a late confirmation is still applied', { skip }, async () => {
  const t = await newTicket();
  const r = await requestFor(t, '76123411');
  await q(`UPDATE payment_requests SET created_at = now() - interval '11 minutes' WHERE id = $1`, [r.json.id]);
  assert.equal((await api('GET', `/payment-requests/${r.json.id}`, { token: s.con })).json.status, 'expired');

  const second = await requestFor(t, '76123411');
  assert.equal(second.status, 201, 'the expired request no longer blocks a new one');

  // The passenger had in fact approved the first request, and the provider's confirmation arrives late.
  const [{ provider_ref }] = await q('SELECT provider_ref FROM payment_requests WHERE id = $1', [r.json.id]);
  await webhook({ providerRef: provider_ref, status: 'succeeded', amountCents: 2500 });
  assert.equal((await q('SELECT status FROM payment_requests WHERE id = $1', [r.json.id]))[0].status, 'succeeded');
  assert.deepEqual(await paymentsOf(t), [{ method: 'mobile_money', amount_cents: 2500 }]);

  // If the second request is then approved too, the passenger has paid twice: it is flagged, not double counted.
  const [{ provider_ref: ref2 }] = await q('SELECT provider_ref FROM payment_requests WHERE id = $1', [second.json.id]);
  provider.approve(ref2);
  assert.equal((await api('GET', `/payment-requests/${second.json.id}`, { token: s.con })).json.status, 'needs_review');
  assert.equal((await paymentsOf(t)).length, 1);
});

test('input and permission checks', { skip }, async () => {
  const t = await newTicket();
  assert.equal((await requestFor(t, 'abc')).status, 400);
  assert.equal((await requestFor(t, '1234')).status, 400);
  assert.equal((await api('POST', `/tickets/${t.id}/payment-requests`, { token: s.con, body: { msisdn: '76123456', clientRequestId: 'nope' } })).status, 400);
  assert.equal((await requestFor(t, '76123456', {}, s.conB)).status, 404, 'another company cannot touch this ticket');
  assert.equal((await api('POST', `/tickets/${t.id}/payment-requests`, { body: { msisdn: '76123456', clientRequestId: randomUUID() } })).status, 401);

  const done = await newTicket();
  await api('POST', `/tickets/${done.id}/payments`, { token: s.con, body: { method: 'cash', tenderedCents: 2500, clientPaymentId: randomUUID() } });
  assert.equal((await requestFor(done, '76123456')).json.error, 'ALREADY_PAID');
  const gone = await newTicket();
  await api('POST', `/tickets/${gone.id}/cancel`, { token: s.con });
  assert.equal((await requestFor(gone, '76123456')).json.error, 'TICKET_CANCELLED');

  assert.equal((await api('GET', '/admin/payment-requests', { token: s.con })).status, 403);
  assert.equal((await api('GET', '/admin/payment-requests?status=bogus', { token: s.owner })).status, 400);
});

test('the sandbox provider refuses to run in production', { skip }, async () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const { activeProvider } = await import('../src/providers/index.js');
    assert.throws(() => activeProvider(), /must not be used in production/);
    assert.equal((await api('GET', '/setup-options', { token: s.con })).json.mobileMoney, false);
    const t = await newTicket();
    assert.equal((await requestFor(t, '76123456')).status, 503);
  } finally {
    if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before;
  }
});
