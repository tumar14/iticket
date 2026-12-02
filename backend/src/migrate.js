import { readdir, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const DEFAULT_DIR = new URL('../db/migrations/', import.meta.url);

// Each migration file is wrapped in BEGIN; ... COMMIT;. The wrapper is replaced so the SQL and its
// schema_migrations row commit together or not at all.
export function unwrap(sql, file) {
  const m = sql.match(/^\s*(?:--[^\n]*\n\s*)*BEGIN;([\s\S]*)COMMIT;\s*$/i);
  if (!m) throw new Error(`${file} must start with BEGIN; and end with COMMIT;`);
  return m[1];
}

export async function migrate(client, dir = DEFAULT_DIR, log = () => {}) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();

  const applied = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const body = unwrap(await readFile(new URL(file, dir), 'utf8'), file);
    await client.query('BEGIN');
    try {
      await client.query(body);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${file} failed and was rolled back: ${err.message}`);
    }
    log(`applied ${file}`);
    applied.push(file);
  }
  return applied;
}

// CLI: node src/migrate.js   (uses PGHOST, PGPORT, PGUSER, PGDATABASE and PGPASSWORD_FILE or PGPASSFILE)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { pool } = await import('./db.js');
  const client = await pool.connect();
  try {
    const applied = await migrate(client, DEFAULT_DIR, console.log);
    console.log(applied.length ? `${applied.length} migration(s) applied` : 'Database is up to date');
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}
