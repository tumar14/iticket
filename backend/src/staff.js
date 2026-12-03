import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';
import { hashPassword } from './auth.js';

const PG_UNIQUE = '23505';
const CREW_ROLES = ['conductor', 'driver'];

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
            b.id AS "busId", b.registration AS "busRegistration", b.role AS "busRole"
       FROM users u
       LEFT JOIN LATERAL (SELECT x.id, x.registration,
                                 CASE WHEN x.driver_id = u.id THEN 'driver' WHEN x.standby_driver_id = u.id THEN 'standby' ELSE 'conductor' END AS role
                            FROM buses x
                           WHERE x.company_id = u.company_id
                             AND (x.driver_id = u.id OR x.standby_driver_id = u.id OR EXISTS (SELECT 1 FROM bus_conductors bc WHERE bc.bus_id = x.id AND bc.user_id = u.id))
                           ORDER BY x.registration LIMIT 1) b ON true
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

// Takes a person off every bus they are on: as a conductor, as main driver or as standby driver.
async function leaveBuses(db, companyId, userId) {
  await db.query('DELETE FROM bus_conductors WHERE user_id = $1', [userId]);
  await db.query('UPDATE buses SET driver_id = NULL WHERE company_id = $1 AND driver_id = $2', [companyId, userId]);
  await db.query('UPDATE buses SET standby_driver_id = NULL WHERE company_id = $1 AND standby_driver_id = $2', [companyId, userId]);
}

// A person works on one bus at a time. A conductor joins the bus's conductors; a driver becomes its main or standby driver,
// replacing whoever held that place. busId null takes them off their bus.
export async function setStaffBus(companyId, userId, busId, { standby = false } = {}) {
  await withTransaction(async (db) => {
    const u = await crewMember(db, companyId, userId);
    if (standby && u.role !== 'driver') throw new HttpError(422, 'NOT_A_DRIVER', 'Only drivers can be standby');
    if (busId != null) {
      const bus = await db.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
      if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
      const active = await db.query('SELECT active FROM users WHERE id = $1', [userId]);
      if (!active.rows[0].active) throw new HttpError(422, 'USER_INACTIVE', 'This staff member is deactivated');
    }
    await leaveBuses(db, companyId, userId);
    if (busId == null) return;
    if (u.role === 'conductor') await db.query('INSERT INTO bus_conductors (bus_id, user_id) VALUES ($1, $2)', [busId, userId]);
    else await db.query(`UPDATE buses SET ${standby ? 'standby_driver_id' : 'driver_id'} = $2 WHERE id = $1`, [busId, userId]);
  });
}

// A deactivated person is taken off their bus, so the bus is never left depending on someone who can no longer sign in.
export async function setStaffActive(companyId, userId, active) {
  await withTransaction(async (db) => {
    const u = await crewMember(db, companyId, userId);
    await db.query('UPDATE users SET active = $2 WHERE id = $1', [userId, active]);
    if (!active) {
      await leaveBuses(db, companyId, userId);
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
    await leaveBuses(db, companyId, userId);
    await db.query('DELETE FROM users WHERE id = $1', [userId]);
  });
}
