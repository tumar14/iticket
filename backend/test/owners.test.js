import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_owners_test_${process.pid}`;
const PW = 'test-only-password';

let server, base, admin, db, dir;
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
const login = (l, p = PW) => api('POST', '/auth/login', { body: { login: l, password: p } });
const script = new URL('../scripts/reset-owner-password.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const reset = (...args) => spawnSync(process.execPath, [script, ...args], { env: { ...process.env, PGDATABASE: dbName }, encoding: 'utf8' });

before(async () => {
  if (skip) return;
  const cfg = { host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER };
  admin = new pg.Client({ ...cfg, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  db = new pg.Client({ ...cfg, database: dbName });
  await db.connect();
  const migrations = new URL('../db/migrations/', import.meta.url);
  for (const f of (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, migrations), 'utf8'));

  process.env.PGDATABASE = dbName;
  const { hashPassword } = await import('../src/auth.js');
  const hash = await hashPassword(PW);
  await db.query(`INSERT INTO companies(name) VALUES ('Co A'),('Co B')`);
  await db.query(
    `INSERT INTO users(company_id, role, full_name, email, password_hash) VALUES
       (1,'owner','Owner A','owner@a.test',$1),(1,'admin','Admin A','admin@a.test',$1),(1,'conductor','Con A','con@a.test',$1),(2,'owner','Owner B','owner@b.test',$1)`,
    [hash],
  );
  const { createApp } = await import('../src/app.js');
  server = createApp({ loginLimit: 1000 }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  s.owner = (await login('owner@a.test')).json.token;
  s.admin = (await login('admin@a.test')).json.token;
  s.con = (await login('con@a.test')).json.token;
  s.ownerB = (await login('owner@b.test')).json.token;
  dir = await mkdtemp(join(tmpdir(), 'iticket-owners-'));
});

after(async () => {
  if (skip) return;
  server?.close();
  const { pool } = await import('../src/db.js');
  await pool.end();
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
  await rm(dir, { recursive: true, force: true });
});

test('an owner adds a co-owner who can sign in and sees the same company', { skip }, async () => {
  const add = (body, token = s.owner) => api('POST', '/admin/owners', { token, body });
  const good = { fullName: 'Partner A', email: 'partner@a.test', phone: '+26876333444', password: 'partner-password-1' };
  assert.equal((await add({ ...good, email: undefined })).status, 400);
  assert.equal((await add({ ...good, email: 'nope' })).status, 400);
  assert.equal((await add({ ...good, password: 'short' })).status, 400);
  assert.equal((await add({ ...good, fullName: '' })).status, 400);
  assert.equal((await add(good, s.admin)).status, 403, 'an admin cannot add owners');
  assert.equal((await add(good, s.con)).status, 403);
  assert.equal((await api('POST', '/admin/owners', { body: good })).status, 401);

  const ok = await add(good);
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  assert.equal(ok.json.active, true);
  assert.ok(!('password' in ok.json) && !('passwordHash' in ok.json));
  s.partner = ok.json.id;
  assert.equal((await add({ ...good, fullName: 'Again', phone: undefined })).json.error, 'USER_EXISTS', 'same email');
  assert.equal((await add({ ...good, fullName: 'Again', email: 'other@a.test' })).json.error, 'USER_EXISTS', 'same phone');

  const signIn = await login('partner@a.test', 'partner-password-1');
  assert.equal(signIn.status, 200);
  assert.equal(signIn.json.user.role, 'owner');
  assert.equal(signIn.json.user.companyId, 1);
  s.partnerToken = signIn.json.token;
  assert.equal((await api('GET', '/admin/company', { token: s.partnerToken })).json.name, 'Co A', 'in the same company');
  assert.equal((await db.query(`SELECT company_id FROM users WHERE email = 'partner@a.test'`)).rows[0].company_id, 1);
});

test('the owner list is company scoped and only owners can read it', { skip }, async () => {
  const list = (await api('GET', '/admin/owners', { token: s.owner })).json;
  assert.deepEqual(list.map((o) => o.fullName), ['Owner A', 'Partner A'], 'admins and conductors are not owners');
  assert.ok(list.every((o) => !('passwordHash' in o)));
  assert.deepEqual((await api('GET', '/admin/owners', { token: s.ownerB })).json.map((o) => o.fullName), ['Owner B']);
  assert.equal((await api('GET', '/admin/owners', { token: s.admin })).status, 403);
  assert.equal((await api('GET', '/admin/owners', { token: s.con })).status, 403);
});

test('deactivating an owner: not yourself, ends their sessions, can be undone', { skip }, async () => {
  const toggle = (id, active, token = s.owner) => api('PUT', `/admin/owners/${id}/active`, { token, body: { active } });
  const ownerA = (await api('GET', '/admin/owners', { token: s.owner })).json.find((o) => o.fullName === 'Owner A').id;

  assert.equal((await toggle(ownerA, false)).json.error, 'CANNOT_DEACTIVATE_SELF');
  assert.equal((await toggle(s.partner, 'no')).status, 400);
  assert.equal((await toggle(s.partner, false, s.admin)).status, 403);
  assert.equal((await toggle(s.partner, false, s.ownerB)).status, 404, 'another company cannot touch them');
  assert.equal((await toggle(99999, false)).status, 404);
  const conId = (await db.query(`SELECT id FROM users WHERE email = 'con@a.test'`)).rows[0].id;
  assert.equal((await toggle(conId, false)).status, 404, 'only owners can be toggled here');

  assert.equal((await toggle(s.partner, false)).status, 204);
  assert.equal((await api('GET', '/admin/company', { token: s.partnerToken })).status, 401, 'their session ended');
  assert.equal((await login('partner@a.test', 'partner-password-1')).status, 401, 'and they cannot sign in');
  assert.equal((await api('GET', '/admin/owners', { token: s.owner })).json.find((o) => o.id === s.partner).active, false);

  assert.equal((await toggle(s.partner, true)).status, 204, 'reactivated');
  const again = await login('partner@a.test', 'partner-password-1');
  assert.equal(again.status, 200, 'and they can sign in again');
  // The partner can deactivate Owner A (a different person), and Owner A can be turned back on.
  assert.equal((await toggle(ownerA, false, again.json.token)).status, 204);
  assert.equal((await api('GET', '/admin/company', { token: s.owner })).status, 401, 'Owner A is signed out');
  assert.equal((await toggle(ownerA, true, again.json.token)).status, 204);
  s.owner = (await login('owner@a.test')).json.token;
});

test('two owners deactivating each other at the same moment cannot lock the company out', { skip }, async () => {
  const second = (await api('POST', '/admin/owners', { token: s.ownerB, body: { fullName: 'Second B', email: 'second@b.test', password: 'second-password-1' } })).json.id;
  const first = (await api('GET', '/admin/owners', { token: s.ownerB })).json.find((o) => o.fullName === 'Owner B').id;
  const secondToken = (await login('second@b.test', 'second-password-1')).json.token;
  const toggle = (id, token) => api('PUT', `/admin/owners/${id}/active`, { token, body: { active: false } });
  const results = await Promise.all([toggle(second, s.ownerB), toggle(first, secondToken)]);
  const active = (await db.query(`SELECT count(*)::int AS n FROM users WHERE company_id = 2 AND role = 'owner' AND active`)).rows[0].n;
  assert.ok(active >= 1, `at least one owner stays active (statuses ${results.map((r) => r.status)})`);
  assert.ok(results.filter((r) => r.status === 204).length <= 1, 'both requests cannot succeed');
  await db.query(`UPDATE users SET active = true WHERE company_id = 2`);
  s.ownerB = (await login('owner@b.test')).json.token;
});

test('reset-owner-password sets a new password, signs the owner out, and never prints it', { skip }, async () => {
  const file = join(dir, 'new.pw');
  await writeFile(file, 'recovered-password-9\n');
  const before = (await login('owner@a.test')).json.token;
  const done = reset('owner@a.test', file);
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /Password reset for Owner A \(owner of Co A\)/);
  assert.ok(!done.stdout.includes('recovered-password-9') && !done.stderr.includes('recovered-password-9'));
  assert.equal((await api('GET', '/admin/company', { token: before })).status, 401, 'old sessions end');
  assert.equal((await login('owner@a.test', PW)).status, 401);
  assert.equal((await login('owner@a.test', 'recovered-password-9')).status, 200);
  s.owner = (await login('owner@a.test', 'recovered-password-9')).json.token;

  assert.equal(reset('OWNER@A.TEST', file).status, 0, 'the email is matched ignoring case');
  assert.equal(reset('+26876333444', file).status, 0, 'a phone number works too');
});

test('reset-owner-password refuses staff, unknown people, short passwords and missing arguments', { skip }, async () => {
  const file = join(dir, 'other.pw');
  await writeFile(file, 'another-password-9');
  const conBefore = (await db.query(`SELECT password_hash FROM users WHERE email = 'con@a.test'`)).rows[0].password_hash;
  const staff = reset('con@a.test', file);
  assert.equal(staff.status, 1);
  assert.match(staff.stderr, /No owner or admin/);
  assert.equal((await db.query(`SELECT password_hash FROM users WHERE email = 'con@a.test'`)).rows[0].password_hash, conBefore, 'a conductor password is not touched');
  assert.equal(reset('nobody@x.test', file).status, 1);
  await writeFile(join(dir, 'short.pw'), 'short');
  assert.equal(reset('owner@a.test', join(dir, 'short.pw')).status, 2);
  assert.equal(reset('owner@a.test').status, 2);
  assert.equal(reset().status, 2);
  assert.ok((await login('owner@a.test', 'recovered-password-9')).status === 200, 'a refused reset changes nothing');
  const admin2 = reset('admin@a.test', file);
  assert.equal(admin2.status, 0, 'admins can be reset too');
});
