import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_inbox_test_${process.pid}`;
const PW = 'test-only-password';

let server, base, admin;
const s = {};

async function call(root, method, path, { token, body } = {}) {
  const res = await fetch(`${root}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const api = (...a) => call(base, ...a);
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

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
       (1,'owner','Owner A','owner@a.test',$1),(1,'conductor','Con A','con@a.test',$1),(2,'owner','Owner B','owner@b.test',$1),(2,'conductor','Con B','con@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO buses(company_id, registration, seat_count) VALUES (1,'BUS A',4),(2,'BUS B',4)`);
  await db.query(`INSERT INTO seats(bus_id, seat_number, qr_token) VALUES (1,1,'a1'),(2,1,'b1')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R'),(2,'R')`);
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B'),(2,'A'),(2,'B')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence) VALUES (1,1,1),(1,2,2),(2,3,1),(2,4,2)`);
  await db.query(`INSERT INTO fare_rules(route_id, stop_a_id, stop_b_id, amount_cents) VALUES (1,1,2,1000),(2,3,4,1000)`);
  s.tokens = (await db.query('SELECT id, qr_token FROM buses ORDER BY id')).rows.map((r) => r.qr_token);
  await db.end();

  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000, lostLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = async (l) => (await api('POST', '/auth/login', { body: { login: l, password: PW } })).json.token;
  s.owner = await login('owner@a.test');
  s.con = await login('con@a.test');
  s.ownerB = await login('owner@b.test');
  s.conB = await login('con@b.test');
  s.trip = (await api('POST', '/trips', { token: s.con, body: { busId: 1, routeId: 1, direction: 'outbound' } })).json.id;
  s.tripB = (await api('POST', '/trips', { token: s.conB, body: { busId: 2, routeId: 2, direction: 'outbound' } })).json.id;
});

after(async () => {
  if (skip) return;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
});

test('conductor reports an incident: validated, idempotent, scoped to their company', { skip }, async () => {
  const report = (body, token = s.con, tripId = s.trip) => api('POST', `/trips/${tripId}/incidents`, { token, body });
  const cid = randomUUID();
  const first = await report({ kind: 'breakdown', description: 'Flat tyre near the bridge', latitude: -26.5, longitude: 31.3, clientIncidentId: cid });
  assert.equal(first.status, 201);
  assert.deepEqual([first.json.kind, first.json.status, first.json.registration, first.json.reportedBy, first.json.latitude], ['breakdown', 'open', 'BUS A', 'Con A', -26.5]);
  s.incident = first.json.id;

  const replay = await report({ kind: 'breakdown', description: 'Flat tyre near the bridge', clientIncidentId: cid });
  assert.deepEqual([replay.status, replay.json.id], [200, first.json.id]);

  assert.equal((await report({ kind: 'volcano', description: 'x', clientIncidentId: randomUUID() })).json.error, 'BAD_INPUT');
  assert.equal((await report({ kind: 'other', description: '', clientIncidentId: randomUUID() })).json.error, 'BAD_INPUT');
  assert.equal((await report({ kind: 'other', description: 'x'.repeat(1001), clientIncidentId: randomUUID() })).json.error, 'BAD_INPUT');
  assert.equal((await report({ kind: 'other', description: 'x', latitude: -26.5, clientIncidentId: randomUUID() })).json.error, 'BAD_INPUT');
  assert.equal((await report({ kind: 'other', description: 'x', clientIncidentId: 'nope' })).json.error, 'BAD_INPUT');
  assert.equal((await report({ kind: 'other', description: 'x', clientIncidentId: randomUUID() }, s.conB, s.trip)).status, 404);
  assert.equal((await api('POST', `/trips/${s.trip}/incidents`, { body: {} })).status, 401);
  assert.equal((await report({ kind: 'security', description: 'Passenger shouting', clientIncidentId: randomUUID() })).status, 201);
});

test('owner inbox: open first, filter, counts, company scoped, owner only', { skip }, async () => {
  const list = (await api('GET', '/admin/incidents', { token: s.owner })).json;
  assert.equal(list.length, 2);
  assert.ok(list.every((i) => i.status === 'open'));
  assert.equal((await api('GET', '/admin/incidents?status=resolved', { token: s.owner })).json.length, 0);
  assert.equal((await api('GET', '/admin/incidents?status=bogus', { token: s.owner })).status, 400);
  assert.deepEqual((await api('GET', '/admin/incidents', { token: s.ownerB })).json, []);
  assert.equal((await api('GET', '/admin/incidents', { token: s.con })).status, 403);
  assert.deepEqual((await api('GET', '/admin/inbox-counts', { token: s.owner })).json, { incidents: 2, lostProperty: 0, faults: 0, busesOutOfService: 0 });
});

test('owner works an incident: acknowledge, resolve with a note, reopen', { skip }, async () => {
  const put = (id, body, token = s.owner) => api('PUT', `/admin/incidents/${id}`, { token, body });
  assert.equal((await put(s.incident, { status: 'acknowledged' })).json.status, 'acknowledged');
  const active = async () => (await api('GET', '/admin/incidents?status=active', { token: s.owner })).json.map((i) => i.id);
  assert.ok((await active()).includes(s.incident), 'an acknowledged incident still needs attention');
  assert.ok(!(await api('GET', '/admin/incidents?status=open', { token: s.owner })).json.some((i) => i.id === s.incident));
  const done = (await put(s.incident, { status: 'resolved', note: 'Spare tyre fitted, bus moving again' })).json;
  assert.deepEqual([done.status, done.resolutionNote], ['resolved', 'Spare tyre fitted, bus moving again']);
  assert.ok(done.resolvedAt);
  const reopened = (await put(s.incident, { status: 'open' })).json;
  assert.deepEqual([reopened.status, reopened.resolvedAt, reopened.resolutionNote], ['open', null, 'Spare tyre fitted, bus moving again']);
  assert.equal((await put(s.incident, { status: 'wrong' })).status, 400);
  assert.equal((await put(99999, { status: 'resolved' })).status, 404);
  assert.equal((await put(s.incident, { status: 'resolved' }, s.ownerB)).status, 404);
  assert.equal((await put(s.incident, { status: 'resolved' }, s.con)).status, 403);
  await put(s.incident, { status: 'resolved' });
  assert.equal((await api('GET', '/admin/inbox-counts', { token: s.owner })).json.incidents, 1);
});

test('passenger lost-property report: needs contact, a sensible date and a known bus code', { skip }, async () => {
  const code = s.tokens[0];
  assert.equal((await api('GET', `/public/lost/${code}`)).json.registration, 'BUS A');
  assert.equal((await api('GET', '/public/lost/nope')).status, 404);

  const send = (body, token = code) => api('POST', `/public/lost/${token}`, { body });
  const good = { itemDescription: 'Blue backpack with a laptop', journeyDate: today(), approxTime: 'about 10:30', seatNumber: 3, contactName: 'Thandi', contactPhone: '76123456' };
  const ok = await send(good);
  assert.equal(ok.status, 201);
  assert.equal(ok.json.registration, 'BUS A');
  assert.ok(!('contactPhone' in ok.json), 'the confirmation does not echo contact details');

  assert.equal((await send({ ...good, contactPhone: undefined })).json.error, 'BAD_INPUT');
  assert.equal((await send({ ...good, contactPhone: undefined, contactEmail: 'thandi@example.test' })).status, 201);
  assert.equal((await send({ ...good, contactEmail: 'not-an-email' })).status, 400);
  assert.equal((await send({ ...good, itemDescription: '' })).status, 400);
  assert.equal((await send({ ...good, journeyDate: daysAgo(-3) })).json.error, 'BAD_INPUT');
  assert.equal((await send({ ...good, journeyDate: daysAgo(400) })).json.error, 'BAD_INPUT');
  assert.equal((await send({ ...good, journeyDate: '2026-02-30' })).json.error, 'BAD_INPUT');
  assert.equal((await send({ ...good, journeyDate: 'yesterday' })).json.error, 'BAD_INPUT');
  assert.equal((await send({ ...good, seatNumber: 0 })).status, 400);
  assert.equal((await send(good, 'nope')).status, 404);
});

test('crew log found items; the owner sees everything with contact details, crew never do', { skip }, async () => {
  const cid = randomUUID();
  const found = await api('POST', `/trips/${s.trip}/found-items`, { token: s.con, body: { itemDescription: 'Black umbrella', seatNumber: 2, clientItemId: cid } });
  assert.equal(found.status, 201);
  assert.deepEqual([found.json.reportType, found.json.status, found.json.registration, found.json.reportedBy], ['found', 'open', 'BUS A', 'Con A']);
  assert.equal((await api('POST', `/trips/${s.trip}/found-items`, { token: s.con, body: { itemDescription: 'Black umbrella', clientItemId: cid } })).json.id, found.json.id);
  assert.equal((await api('POST', `/trips/${s.trip}/found-items`, { token: s.con, body: { itemDescription: '', clientItemId: randomUUID() } })).status, 400);
  assert.equal((await api('POST', `/trips/${s.trip}/found-items`, { token: s.conB, body: { itemDescription: 'x', clientItemId: randomUUID() } })).status, 404);

  const crew = (await api('GET', `/trips/${s.trip}/lost-property`, { token: s.con })).json;
  assert.equal(crew.length, 3);
  assert.ok(crew.every((i) => !('contactPhone' in i) && !('contactEmail' in i) && !('contactName' in i)));
  assert.deepEqual(crew.map((i) => i.reportType).sort(), ['found', 'lost', 'lost']);
  assert.equal((await api('GET', `/trips/${s.trip}/lost-property`, { token: s.conB })).status, 404);

  const owner = (await api('GET', '/admin/lost-property', { token: s.owner })).json;
  const lost = owner.find((i) => i.reportType === 'lost' && i.contactPhone);
  assert.deepEqual([lost.contactName, lost.contactPhone, lost.itemDescription], ['Thandi', '76123456', 'Blue backpack with a laptop']);
  assert.deepEqual((await api('GET', '/admin/lost-property', { token: s.ownerB })).json, []);
  assert.equal((await api('GET', '/admin/lost-property', { token: s.con })).status, 403);
  assert.deepEqual((await api('GET', '/admin/inbox-counts', { token: s.owner })).json, { incidents: 1, lostProperty: 3, faults: 0, busesOutOfService: 0 });
  s.lostId = lost.id;
});

test('owner marks items matched, returned or closed; closed items leave the crew list', { skip }, async () => {
  const put = (id, body, token = s.owner) => api('PUT', `/admin/lost-property/${id}`, { token, body });
  assert.equal((await put(s.lostId, { status: 'matched', note: 'Passenger called, collecting Friday' })).json.status, 'matched');
  assert.ok((await api('GET', '/admin/lost-property?status=active', { token: s.owner })).json.some((i) => i.id === s.lostId), 'a matched item is still being dealt with');
  assert.equal((await put(s.lostId, { status: 'returned' })).json.note, 'Passenger called, collecting Friday');
  assert.ok(!(await api('GET', '/admin/lost-property?status=active', { token: s.owner })).json.some((i) => i.id === s.lostId), 'a returned item is done');
  assert.equal((await put(s.lostId, { status: 'bad' })).status, 400);
  assert.equal((await put(99999, { status: 'closed' })).status, 404);
  assert.equal((await put(s.lostId, { status: 'closed' }, s.ownerB)).status, 404);
  assert.equal((await put(s.lostId, { status: 'closed' }, s.con)).status, 403);
  assert.equal((await api('GET', `/trips/${s.trip}/lost-property`, { token: s.con })).json.length, 2);
  assert.equal((await api('GET', '/admin/lost-property?status=returned', { token: s.owner })).json.length, 1);
});

test('lost-property reports are rate limited per phone to stop spam', { skip }, async () => {
  const { createApp } = await import('../src/app.js');
  const limited = createApp({ lostLimit: 2 }).listen(0);
  try {
    await new Promise((r) => limited.once('listening', r));
    const root = `http://127.0.0.1:${limited.address().port}`;
    const send = () => call(root, 'POST', `/public/lost/${s.tokens[0]}`, { body: { itemDescription: 'Hat', journeyDate: today(), contactPhone: '76000000' } });
    assert.deepEqual([(await send()).status, (await send()).status, (await send()).status], [201, 201, 429]);
  } finally {
    limited.close();
  }
});
