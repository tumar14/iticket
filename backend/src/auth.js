import { randomBytes, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { pool } from './db.js';
import { HttpError } from './errors.js';

const scryptAsync = promisify(scrypt);
const SESSION_HOURS = 12;

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  const [scheme, saltHex, keyHex] = (stored ?? '').split('$');
  if (scheme !== 'scrypt' || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, 'hex');
  const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
}

const sha256 = (s) => createHash('sha256').update(s).digest();

// Dummy hash so a login for an unknown user costs the same as one for a known user.
const DUMMY_HASH = await hashPassword('not-a-real-password');

export async function login(identifier, password) {
  const { rows } = await pool.query(
    `SELECT id, company_id, role, full_name, password_hash
       FROM users
      WHERE active AND (lower(email) = lower($1) OR phone = $1)`,
    [identifier],
  );
  const user = rows[0];
  const ok = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok) throw new HttpError(401, 'BAD_CREDENTIALS', 'Wrong login or password');
  if (user.company_id != null) {
    const { rows: co } = await pool.query('SELECT status FROM companies WHERE id = $1', [user.company_id]);
    if (co[0]?.status === 'pending') throw new HttpError(403, 'COMPANY_PENDING', 'Your company registration is waiting for approval. We will contact you on the phone number you gave.');
    if (co[0]?.status !== 'active') throw new HttpError(403, 'COMPANY_SUSPENDED', 'This company account is suspended. Contact the platform operator.');
  }

  await pool.query('DELETE FROM sessions WHERE expires_at < now()');
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, now() + make_interval(hours => $3))`,
    [sha256(token), user.id, SESSION_HOURS],
  );
  return { token, user: { id: user.id, companyId: user.company_id, role: user.role, fullName: user.full_name } };
}

export async function logout(token) {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}

export function requireAuth(...roles) {
  return async (req, _res, next) => {
    try {
      const header = req.get('authorization') ?? '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : null;
      if (!token) throw new HttpError(401, 'NO_TOKEN', 'Sign in required');
      const { rows } = await pool.query(
        `SELECT u.id, u.company_id, u.role, u.full_name
           FROM sessions s JOIN users u ON u.id = s.user_id
           LEFT JOIN companies c ON c.id = u.company_id
          WHERE s.token_hash = $1 AND s.expires_at > now() AND u.active AND (u.company_id IS NULL OR c.status = 'active')`,
        [sha256(token)],
      );
      const u = rows[0];
      if (!u) throw new HttpError(401, 'BAD_TOKEN', 'Session expired, sign in again');
      if (roles.length && !roles.includes(u.role)) throw new HttpError(403, 'FORBIDDEN', 'Not allowed for your role');
      req.user = { id: u.id, companyId: u.company_id, role: u.role, fullName: u.full_name };
      req.token = token;
      next();
    } catch (err) {
      next(err);
    }
  };
}
