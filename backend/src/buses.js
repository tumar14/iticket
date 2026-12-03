import { randomBytes } from 'node:crypto';
import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';
import { DEFAULT_LAYOUT, gridColumns, layoutColumns, readingOrder, seatLayout } from './layout.js';

const PG_UNIQUE = '23505';

const conflict = (code, message) => new HttpError(409, code, message);
const newToken = () => randomBytes(16).toString('base64url');

// Staff must belong to the company, be active and have the matching role. Null means "nobody".
async function checkRoute(db, companyId, routeId) {
  if (routeId == null) return;
  const r = await db.query('SELECT id FROM routes WHERE id = $1 AND company_id = $2 AND active', [routeId, companyId]);
  if (!r.rows[0]) throw new HttpError(422, 'ROUTE_NOT_FOUND', 'No active route with that id');
}

export const MAX_CONDUCTORS = 10;

// Staff must belong to the company, be active and have the matching role. Null means "nobody".
async function checkCrew(db, companyId, { driverId, standbyDriverId, conductorIds }) {
  if (driverId != null && driverId === standbyDriverId) throw new HttpError(422, 'SAME_DRIVER', 'The standby driver must be a different person from the main driver');
  const checks = [[driverId, 'driver', 'DRIVER_NOT_FOUND'], [standbyDriverId, 'driver', 'STANDBY_NOT_FOUND'], ...conductorIds.map((id) => [id, 'conductor', 'CONDUCTOR_NOT_FOUND'])];
  for (const [id, role, code] of checks) {
    if (id == null) continue;
    const u = await db.query('SELECT id FROM users WHERE id = $1 AND company_id = $2 AND role = $3 AND active', [id, companyId, role]);
    if (!u.rows[0]) throw new HttpError(422, code, `No active ${role} with that id`);
  }
}

function setConductors(db, busId, conductorIds) {
  return db.query(
    `WITH gone AS (DELETE FROM bus_conductors WHERE bus_id = $1 AND user_id <> ALL($2::bigint[]))
     INSERT INTO bus_conductors (bus_id, user_id) SELECT $1::bigint, unnest($2::bigint[]) ON CONFLICT DO NOTHING`,
    [busId, conductorIds],
  );
}

const BUS_COLUMNS = `id, registration, make, model, year_of_manufacture AS "yearOfManufacture", seat_count AS "seatCount",
                     standing_capacity AS "standingCapacity", layout, layout_columns AS "layoutColumns", route_id AS "routeId"`;

function insertSeats(db, busId, grid) {
  return db.query(
    `INSERT INTO seats (bus_id, seat_number, qr_token, layout_row, layout_col)
     SELECT $1, * FROM unnest($2::int[], $3::text[], $4::int[], $5::int[])`,
    [busId, grid.map((g) => g.seatNumber), grid.map(newToken), grid.map((g) => g.row), grid.map((g) => g.col)],
  );
}

// Seats come either from a hand-drawn plan (seats: [{row, col}], numbered in reading order) or from a pattern and a count.
export async function createBus(companyId, { registration, make = null, model = null, yearOfManufacture = null, seatCount, standingCapacity = 0, layout = DEFAULT_LAYOUT, seats = null, driverId = null, standbyDriverId = null, conductorIds = [], routeId = null }) {
  try {
    return await withTransaction(async (db) => {
      await checkCrew(db, companyId, { driverId, standbyDriverId, conductorIds });
      await checkRoute(db, companyId, routeId);
      const grid = seats ? readingOrder(seats).map((s, i) => ({ seatNumber: i + 1, row: s.row, col: s.col })) : seatLayout(seatCount, layout);
      const { rows } = await db.query(
        `INSERT INTO buses (company_id, registration, make, model, year_of_manufacture, seat_count, standing_capacity, layout, layout_columns, qr_token, driver_id, standby_driver_id, route_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING ${BUS_COLUMNS}, driver_id AS "driverId", standby_driver_id AS "standbyDriverId"`,
        [companyId, registration, make, model, yearOfManufacture, grid.length, standingCapacity, seats ? 'custom' : layout,
          seats ? gridColumns(grid) : layoutColumns(layout), newToken(), driverId, standbyDriverId, routeId],
      );
      const bus = { ...rows[0], conductorIds };
      await setConductors(db, bus.id, conductorIds);
      // QR tokens are opaque identifiers for the bus or a seat; they never encode a fare.
      await insertSeats(db, bus.id, grid);
      return bus;
    });
  } catch (err) {
    if (err.code === PG_UNIQUE) throw conflict('BUS_EXISTS', 'A bus with this registration already exists');
    throw err;
  }
}

export async function listBuses(companyId) {
  const { rows } = await pool.query(
    `SELECT b.id, b.registration, b.make, b.model, b.year_of_manufacture AS "yearOfManufacture", b.seat_count AS "seatCount",
            b.standing_capacity AS "standingCapacity", b.layout, b.active,
            b.driver_id AS "driverId", d.full_name AS "driverName", b.standby_driver_id AS "standbyDriverId", sd.full_name AS "standbyDriverName",
            COALESCE((SELECT json_agg(json_build_object('id', cu.id, 'fullName', cu.full_name) ORDER BY cu.full_name)
                        FROM bus_conductors bc JOIN users cu ON cu.id = bc.user_id WHERE bc.bus_id = b.id), '[]') AS conductors,
            b.route_id AS "routeId", r.name AS "routeName",
            (SELECT count(*) FROM bus_faults f WHERE f.bus_id = b.id AND f.status <> 'resolved')::int AS "openFaults",
            EXISTS (SELECT 1 FROM bus_faults f WHERE f.bus_id = b.id AND f.status <> 'resolved' AND f.severity = 'out_of_service') AS "outOfService",
            CASE WHEN p.bus_id IS NULL THEN NULL
                 ELSE '/bus-photo/' || b.qr_token || '?v=' || extract(epoch FROM p.updated_at)::bigint END AS "photoUrl"
       FROM buses b LEFT JOIN users d ON d.id = b.driver_id LEFT JOIN users sd ON sd.id = b.standby_driver_id
       LEFT JOIN bus_photos p ON p.bus_id = b.id
       LEFT JOIN routes r ON r.id = b.route_id
      WHERE b.company_id = $1 ORDER BY b.registration`,
    [companyId],
  );
  return rows;
}

export async function updateBusDetails(companyId, busId, { registration, make, model, yearOfManufacture, standingCapacity }) {
  try {
    const { rows } = await pool.query(
      `UPDATE buses SET registration = $3, make = $4, model = $5, year_of_manufacture = $6, standing_capacity = $7
        WHERE id = $1 AND company_id = $2 RETURNING ${BUS_COLUMNS}`,
      [busId, companyId, registration, make, model, yearOfManufacture, standingCapacity],
    );
    if (!rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    return rows[0];
  } catch (err) {
    if (err.code === PG_UNIQUE) throw conflict('BUS_EXISTS', 'A bus with this registration already exists');
    throw err;
  }
}

// Null clears the assignment.
export async function setBusCrew(companyId, busId, { driverId, standbyDriverId, conductorIds }) {
  return withTransaction(async (db) => {
    const bus = await db.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
    if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    await checkCrew(db, companyId, { driverId, standbyDriverId, conductorIds });
    await db.query('UPDATE buses SET driver_id = $2, standby_driver_id = $3 WHERE id = $1', [busId, driverId, standbyDriverId]);
    await setConductors(db, busId, conductorIds);
  });
}

// The route the bus normally runs. Null clears it.
export async function setBusRoute(companyId, busId, routeId) {
  await withTransaction(async (db) => {
    const bus = await db.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
    if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    await checkRoute(db, companyId, routeId);
    await db.query('UPDATE buses SET route_id = $2 WHERE id = $1', [busId, routeId]);
  });
}

export async function setBusActive(companyId, busId, active) {
  const { rowCount } = await pool.query('UPDATE buses SET active = $3 WHERE id = $1 AND company_id = $2', [busId, companyId, active]);
  if (!rowCount) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
}

// "hasHistory" seats have tickets on record. They can be moved but never removed, because the tickets point at them.
export async function listSeats(companyId, busId) {
  const bus = await pool.query('SELECT registration, layout, layout_columns AS "layoutColumns", qr_token AS "qrToken" FROM buses WHERE id = $1 AND company_id = $2', [busId, companyId]);
  if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
  const { rows } = await pool.query(
    `SELECT s.id, s.seat_number AS "seatNumber", s.qr_token AS "qrToken", s.blocked, s.layout_row AS row, s.layout_col AS col,
            EXISTS (SELECT 1 FROM tickets t WHERE t.seat_id = s.id) AS "hasHistory"
       FROM seats s WHERE s.bus_id = $1 ORDER BY s.seat_number`,
    [busId],
  );
  return { ...bus.rows[0], seats: rows };
}

// Moves seats to a pattern (existing seats are laid out in seat-number order) or to a hand-drawn plan.
// Existing seats keep their number, ticket history and printed QR code; a seat left out of a plan is deleted, but only if it
// never had a ticket. renumber (only for buses with no tickets at all) numbers every seat in reading order.
export async function setBusLayout(companyId, busId, { layout, seats, renumber = false }) {
  return withTransaction(async (db) => {
    const bus = await db.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
    if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    const existing = (await db.query(
      `SELECT s.id, s.seat_number AS "seatNumber", EXISTS (SELECT 1 FROM tickets t WHERE t.seat_id = s.id) AS "hasHistory"
         FROM seats s WHERE s.bus_id = $1 ORDER BY s.seat_number`, [busId])).rows;

    if (!seats) {
      const grid = seatLayout(existing.length, layout);
      await db.query(
        `UPDATE seats s SET layout_row = v.r, layout_col = v.c
           FROM unnest($2::int[], $3::int[], $4::int[]) AS v(n, r, c) WHERE s.bus_id = $1 AND s.seat_number = v.n`,
        [busId, existing.map((e) => e.seatNumber), grid.map((g) => g.row), grid.map((g) => g.col)],
      );
      await db.query('UPDATE buses SET layout = $2, layout_columns = $3 WHERE id = $1', [busId, layout, layoutColumns(layout)]);
      return;
    }

    const byNumber = new Map(existing.map((e) => [e.seatNumber, e]));
    const unknown = seats.filter((s) => s.seatNumber != null && !byNumber.has(s.seatNumber));
    if (unknown.length) throw new HttpError(422, 'SEAT_NOT_FOUND', `Seat ${unknown[0].seatNumber} does not exist on this bus`);
    const kept = new Set(seats.filter((s) => s.seatNumber != null).map((s) => s.seatNumber));
    const removed = existing.filter((e) => !kept.has(e.seatNumber));
    const stuck = removed.filter((e) => e.hasHistory);
    if (stuck.length) {
      const many = stuck.length > 1;
      throw conflict('SEAT_HAS_HISTORY', `Seat ${stuck.map((e) => e.seatNumber).join(', ')} ${many ? 'have' : 'has'} tickets on record and cannot be removed. Mark ${many ? 'them' : 'it'} out of use instead.`);
    }
    if (renumber && existing.some((e) => e.hasHistory)) {
      throw conflict('CANNOT_RENUMBER', 'Seats cannot be renumbered once tickets have been issued on this bus');
    }

    if (removed.length) await db.query('DELETE FROM seats WHERE bus_id = $1 AND id = ANY($2::bigint[])', [busId, removed.map((e) => e.id)]);

    const ordered = readingOrder(seats);
    let next = Math.max(0, ...kept) + 1;
    const plan = ordered.map((s, i) => ({ ...s, finalNumber: renumber ? i + 1 : (s.seatNumber ?? next++) }));

    // Park the numbers first so a swap (seat 2 becomes 3, seat 3 becomes 2) cannot trip the unique constraint.
    await db.query('UPDATE seats SET seat_number = seat_number + 1000000 WHERE bus_id = $1', [busId]);
    const old = plan.filter((p) => p.seatNumber != null);
    await db.query(
      `UPDATE seats s SET seat_number = v.final, layout_row = v.r, layout_col = v.c
         FROM unnest($2::int[], $3::int[], $4::int[], $5::int[]) AS v(n, final, r, c)
        WHERE s.bus_id = $1 AND s.seat_number = v.n + 1000000`,
      [busId, old.map((p) => p.seatNumber), old.map((p) => p.finalNumber), old.map((p) => p.row), old.map((p) => p.col)],
    );
    const fresh = plan.filter((p) => p.seatNumber == null);
    if (fresh.length) await insertSeats(db, busId, fresh.map((p) => ({ seatNumber: p.finalNumber, row: p.row, col: p.col })));
    await db.query('UPDATE buses SET layout = $2, layout_columns = $3, seat_count = $4 WHERE id = $1', [busId, 'custom', gridColumns(plan), plan.length]);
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

// Only these image types are stored, recognised by their first bytes rather than by what the browser claims.
// SVG is not allowed because it can carry script.
export function sniffImage(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

export async function setBusPhoto(companyId, busId, data) {
  const type = sniffImage(data);
  if (!type) throw new HttpError(415, 'BAD_IMAGE', 'The photo must be a JPEG, PNG or WebP image');
  const { rowCount } = await pool.query(
    `INSERT INTO bus_photos (bus_id, content_type, data) SELECT id, $3, $4 FROM buses WHERE id = $1 AND company_id = $2
     ON CONFLICT (bus_id) DO UPDATE SET content_type = EXCLUDED.content_type, data = EXCLUDED.data, updated_at = now()`,
    [busId, companyId, type, data],
  );
  if (!rowCount) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
}

export async function deleteBusPhoto(companyId, busId) {
  const bus = await pool.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2', [busId, companyId]);
  if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
  await pool.query('DELETE FROM bus_photos WHERE bus_id = $1', [busId]);
}

// Served by the bus's door-code token so it can also appear on the passenger page. A photo of a bus is not sensitive.
export async function busPhotoByToken(token) {
  const { rows } = await pool.query(
    `SELECT p.content_type AS "contentType", p.data, p.updated_at AS "updatedAt"
       FROM bus_photos p JOIN buses b ON b.id = p.bus_id WHERE b.qr_token = $1`, [token]);
  return rows[0] ?? null;
}

// A bus that has run trips or has reports against it is deactivated, not deleted. Its seats and photo go with it.
export async function deleteBus(companyId, busId) {
  await withTransaction(async (db) => {
    const b = await db.query('SELECT registration FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, companyId]);
    if (!b.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    const used = (await db.query(
      `SELECT (SELECT count(*) FROM trips WHERE bus_id = $1)::int AS trips,
              (SELECT count(*) FROM incidents WHERE bus_id = $1)::int + (SELECT count(*) FROM lost_property WHERE bus_id = $1)::int AS reports,
              (SELECT count(*) FROM bus_faults WHERE bus_id = $1)::int AS faults`, [busId])).rows[0];
    if (used.trips || used.reports || used.faults) {
      const parts = [used.trips && `${used.trips} ${used.trips === 1 ? 'trip' : 'trips'}`, used.reports && `${used.reports} ${used.reports === 1 ? 'report' : 'reports'}`, used.faults && `${used.faults} ${used.faults === 1 ? 'fault record' : 'fault records'}`].filter(Boolean).join(' and ');
      throw conflict('IN_USE', `Bus ${b.rows[0].registration} has ${parts} on record, so it cannot be deleted. Deactivate it instead; its history is kept.`);
    }
    await db.query('DELETE FROM buses WHERE id = $1', [busId]);
  });
}
