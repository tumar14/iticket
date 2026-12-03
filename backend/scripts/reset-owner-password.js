// Usage: node scripts/reset-owner-password.js <owner email or phone> <password-file>
// For the platform operator, when an owner is locked out. The password file should be chmod 600 and hold the new password on one line.
// The owner is signed out everywhere. Give them the new password in person and ask them to change it under Setup > Company.
// Only owner and admin accounts can be reset here; staff passwords are reset by the owner in Setup > Staff.
import { readFile } from 'node:fs/promises';
import { pool, withTransaction } from '../src/db.js';
import { hashPassword } from '../src/auth.js';

const [login, passwordFile] = process.argv.slice(2);
if (!login || !passwordFile) {
  console.error('Usage: node scripts/reset-owner-password.js <owner email or phone> <password-file>');
  process.exit(2);
}

const password = (await readFile(passwordFile, 'utf8')).replace(/\r?\n$/, '');
if (password.length < 10) {
  console.error('Password in file must be at least 10 characters');
  process.exit(2);
}

try {
  const found = await pool.query(
    `SELECT u.id, u.full_name, u.role, u.active, c.name AS company
       FROM users u JOIN companies c ON c.id = u.company_id
      WHERE lower(u.email) = lower($1) OR u.phone = $1`, [login]);
  const user = found.rows[0];
  if (!user || !['owner', 'admin'].includes(user.role)) {
    console.error('No owner or admin with that email or phone; nothing changed');
    process.exitCode = 1;
  } else {
    const hash = await hashPassword(password);
    await withTransaction(async (db) => {
      await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [user.id, hash]);
      await db.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
    });
    console.log(`Password reset for ${user.full_name} (${user.role} of ${user.company})${user.active ? '' : '. Note: this account is deactivated and still cannot sign in'}`);
  }
} finally {
  await pool.end();
}
