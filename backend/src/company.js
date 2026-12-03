import { createHash } from 'node:crypto';
import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';
import { hashPassword, verifyPassword } from './auth.js';

const PG_UNIQUE = '23505';

const COMPANY = `id, name, status, address, contact_phone AS "contactPhone", contact_email AS "contactEmail", permit_number AS "permitNumber"`;

function duplicate(err) {
  if (err.code !== PG_UNIQUE) return err;
  if (err.constraint === 'companies_name_lower_key') return new HttpError(409, 'COMPANY_EXISTS', 'A company with this name is already registered');
  return new HttpError(409, 'USER_EXISTS', 'A user with this email or phone number already exists');
}

// A new company and its first owner. The company stays 'pending': nobody can sign in until the platform operator approves it.
export async function registerCompany({ companyName, fullName, email, phone, password, permitNumber, address }) {
  const passwordHash = await hashPassword(password);
  try {
    return await withTransaction(async (db) => {
      const c = await db.query(
        `INSERT INTO companies (name, status, address, contact_phone, contact_email, permit_number) VALUES ($1,'pending',$2,$3,$4,$5) RETURNING id`,
        [companyName, address, phone, email, permitNumber],
      );
      await db.query(
        `INSERT INTO users (company_id, role, full_name, email, phone, password_hash) VALUES ($1,'owner',$2,$3,$4,$5)`,
        [c.rows[0].id, fullName, email, phone, passwordHash],
      );
      return { status: 'pending' };
    });
  } catch (err) {
    throw duplicate(err);
  }
}

export async function getCompany(companyId) {
  const { rows } = await pool.query(`SELECT ${COMPANY} FROM companies WHERE id = $1`, [companyId]);
  return rows[0];
}

export async function updateCompany(companyId, { name, address, contactPhone, contactEmail, permitNumber }) {
  try {
    const { rows } = await pool.query(
      `UPDATE companies SET name = $2, address = $3, contact_phone = $4, contact_email = $5, permit_number = $6 WHERE id = $1 RETURNING ${COMPANY}`,
      [companyId, name, address, contactPhone, contactEmail, permitNumber],
    );
    return rows[0];
  } catch (err) {
    throw duplicate(err);
  }
}

export async function getMe(userId) {
  const { rows } = await pool.query('SELECT id, role, full_name AS "fullName", email, phone FROM users WHERE id = $1', [userId]);
  return rows[0];
}

export async function updateMe(userId, { fullName, email, phone }) {
  if (!email && !phone) throw new HttpError(400, 'BAD_INPUT', 'Keep an email or a phone number so you can sign in');
  try {
    const { rows } = await pool.query(
      'UPDATE users SET full_name = $2, email = $3, phone = $4 WHERE id = $1 RETURNING id, role, full_name AS "fullName", email, phone',
      [userId, fullName, email, phone],
    );
    return rows[0];
  } catch (err) {
    throw duplicate(err);
  }
}

// Other sessions are ended, so a changed password also signs out anyone who had been using the old one.
export async function changePassword(userId, currentToken, { currentPassword, newPassword }) {
  const { rows } = await pool.query('SELECT password_hash FROM users WHERE id = $1', [userId]);
  if (!rows[0]?.password_hash || !(await verifyPassword(currentPassword, rows[0].password_hash))) {
    throw new HttpError(403, 'BAD_PASSWORD', 'The current password is not right');
  }
  const hash = await hashPassword(newPassword);
  await withTransaction(async (db) => {
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, hash]);
    await db.query('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [userId, createHash('sha256').update(currentToken).digest()]);
  });
}
