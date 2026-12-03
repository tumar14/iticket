import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';
import { hashPassword } from './auth.js';

const PG_UNIQUE = '23505';
const PG_EXCLUSION = '23P01';

const conflict = (code, message) => new HttpError(409, code, message);

export async function setRouteActive(companyId, routeId, active) {
  const { rowCount } = await pool.query('UPDATE routes SET active = $3 WHERE id = $1 AND company_id = $2', [routeId, companyId, active]);
  if (!rowCount) throw new HttpError(404, 'ROUTE_NOT_FOUND', 'Route not found');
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

