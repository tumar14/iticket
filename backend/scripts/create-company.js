// Usage: node scripts/create-company.js "<company name>" "<owner full name>" <owner email> <password-file>
// The password file should be chmod 600 and contain the password on one line.
import { readFile } from 'node:fs/promises';
import { pool, withTransaction } from '../src/db.js';
import { hashPassword } from '../src/auth.js';

const [name, fullName, email, passwordFile] = process.argv.slice(2);
if (!name || !fullName || !email || !passwordFile) {
  console.error('Usage: node scripts/create-company.js "<company>" "<owner name>" <owner email> <password-file>');
  process.exit(2);
}
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Owner email is not a valid address');
  process.exit(2);
}

const password = (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/, '');
if (password.length < 10) {
  console.error('Password in file must be at least 10 characters');
  process.exit(2);
}

try {
  const result = await withTransaction(async (db) => {
    const company = await db.query('INSERT INTO companies (name) VALUES ($1) RETURNING id', [name]);
    const user = await db.query(
      `INSERT INTO users (company_id, role, full_name, email, password_hash) VALUES ($1,'owner',$2,$3,$4) RETURNING id`,
      [company.rows[0].id, fullName, email, await hashPassword(password)],
    );
    return { companyId: company.rows[0].id, ownerId: user.rows[0].id };
  });
  console.log(`Created company ${result.companyId} with owner ${result.ownerId}`);
} catch (err) {
  if (err.code !== '23505') throw err;
  console.error('A user with this email already exists; nothing was created');
  process.exitCode = 1;
} finally {
  await pool.end();
}
