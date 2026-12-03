import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';
import { hashPassword } from './auth.js';

const PG_UNIQUE = '23505';
const CREW_ROLES = ['conductor', 'driver'];
const COLUMN = { driver: 'driver_id', conductor: 'conductor_id' };

const userExists = () => new HttpError(409, 'USER_EXISTS', 'A user with this email or phone already exists');

export async function createStaff(companyId, { role, fullName, email, phone, password }) {
  const passwordHash = password ? await hashPassword(password) : null;
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (company_id, role, full_name, email, phone, password_hash)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, role, full_name AS "fullName", email, phone`,
      [companyId, role, fullName, email, phone, passwordHash],
    );
    return rows[0];
  } catch (err) {
    if (err.code === PG_UNIQUE) throw userExists();
    throw err;
  }
}

// Each person also shows the bus they are assigned to, if any.
export async function listStaff(companyId) {
  const { rows } = await pool.query(
    `SELECT u.id, u.role, u.full_name AS "fullName", u.email, u.phone, u.active,
            b.id AS "busId", b.registration AS "busRegistration"
       FROM users u
       LEFT JOIN LATERAL (SELECT id, registration FROM buses WHERE company_id = u.company_id AND (driver_id = u.id OR conductor_id = u.id)
                           ORDER BY registration LIMIT 1) b ON true
      WHERE u.company_id = $1 AND u.role IN ('conductor','driver','owner','admin') ORDER BY u.role, u.full_name`,
    [companyId],
  );
  return rows;
}

async function crewMember(db, companyId, userId) {
  const { rows } = await db.query(
    `SELECT id, role, email, phone FROM users WHERE id = $1 AND company_id = $2 AND role = ANY($3::text[]) FOR UPDATE`,
    [userId, companyId, CREW_ROLES],
  );
  if (!rows[0]) throw new HttpError(404, 'USER_NOT_FOUND', 'Staff member not found');
  return rows[0];
}

export async function updateStaff(companyId, userId, { fullName, email, phone }) {
  try {
    return await withTransaction(async (db) => {
      const u = await crewMember(db, companyId, userId);
      if (u.role === 'conductor' && !email && !phone) throw new HttpError(400, 'BAD_INPUT', 'A conductor needs an email or phone to sign in');
      const { rows } = await db.query(
        `UPDATE users SET full_name = $2, email = $3, phone = $4 WHERE id = $1
         RETURNING id, role, full_name AS "fullName", email, phone, active`,
        [userId, fullName, email, phone],
      );
      return rows[0];
    });
  } catch (err) {
    if (err.code === PG_UNIQUE) throw userExists();
    throw err;
  }
}

// Signs the conductor out everywhere, so a lost phone or a shared password stops working at once.
export async function resetStaffPassword(companyId, userId, password) {
  const passwordHash = await hashPassword(password);
  await withTransaction(async (db) => {
    const u = await crewMember(db, companyId, userId);
    if (u.role !== 'conductor') throw new HttpError(422, 'NO_SIGN_IN', 'Only conductors sign in, so only they have a password');
    await db.query('UPDATE users SET password_hash = $2 WHERE id = $1', [userId, passwordHash]);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
  });
}

// A person works on one bus at a time. Assigning them replaces whoever held that role on the bus; null frees them.
export async function setStaffBus(companyId, userId, busId) {
  await withTransaction(async (db) => {
    const u = await crewMember(db, companyId, userId);
    const col = COLUMN[u.role];
    if (busId != null) {
      const bus = await db.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
      if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
      const active = await db.query('SELECT active FROM users WHERE id = $1', [userId]);
      if (!active.rows[0].active) throw new HttpError(422, 'USER_INACTIVE', 'This staff member is deactivated');
    }
    await db.query(`UPDATE buses SET ${col} = NULL WHERE company_id = $1 AND ${col} = $2`, [companyId, userId]);
    if (busId != null) await db.query(`UPDATE buses SET ${col} = $2 WHERE id = $1`, [busId, userId]);
  });
}

// A deactivated conductor can no longer sign in, so leaving them assigned would lock the bus: only the assigned conductor may start it.
export async function setStaffActive(companyId, userId, active) {
  await withTransaction(async (db) => {
    const u = await crewMember(db, companyId, userId);
    await db.query('UPDATE users SET active = $2 WHERE id = $1', [userId, active]);
    if (!active) {
      await db.query(`UPDATE buses SET ${COLUMN[u.role]} = NULL WHERE company_id = $1 AND ${COLUMN[u.role]} = $2`, [companyId, userId]);
      await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
    }
  });
}

// Someone who issued tickets, took payments, ran trips or filed reports stays on record: deactivate them instead.
export async function deleteStaff(companyId, userId) {
  await withTransaction(async (db) => {
    const u = await crewMember(db, companyId, userId);
    const name = (await db.query('SELECT full_name FROM users WHERE id = $1', [userId])).rows[0].full_name;
    const used = (await db.query(
      `SELECT (SELECT count(*) FROM trips WHERE driver_id = $1 OR conductor_id = $1)::int AS trips,
              (SELECT count(*) FROM tickets WHERE issued_by = $1)::int AS tickets,
              (SELECT count(*) FROM payments WHERE recorded_by = $1)::int AS payments,
              (SELECT count(*) FROM incidents WHERE reported_by = $1)::int + (SELECT count(*) FROM lost_property WHERE reported_by = $1)::int AS reports,
              (SELECT count(*) FROM payment_requests WHERE requested_by = $1)::int AS requests`, [userId])).rows[0];
    if (Object.values(used).some((n) => n > 0)) {
      throw new HttpError(409, 'IN_USE', `${name} has trips, tickets, payments or reports on record, so they cannot be deleted. Deactivate them instead; the history is kept.`);
    }
    await db.query(`UPDATE buses SET ${COLUMN[u.role]} = NULL WHERE company_id = $1 AND ${COLUMN[u.role]} = $2`, [companyId, userId]);
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
  });
}
