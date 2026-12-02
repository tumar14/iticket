import { readFile } from 'node:fs/promises';
import pg from 'pg';

// bigint ids and counts fit comfortably in a JS number at this scale.
pg.types.setTypeParser(20, Number);

// The password is read from the file named by PGPASSWORD_FILE (chmod 600), never from an env var or command line.
// Without it, pg falls back to PGPASSFILE / ~/.pgpass for local development.
const passwordFile = process.env.PGPASSWORD_FILE;

export const pool = new pg.Pool({
  host: process.env.PGHOST ?? 'localhost',
  port: Number(process.env.PGPORT ?? 5432),
  user: process.env.PGUSER,
  database: process.env.PGDATABASE,
  ...(passwordFile ? { password: async () => (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/, '') } : {}),
  max: 10,
});

export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
