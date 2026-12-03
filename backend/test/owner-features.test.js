import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_ownerfeat_test_${process.pid}`;
const PW = 'test-only-password';

let server, base, admin, db, createApp;
const s = {};

async function api(method, path, { token, body, root = base } = {}) {
  const res = await fetch(`${root}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const login = async (l, p = PW) => (await api('POST', '/auth/login', { body: { login: l, password: p } }));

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
       (1,'owner','Owner A','owner@a.test',$1),(1,'conductor','Con A','con@a.test',$1),(1,'conductor','Con A2','con2@a.test',$1),(2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );
  await db.query(`INSERT INTO stops(company_id, name) VALUES (1,'A'),(1,'B'),(1,'C'),(2,'X'),(2,'Y')`);
  await db.query(`INSERT INTO routes(company_id, name) VALUES (1,'R1'),(1,'R2'),(2,'RB')`);
  await db.query(`INSERT INTO route_stops(route_id, stop_id, sequence, distance_from_start_m) VALUES (1,1,1,0),(1,2,2,10000),(1,3,3,30000),(2,1,1,0),(2,3,2,20000),(3,4,1,0),(3,5,2,5000)`);

  ({ createApp } = await import('../src/app.js'));
  server = createApp({ loginLimit: 1000, registerLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  s.owner = (await login('owner@a.test')).json.token;
  s.con = (await login('con@a.test')).json.token;
  s.con2 = (await login('con2@a.test')).json.token;
  s.ownerB = (await login('owner@b.test')).json.token;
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

// ---------- registration and approval ----------

const reg = (over = {}) => ({ companyName: 'Swazi Express', fullName: 'Thandi Dlamini', email: 'thandi@swaziexpress.test', phone: '+26876001122', password: 'a-long-password-1', permitNumber: 'RTB-123', acceptedTerms: true, ...over });
const cli = (...args) => spawnSync(process.execPath, [new URL('../scripts/company-status.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), ...args], { env: { ...process.env, PGDATABASE: dbName }, encoding: 'utf8' });

test('registration validates, creates a pending company, and blocks sign-in until approved', { skip }, async () => {
  const post = (body) => api('POST', '/register', { body });
  assert.equal((await post(reg({ acceptedTerms: false }))).status, 400);
  assert.equal((await post(reg({ email: 'nope' }))).status, 400);
  assert.equal((await post(reg({ email: undefined }))).status, 400);
  assert.equal((await post(reg({ phone: undefined }))).status, 400);
  assert.equal((await post(reg({ password: 'short' }))).status, 400);
  assert.equal((await post(reg({ companyName: '' }))).status, 400);

  const ok = await post(reg());
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.json, { status: 'pending' });

  const pending = await login('thandi@swaziexpress.test', 'a-long-password-1');
  assert.equal(pending.status, 403);
  assert.equal(pending.json.error, 'COMPANY_PENDING');
  assert.equal((await login('thandi@swaziexpress.test', 'wrong-password')).status, 401, 'a wrong password still says so');

  assert.equal((await post(reg({ email: 'other@x.test', phone: '+26876999000' }))).json.error, 'COMPANY_EXISTS');
  assert.equal((await post(reg({ companyName: 'SWAZI EXPRESS' }))).json.error, 'COMPANY_EXISTS', 'names are compared ignoring case');
  assert.equal((await post(reg({ companyName: 'Another Co', phone: '+26876999000' }))).json.error, 'USER_EXISTS', 'same email');
  assert.equal((await post(reg({ companyName: 'Another Co', email: 'new@x.test' }))).json.error, 'USER_EXISTS', 'same phone');
  assert.equal((await db.query(`SELECT count(*)::int AS n FROM companies WHERE name ILIKE '%express%'`)).rows[0].n, 1, 'failed registrations leave nothing behind');

  const list = cli('list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /pending\s+Swazi Express .*thandi@swaziexpress\.test.*RTB-123/);
  const id = (await db.query(`SELECT id FROM companies WHERE name = 'Swazi Express'`)).rows[0].id;
  s.newCompany = id;
  assert.equal(cli('approve', String(id)).status, 0);
  assert.equal(cli('approve', String(id)).status, 1, 'approving twice changes nothing');
  const ready = await login('thandi@swaziexpress.test', 'a-long-password-1');
  assert.equal(ready.status, 200);
  assert.equal(ready.json.user.role, 'owner');
  s.newOwner = ready.json.token;
  assert.equal(cli('bogus').status, 2);
});

test('a suspended company is signed out everywhere, and its public bus pages stop working', { skip }, async () => {
  const bus = (await api('POST', '/admin/buses', { token: s.newOwner, body: { registration: 'SE 1', seatCount: 4 } })).json;
  assert.ok(bus.id);
  assert.equal(cli('suspend', String(s.newCompany)).status, 0);
  assert.equal((await api('GET', '/admin/buses', { token: s.newOwner })).status, 401, 'the old session no longer works');
  assert.equal((await login('thandi@swaziexpress.test', 'a-long-password-1')).json.error, 'COMPANY_SUSPENDED');
  assert.equal(cli('reactivate', String(s.newCompany)).status, 0);
  const back = await login('thandi@swaziexpress.test', 'a-long-password-1');
  assert.equal(back.status, 200);
  s.newOwner = back.json.token;
});

test('registration is rate limited per address', { skip }, async () => {
  const tiny = createApp({ registerLimit: 2 }).listen(0);
  await new Promise((r) => tiny.once('listening', r));
  const root = `http://127.0.0.1:${tiny.address().port}`;
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await api('POST', '/register', { root, body: reg({ companyName: `Rate ${i}`, email: `r${i}@x.test`, phone: `+2687700000${i}` }) })).status);
  tiny.close();
  assert.deepEqual(statuses, [201, 201, 429]);
});

test('each company only ever sees its own data', { skip }, async () => {
  await api('POST', '/admin/stops', { token: s.newOwner, body: { name: 'A' } });
  const mine = (await api('GET', '/admin/stops', { token: s.newOwner })).json;
  assert.deepEqual(mine.map((x) => x.name), ['A'], 'a stop with the same name in another company is a different stop');
  assert.equal((await api('GET', '/admin/buses', { token: s.ownerB })).json.some((b) => b.registration === 'SE 1'), false);
  assert.equal((await api('GET', '/admin/staff', { token: s.newOwner })).json.some((u) => u.email === 'owner@a.test'), false);
});

// ---------- company profile and own account ----------

test('the owner edits company details and their own details', { skip }, async () => {
  const got = (await api('GET', '/admin/company', { token: s.owner })).json;
  assert.equal(got.name, 'Co A');
  const put = (body, token = s.owner) => api('PUT', '/admin/company', { token, body });
  const saved = await put({ name: 'Co A Transport', address: '1 Main St, Nhlangano', contactPhone: '+26876111000', contactEmail: 'info@coa.test', permitNumber: 'RTB-77' });
  assert.equal(saved.status, 200);
  assert.deepEqual({ ...saved.json, id: undefined }, { id: undefined, name: 'Co A Transport', status: 'active', address: '1 Main St, Nhlangano', contactPhone: '+26876111000', contactEmail: 'info@coa.test', permitNumber: 'RTB-77' });
  assert.equal((await put({ name: '' })).status, 400);
  assert.equal((await put({ name: 'co b' })).json.error, 'COMPANY_EXISTS');
  assert.equal((await put({ name: 'x' }, s.con)).status, 403);
  assert.equal((await api('GET', '/admin/company', { token: s.ownerB })).json.name, 'Co B', 'each owner reads their own company');
  assert.equal((await put({ name: 'Co B' }, s.ownerB)).status, 200);
  assert.equal((await api('GET', '/admin/company', { token: s.owner })).json.name, 'Co A Transport', 'and cannot change anyone else’s');

  const me = await api('PUT', '/admin/me', { token: s.owner, body: { fullName: 'Owner A Renamed', email: 'owner@a.test', phone: '+26876222000' } });
  assert.equal(me.status, 200);
  assert.equal((await api('GET', '/admin/me', { token: s.owner })).json.fullName, 'Owner A Renamed');
  assert.equal((await api('PUT', '/admin/me', { token: s.owner, body: { fullName: 'X' } })).status, 400, 'must keep a way to sign in');
  assert.equal((await api('PUT', '/admin/me', { token: s.owner, body: { fullName: 'X', email: 'owner@b.test' } })).json.error, 'USER_EXISTS');
});

test('changing the password needs the current one and ends other sessions', { skip }, async () => {
  const other = (await login('owner@a.test')).json.token;
  const change = (body) => api('PUT', '/admin/me/password', { token: s.owner, body });
  assert.equal((await change({ currentPassword: 'wrong-wrong-1', newPassword: 'brand-new-password-1' })).status, 403);
  assert.equal((await change({ currentPassword: PW, newPassword: 'short' })).status, 400);
  assert.equal((await change({ currentPassword: PW, newPassword: 'brand-new-password-1' })).status, 204);
  assert.equal((await api('GET', '/admin/me', { token: s.owner })).status, 200, 'this session stays signed in');
  assert.equal((await api('GET', '/admin/me', { token: other })).status, 401, 'other sessions end');
  assert.equal((await login('owner@a.test', PW)).status, 401);
  const again = await login('owner@a.test', 'brand-new-password-1');
  assert.equal(again.status, 200);
  s.owner = again.json.token;
});

// ---------- bus route assignment ----------

test('a bus is assigned a route; conductors can only start that route, owners can override', { skip }, async () => {
  const conId = (await api('GET', '/admin/staff', { token: s.owner })).json.find((u) => u.email === 'con@a.test').id;
  const made = await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'RT 1', seatCount: 4, routeId: 1, conductorIds: [conId] } });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(made.json.routeId, 1);
  s.bus = made.json.id;
  const listed = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === s.bus);
  assert.equal(listed.routeName, 'R1');

  assert.equal((await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'RT X', seatCount: 4, routeId: 3 } })).status, 422, 'another company’s route');
  assert.equal((await api('PUT', `/admin/buses/${s.bus}/route`, { token: s.ownerB, body: { routeId: 3 } })).status, 404);
  assert.equal((await api('PUT', `/admin/buses/${s.bus}/route`, { token: s.owner, body: { routeId: 3 } })).status, 422);
  assert.equal((await api('PUT', `/admin/buses/${s.bus}/route`, { token: s.con, body: { routeId: 1 } })).status, 403);

  const opts = (await api('GET', '/setup-options', { token: s.con })).json;
  assert.equal(opts.buses.find((b) => b.id === s.bus).routeId, 1, 'the conductor app learns the assigned route');

  const start = (token, routeId) => api('POST', '/trips', { token, body: { busId: s.bus, routeId, direction: 'outbound' } });
  const wrong = await start(s.con, 2);
  assert.equal(wrong.status, 403);
  assert.equal(wrong.json.error, 'WRONG_ROUTE');
  assert.match(wrong.json.message, /RT 1 is assigned to route R1/);
  const right = await start(s.con, 1);
  assert.equal(right.status, 201, JSON.stringify(right.json));
  await api('POST', `/trips/${right.json.id}/complete`, { token: s.con });
  const override = await start(s.owner, 2);
  assert.equal(override.status, 201, 'owners can run any route');
  await api('POST', `/trips/${override.json.id}/complete`, { token: s.owner });

  assert.equal((await api('PUT', `/admin/buses/${s.bus}/route`, { token: s.owner, body: { routeId: null } })).status, 204);
  const free = await start(s.con, 2);
  assert.equal(free.status, 201, 'with no route assigned any route can be started');
  await api('POST', `/trips/${free.json.id}/complete`, { token: s.con });
  await api('PUT', `/admin/buses/${s.bus}/route`, { token: s.owner, body: { routeId: 1 } });
});

test('deleting a route frees the buses that used it', { skip }, async () => {
  const r = (await api('POST', '/admin/routes', { token: s.owner, body: { name: 'Temp', stops: [{ stopId: 1, distanceFromStartM: 0 }, { stopId: 2, distanceFromStartM: 1000 }] } })).json;
  const b = (await api('POST', '/admin/buses', { token: s.owner, body: { registration: 'TMP 1', seatCount: 4, routeId: r.id } })).json;
  assert.equal((await api('DELETE', `/admin/routes/${r.id}`, { token: s.owner })).status, 204);
  assert.equal((await api('GET', '/admin/buses', { token: s.owner })).json.find((x) => x.id === b.id).routeId, null);
});

// ---------- faults ----------

test('faults: reported, block trips while out of service, move through repair, and log every change', { skip }, async () => {
  const report = (body, token = s.owner, bus = s.bus) => api('POST', `/admin/buses/${bus}/faults`, { token, body });
  assert.equal((await report({ severity: 'bad', description: 'x' })).status, 400);
  assert.equal((await report({ severity: 'minor', description: '' })).status, 400);
  assert.equal((await report({ severity: 'minor', description: 'x' }, s.ownerB)).status, 404);
  assert.equal((await report({ severity: 'minor', description: 'x' }, s.con)).status, 403, 'conductors use their own endpoint');

  const minor = await report({ severity: 'minor', description: 'Cracked mirror' });
  assert.equal(minor.status, 201);
  assert.equal(minor.json.status, 'open');
  const ok = await api('POST', '/trips', { token: s.owner, body: { busId: s.bus, routeId: 1, direction: 'outbound' } });
  assert.equal(ok.status, 201, 'a minor fault does not stop the bus');
  await api('POST', `/trips/${ok.json.id}/complete`, { token: s.owner });

  const big = (await report({ severity: 'out_of_service', description: 'Gearbox failure' })).json;
  const blocked = await api('POST', '/trips', { token: s.owner, body: { busId: s.bus, routeId: 1, direction: 'outbound' } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error, 'BUS_OUT_OF_SERVICE');
  assert.match(blocked.json.message, /RT 1 is out of service: Gearbox failure/);
  const list = (await api('GET', '/admin/buses', { token: s.owner })).json.find((b) => b.id === s.bus);
  assert.deepEqual([list.openFaults, list.outOfService], [2, true]);
  const opts = (await api('GET', '/setup-options', { token: s.con })).json.buses.find((b) => b.id === s.bus);
  assert.equal(opts.label, 'RT 1 (out of service)');
  assert.equal(opts.registration, 'RT 1');

  const upd = (id, body, token = s.owner) => api('PUT', `/admin/faults/${id}`, { token, body });
  assert.equal((await upd(big.id, {})).status, 400);
  assert.equal((await upd(big.id, { status: 'fixed' })).status, 400);
  assert.equal((await upd(big.id, { status: 'in_repair' }, s.ownerB)).status, 404);
  assert.equal((await upd(big.id, { status: 'in_repair', note: 'At the garage in Manzini' })).json.status, 'in_repair');
  assert.equal((await api('POST', '/trips', { token: s.owner, body: { busId: s.bus, routeId: 1, direction: 'outbound' } })).status, 409, 'still blocked while in repair');
  const resolved = (await upd(big.id, { status: 'resolved', note: 'Gearbox replaced' })).json;
  assert.equal(resolved.status, 'resolved');
  assert.ok(resolved.resolvedAt);
  const after = await api('POST', '/trips', { token: s.owner, body: { busId: s.bus, routeId: 1, direction: 'outbound' } });
  assert.equal(after.status, 201, 'the bus can run again once the fault is resolved');
  await api('POST', `/trips/${after.json.id}/complete`, { token: s.owner });

  // Reopening and softening
  assert.equal((await upd(big.id, { status: 'open' })).json.resolvedAt, null);
  assert.equal((await upd(big.id, { severity: 'minor', note: 'Runs in a lower gear only' })).json.severity, 'minor');
  const minorTrip = await api('POST', '/trips', { token: s.owner, body: { busId: s.bus, routeId: 1, direction: 'outbound' } });
  assert.equal(minorTrip.status, 201, 'now only a minor fault');
  await api('POST', `/trips/${minorTrip.json.id}/complete`, { token: s.owner });
  const history = (await api('GET', '/admin/faults?status=all', { token: s.owner })).json.find((f) => f.id === big.id);
  assert.deepEqual(history.updates.map((u) => [u.status, u.severity, u.note]), [
    ['open', 'out_of_service', 'Reported'], ['in_repair', 'out_of_service', 'At the garage in Manzini'], ['resolved', 'out_of_service', 'Gearbox replaced'],
    ['open', 'out_of_service', null], ['open', 'minor', 'Runs in a lower gear only'],
  ]);
  assert.equal(history.updates[0].by, 'Owner A Renamed');
});

test('fault lists are filtered, per bus, and company scoped; a bus with faults cannot be deleted', { skip }, async () => {
  const active = (await api('GET', '/admin/faults', { token: s.owner })).json;
  assert.ok(active.length >= 2 && active.every((f) => f.status !== 'resolved'));
  assert.equal((await api('GET', '/admin/faults?status=resolved', { token: s.owner })).json.length, 0);
  assert.equal((await api('GET', '/admin/faults?status=bogus', { token: s.owner })).status, 400);
  assert.deepEqual((await api('GET', '/admin/faults', { token: s.ownerB })).json, []);
  assert.equal((await api('GET', `/admin/buses/${s.bus}/faults`, { token: s.owner })).json.length >= 2, true);
  assert.deepEqual((await api('GET', `/admin/buses/${s.bus}/faults`, { token: s.ownerB })).json, [], 'another company sees nothing for this bus');
  const refused = await api('DELETE', `/admin/buses/${s.bus}`, { token: s.owner });
  assert.equal(refused.status, 409);
  assert.match(refused.json.message, /fault records/);
});

test('a conductor reports a fault on their own bus only', { skip }, async () => {
  const mine = await api('POST', `/buses/${s.bus}/faults`, { token: s.con, body: { severity: 'minor', description: 'Door sticks' } });
  assert.equal(mine.status, 201, JSON.stringify(mine.json));
  assert.equal((await api('POST', `/buses/${s.bus}/faults`, { token: s.con2, body: { severity: 'minor', description: 'Not my bus' } })).json.error, 'NOT_YOUR_BUS');
  assert.equal((await api('POST', `/buses/${s.bus}/faults`, { token: s.ownerB, body: { severity: 'minor', description: 'x' } })).status, 403, 'owners use the admin endpoint');
  assert.equal((await api('POST', `/buses/${s.bus}/faults`, { body: { severity: 'minor', description: 'x' } })).status, 401);
  assert.equal((await api('POST', `/buses/99999/faults`, { token: s.con, body: { severity: 'minor', description: 'x' } })).status, 404);
});

// ---------- fares ----------

test('fares: set many at once, atomically; correct an unsold fare; refuse to change a sold one', { skip }, async () => {
  const bulk = (fares, token = s.owner, effectiveFrom) => api('POST', '/admin/routes/1/fares/bulk', { token, body: { fares, effectiveFrom } });
  const A = { stopAId: 1, stopBId: 2, amountCents: 1000 };
  const B = { stopAId: 1, stopBId: 3, amountCents: 2500 };
  const ok = await bulk([A, B, { stopAId: 2, stopBId: 3, amountCents: 1500 }]);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(ok.json.length, 3);

  assert.equal((await bulk([])).status, 400);
  assert.equal((await bulk([{ ...A, stopBId: 1 }])).status, 400);
  assert.equal((await bulk([A, { stopAId: 2, stopBId: 1, amountCents: 5 }])).status, 400, 'the same pair twice');
  assert.equal((await bulk([{ ...A, amountCents: -1 }])).status, 400);
  assert.equal((await bulk([A], s.ownerB)).status, 404);
  assert.equal((await bulk([A], s.con)).status, 403);

  // All-or-nothing: the second fare names a stop that is not on the route, so the first must not be saved either.
  const before = (await api('GET', '/admin/routes/1/fares', { token: s.owner })).json.length;
  assert.equal((await bulk([{ ...A, amountCents: 1111 }, { stopAId: 1, stopBId: 99, amountCents: 5 }])).status, 422);
  assert.equal((await api('GET', '/admin/routes/1/fares', { token: s.owner })).json.length, before);

  const raised = await bulk([{ ...A, amountCents: 1200 }]);
  assert.equal(raised.status, 201);
  const rules = (await api('GET', '/admin/routes/1/fares', { token: s.owner })).json.filter((f) => f.stopAId === 1 && f.stopBId === 2);
  assert.equal(rules.length, 2, 'the old fare stays as history');
  assert.equal(rules.filter((f) => f.effectiveTo === null).length, 1);

  const newest = rules.find((f) => f.effectiveTo === null);
  const fix = (id, amountCents, token = s.owner) => api('PUT', `/admin/routes/1/fares/${id}`, { token, body: { amountCents } });
  assert.equal((await fix(newest.id, 1250)).status, 204);
  assert.equal((await api('GET', '/admin/routes/1/fares', { token: s.owner })).json.find((f) => f.id === newest.id).amountCents, 1250);
  assert.equal((await fix(newest.id, -5)).status, 400);
  assert.equal((await fix(newest.id, 100, s.ownerB)).status, 404);
  assert.equal((await fix(999999, 100)).status, 404);

  // Sell a ticket at that fare, then it can no longer be corrected.
  const busToken = (await api('GET', `/admin/buses/${s.bus}/seats`, { token: s.owner })).json.qrToken;
  const trip = await api('POST', '/trips', { token: s.owner, body: { busId: s.bus, routeId: 1, direction: 'outbound' } });
  if (trip.status !== 201) {
    // an unresolved out-of-service fault would block; the earlier test left only minor faults
    assert.fail(JSON.stringify(trip.json));
  }
  const sold = await api('POST', `/public/buses/${busToken}/tickets`, { body: { seatNumber: 1, boardStopId: 1, alightStopId: 2, clientTicketId: randomUUID(), passengerName: 'Pax' } });
  assert.equal(sold.status, 201, JSON.stringify(sold.json));
  assert.equal(sold.json.fareCents, 1250);
  const refused = await fix(newest.id, 999);
  assert.equal(refused.status, 409);
  assert.match(refused.json.message, /1 ticket was sold at this fare.*Set a new fare instead/);
  await api('POST', `/trips/${trip.json.id}/complete`, { token: s.owner });
});
