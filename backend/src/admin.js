import { randomBytes } from 'node:crypto';
import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';
import { hashPassword } from './auth.js';
import { DEFAULT_LAYOUT, seatLayout } from './layout.js';

const PG_UNIQUE = '23505';
const PG_EXCLUSION = '23P01';

const conflict = (code, message) => new HttpError(409, code, message);

export async function createBus(companyId, { registration, seatCount, standingCapacity, layout = DEFAULT_LAYOUT }) {
  try {
    return await withTransaction(async (db) => {
      const { rows } = await db.query(
        `INSERT INTO buses (company_id, registration, seat_count, standing_capacity, layout, qr_token)
         VALUES ($1,$2,$3,$4,$5,$6)
         RETURNING id, registration, seat_count AS "seatCount", standing_capacity AS "standingCapacity", layout`,
        [companyId, registration, seatCount, standingCapacity, layout, randomBytes(16).toString('base64url')],
      );
      const bus = rows[0];
      // QR tokens are opaque identifiers for the bus or a seat; they never encode a fare.
      const grid = seatLayout(seatCount, layout);
      await db.query(
        `INSERT INTO seats (bus_id, seat_number, qr_token, layout_row, layout_col)
         SELECT $1, * FROM unnest($2::int[], $3::text[], $4::int[], $5::int[])`,
        [bus.id, grid.map((g) => g.seatNumber), grid.map(() => randomBytes(16).toString('base64url')), grid.map((g) => g.row), grid.map((g) => g.col)],
      );
      return bus;
    });
  } catch (err) {
    if (err.code === PG_UNIQUE) throw conflict('BUS_EXISTS', 'A bus with this registration already exists');
    throw err;
  }
}

export async function listBuses(companyId) {
  const { rows } = await pool.query(
    `SELECT b.id, b.registration, b.seat_count AS "seatCount", b.standing_capacity AS "standingCapacity", b.layout, b.active,
            b.driver_id AS "driverId", d.full_name AS "driverName", b.conductor_id AS "conductorId", c.full_name AS "conductorName"
       FROM buses b LEFT JOIN users d ON d.id = b.driver_id LEFT JOIN users c ON c.id = b.conductor_id
      WHERE b.company_id = $1 ORDER BY b.registration`,
    [companyId],
  );
  return rows;
}

// Null clears the assignment. Staff must belong to the same company, be active and have the matching role.
export async function setBusCrew(companyId, busId, { driverId, conductorId }) {
  return withTransaction(async (db) => {
    const bus = await db.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
    if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    for (const [id, role, code] of [[driverId, 'driver', 'DRIVER_NOT_FOUND'], [conductorId, 'conductor', 'CONDUCTOR_NOT_FOUND']]) {
      if (id == null) continue;
      const u = await db.query(`SELECT id FROM users WHERE id = $1 AND company_id = $2 AND role = $3 AND active`, [id, companyId, role]);
      if (!u.rows[0]) throw new HttpError(422, code, `No active ${role} with that id`);
    }
    await db.query('UPDATE buses SET driver_id = $2, conductor_id = $3 WHERE id = $1', [busId, driverId, conductorId]);
  });
}

export async function setBusActive(companyId, busId, active) {
  const { rowCount } = await pool.query('UPDATE buses SET active = $3 WHERE id = $1 AND company_id = $2', [busId, companyId, active]);
  if (!rowCount) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
}

export async function setRouteActive(companyId, routeId, active) {
  const { rowCount } = await pool.query('UPDATE routes SET active = $3 WHERE id = $1 AND company_id = $2', [routeId, companyId, active]);
  if (!rowCount) throw new HttpError(404, 'ROUTE_NOT_FOUND', 'Route not found');
}

export async function listSeats(companyId, busId) {
  const bus = await pool.query('SELECT registration, layout, qr_token AS "qrToken" FROM buses WHERE id = $1 AND company_id = $2', [busId, companyId]);
  if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
  const { rows } = await pool.query(
    `SELECT id, seat_number AS "seatNumber", qr_token AS "qrToken", blocked, layout_row AS row, layout_col AS col
       FROM seats WHERE bus_id = $1 ORDER BY seat_number`,
    [busId],
  );
  return { ...bus.rows[0], seats: rows };
}

// Re-lays the seats on a new pattern. Seat numbers, tickets and QR codes are untouched; only their position changes.
export async function setBusLayout(companyId, busId, layout) {
  return withTransaction(async (db) => {
    const bus = await db.query('SELECT id, seat_count FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
    if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    const grid = seatLayout(bus.rows[0].seat_count, layout);
    await db.query(
      `UPDATE seats s SET layout_row = v.r, layout_col = v.c
         FROM unnest($2::int[], $3::int[], $4::int[]) AS v(n, r, c) WHERE s.bus_id = $1 AND s.seat_number = v.n`,
      [busId, grid.map((g) => g.seatNumber), grid.map((g) => g.row), grid.map((g) => g.col)],
    );
    await db.query('UPDATE buses SET layout = $2 WHERE id = $1', [busId, layout]);
  });
}

export async function setSeatBlocked(companyId, busId, seatNumber, blocked) {
  const { rowCount } = await pool.query(
    `UPDATE seats SET blocked = $4 WHERE bus_id = $1 AND seat_number = $2
        AND EXISTS (SELECT 1 FROM buses WHERE id = $1 AND company_id = $3)`,
    [busId, seatNumber, companyId, blocked],
  );
  if (!rowCount) throw new HttpError(404, 'SEAT_NOT_FOUND', 'Seat not found');
}

export async function createStop(companyId, { name, latitude, longitude }) {
  try {
    const { rows } = await pool.query(
      `INSERT INTO stops (company_id, name, latitude, longitude) VALUES ($1,$2,$3,$4)
       RETURNING id, name, latitude, longitude`,
      [companyId, name, latitude, longitude],
    );
    return rows[0];
  } catch (err) {
    if (err.code === PG_UNIQUE) throw conflict('STOP_EXISTS', 'A stop with this name already exists');
    throw err;
  }
}

export async function listStops(companyId) {
  const { rows } = await pool.query('SELECT id, name, latitude, longitude FROM stops WHERE company_id = $1 ORDER BY name', [companyId]);
  return rows;
}

export async function createRoute(companyId, { name, stops }) {
  try {
    return await withTransaction(async (db) => {
      const ids = stops.map((s) => s.stopId);
      const owned = await db.query('SELECT id FROM stops WHERE company_id = $1 AND id = ANY($2::bigint[])', [companyId, ids]);
      if (owned.rowCount !== new Set(ids).size) throw new HttpError(422, 'UNKNOWN_STOP', 'One or more stops do not exist');

      const { rows } = await db.query('INSERT INTO routes (company_id, name) VALUES ($1,$2) RETURNING id, name', [companyId, name]);
      const route = rows[0];
      await db.query(
        `INSERT INTO route_stops (route_id, stop_id, sequence, distance_from_start_m)
         SELECT $1, * FROM unnest($2::bigint[], $3::int[], $4::int[])`,
        [route.id, ids, stops.map((_, i) => i + 1), stops.map((s) => s.distanceFromStartM)],
      );
      return { ...route, stops: stops.map((s, i) => ({ ...s, sequence: i + 1 })) };
    });
  } catch (err) {
    if (err.code === PG_UNIQUE) {
      throw err.constraint?.startsWith('routes_')
        ? conflict('ROUTE_EXISTS', 'A route with this name already exists')
        : new HttpError(422, 'DUPLICATE_STOP', 'A stop appears twice on the route');
    }
    throw err;
  }
}

export async function listRoutes(companyId) {
  const { rows } = await pool.query(
    `SELECT r.id, r.name, r.active,
            COALESCE(json_agg(json_build_object('stopId', s.id, 'name', s.name, 'sequence', rs.sequence,
                     'distanceFromStartM', rs.distance_from_start_m) ORDER BY rs.sequence)
                     FILTER (WHERE s.id IS NOT NULL), '[]') AS stops
       FROM routes r
       LEFT JOIN route_stops rs ON rs.route_id = r.id
       LEFT JOIN stops s ON s.id = rs.stop_id
      WHERE r.company_id = $1 GROUP BY r.id ORDER BY r.name`,
    [companyId],
  );
  return rows;
}

async function requireRoute(db, companyId, routeId) {
  const { rows } = await db.query('SELECT id FROM routes WHERE id = $1 AND company_id = $2', [routeId, companyId]);
  if (!rows[0]) throw new HttpError(404, 'ROUTE_NOT_FOUND', 'Route not found');
}

export async function listFares(companyId, routeId) {
  await requireRoute(pool, companyId, routeId);
  const { rows } = await pool.query(
    `SELECT f.id, f.stop_a_id AS "stopAId", a.name AS "stopA", f.stop_b_id AS "stopBId", b.name AS "stopB",
            f.amount_cents AS "amountCents", f.effective_from AS "effectiveFrom", f.effective_to AS "effectiveTo"
       FROM fare_rules f JOIN stops a ON a.id = f.stop_a_id JOIN stops b ON b.id = f.stop_b_id
      WHERE f.route_id = $1 ORDER BY LEAST(f.stop_a_id, f.stop_b_id), GREATEST(f.stop_a_id, f.stop_b_id), f.effective_from`,
    [routeId],
  );
  return rows;
}

// Setting a new fare closes the pair's currently open rule at the new rule's start, so history is kept.
export async function setFare(companyId, routeId, { stopAId, stopBId, amountCents, effectiveFrom }) {
  try {
    return await withTransaction(async (db) => {
      await requireRoute(db, companyId, routeId);
      const onRoute = await db.query('SELECT stop_id FROM route_stops WHERE route_id = $1 AND stop_id = ANY($2::bigint[])', [routeId, [stopAId, stopBId]]);
      if (onRoute.rowCount !== 2) throw new HttpError(422, 'UNKNOWN_STOP', 'Both stops must be on this route');

      const from = effectiveFrom ?? new Date();
      await db.query(
        `UPDATE fare_rules SET effective_to = $4
          WHERE route_id = $1 AND LEAST(stop_a_id, stop_b_id) = LEAST($2::bigint, $3::bigint)
            AND GREATEST(stop_a_id, stop_b_id) = GREATEST($2::bigint, $3::bigint)
            AND effective_to IS NULL AND effective_from < $4`,
        [routeId, stopAId, stopBId, from],
      );
      const { rows } = await db.query(
        `INSERT INTO fare_rules (route_id, stop_a_id, stop_b_id, amount_cents, effective_from)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING id, stop_a_id AS "stopAId", stop_b_id AS "stopBId", amount_cents AS "amountCents",
                   effective_from AS "effectiveFrom", effective_to AS "effectiveTo"`,
        [routeId, stopAId, stopBId, amountCents, from],
      );
      return rows[0];
    });
  } catch (err) {
    if (err.code === PG_EXCLUSION) throw conflict('FARE_OVERLAP', 'A fare for this pair already covers that start time');
    throw err;
  }
}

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
    if (err.code === PG_UNIQUE) throw conflict('USER_EXISTS', 'A user with this email or phone already exists');
    throw err;
  }
}

export async function listStaff(companyId) {
  const { rows } = await pool.query(
    `SELECT id, role, full_name AS "fullName", email, phone, active FROM users
      WHERE company_id = $1 AND role IN ('conductor','driver','owner','admin') ORDER BY role, full_name`,
    [companyId],
  );
  return rows;
}

export async function setStaffActive(companyId, userId, active) {
  const { rowCount } = await pool.query(
    `UPDATE users SET active = $3 WHERE id = $1 AND company_id = $2 AND role IN ('conductor','driver')`,
    [userId, companyId, active],
  );
  if (!rowCount) throw new HttpError(404, 'USER_NOT_FOUND', 'Staff member not found');
}
