import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { readFile as read, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_demodata_test_${process.pid}`;

let admin, db, dir;
const script = new URL('../scripts/demo-data.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const run = (file, extra = {}) => spawnSync(process.execPath, [script, file], { env: { ...process.env, PGDATABASE: dbName, ...extra }, encoding: 'utf8' });

before(async () => {
  if (skip) return;
  const cfg = { host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER };
  admin = new pg.Client({ ...cfg, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  db = new pg.Client({ ...cfg, database: dbName });
  await db.connect();
  const migrations = new URL('../db/migrations/', import.meta.url);
  for (const f of (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort()) await db.query(await read(new URL(f, migrations), 'utf8'));
  dir = await mkdtemp(join(tmpdir(), 'iticket-demo-'));
});

after(async () => {
  if (skip) return;
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
  await rm(dir, { recursive: true, force: true });
});

test('creates a usable test company, keeps passwords out of the output, and will not run twice', { skip }, async () => {
  const file = join(dir, 'creds.txt');
  const first = run(file);
  assert.equal(first.status, 0, first.stderr);
  const creds = await readFile(file, 'utf8');
  const secrets = [...creds.matchAll(/\S+@demo\.test\s+(\S+)/g)].map((m) => m[1]);
  assert.equal(secrets.length, 2);
  assert.ok(secrets.every((p) => p.length >= 10));
  assert.ok(secrets.every((p) => !first.stdout.includes(p) && !first.stderr.includes(p)), 'passwords are never printed');

  process.env.PGDATABASE = dbName;
  const { login } = await import('../src/auth.js');
  const [ownerPw, conductorPw] = secrets;
  assert.equal((await login('owner@demo.test', ownerPw)).user.role, 'owner');
  assert.equal((await login('conductor@demo.test', conductorPw)).user.role, 'conductor');

  const n = async (sql) => (await db.query(sql)).rows[0].n;
  assert.equal(await n('SELECT count(*)::int AS n FROM stops'), 4);
  assert.equal(await n('SELECT count(*)::int AS n FROM fare_rules'), 6);
  assert.equal(await n('SELECT count(*)::int AS n FROM seats'), 15);
  assert.equal(await n(`SELECT count(*)::int AS n FROM buses b WHERE driver_id IS NOT NULL AND standby_driver_id IS NOT NULL AND EXISTS (SELECT 1 FROM bus_conductors c WHERE c.bus_id = b.id)`), 1);

  const again = run(join(dir, 'second.txt'));
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  const { pool } = await import('../src/db.js');
  await pool.end();
});

test('refuses in production and leaves an existing credentials file alone', { skip }, async () => {
  const prod = run(join(dir, 'prod.txt'), { NODE_ENV: 'production' });
  assert.equal(prod.status, 2);
  assert.match(prod.stderr, /production/);
  await assert.rejects(readFile(join(dir, 'prod.txt')), 'no credentials file is written');
  const kept = await readFile(join(dir, 'creds.txt'), 'utf8');
  assert.equal(run(join(dir, 'creds.txt')).status, 1);
  assert.equal(await readFile(join(dir, 'creds.txt'), 'utf8'), kept, 'the credentials file is left as it was');
});
