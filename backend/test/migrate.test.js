import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { migrate, unwrap } from '../src/migrate.js';

const skip = process.env.PGUSER ? false : 'PGUSER not set, skipping DB integration tests';
const dbName = `iticket_migrate_test_${process.pid}`;
let admin, db;

before(async () => {
  if (skip) return;
  const cfg = { host: process.env.PGHOST ?? 'localhost', user: process.env.PGUSER };
  admin = new pg.Client({ ...cfg, database: 'postgres' });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  db = new pg.Client({ ...cfg, database: dbName });
  await db.connect();
});

after(async () => {
  if (skip) return;
  await db.end();
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.end();
});

test('unwrap requires the BEGIN/COMMIT wrapper', () => {
  assert.equal(unwrap('-- note\nBEGIN;\nSELECT 1;\nCOMMIT;\n', 'x.sql').trim(), 'SELECT 1;');
  assert.throws(() => unwrap('SELECT 1;', 'bad.sql'), /must start with BEGIN/);
});

test('real migrations apply once, in order, and a second run does nothing', { skip }, async () => {
  const first = await migrate(db);
  assert.deepEqual(first, ['001_init.sql', '002_auth.sql', '003_session_expiry_index.sql', '004_bus_crew.sql', '005_seat_layout.sql', '006_incidents_lost_property.sql', '007_payment_requests.sql', '008_bus_details.sql', '009_company_profile_faults.sql', '010_crew_roster.sql']);
  assert.deepEqual(await migrate(db), []);
  const { rows } = await db.query('SELECT name FROM schema_migrations ORDER BY name');
  assert.deepEqual(rows.map((r) => r.name), first);
  assert.equal((await db.query(`SELECT to_regclass('public.sessions') AS t`)).rows[0].t, 'sessions');
});

test('a failing migration rolls back completely and is not recorded', { skip }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'iticket-mig-'));
  try {
    await writeFile(join(dir, '001_ok.sql'), 'BEGIN;\nCREATE TABLE mig_ok (id int);\nCOMMIT;\n');
    await writeFile(join(dir, '002_bad.sql'), 'BEGIN;\nCREATE TABLE mig_half (id int);\nSELECT 1/0;\nCOMMIT;\n');
    await assert.rejects(migrate(db, pathToFileURL(dir + '/')), /002_bad\.sql failed and was rolled back/);
    assert.equal((await db.query(`SELECT to_regclass('public.mig_ok') AS t`)).rows[0].t, 'mig_ok');
    assert.equal((await db.query(`SELECT to_regclass('public.mig_half') AS t`)).rows[0].t, null);
    assert.equal((await db.query(`SELECT 1 FROM schema_migrations WHERE name = '002_bad.sql'`)).rowCount, 0);
    assert.equal((await db.query(`SELECT 1 FROM schema_migrations WHERE name = '001_ok.sql'`)).rowCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
