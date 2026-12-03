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
async function applyFare(db, routeId, { stopAId, stopBId, amountCents }, from) {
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
}

async function requireStopsOnRoute(db, routeId, pairs) {
  const ids = [...new Set(pairs.flatMap((p) => [p.stopAId, p.stopBId]))];
  const onRoute = await db.query('SELECT stop_id FROM route_stops WHERE route_id = $1 AND stop_id = ANY($2::bigint[])', [routeId, ids]);
  if (onRoute.rowCount !== ids.length) throw new HttpError(422, 'UNKNOWN_STOP', 'Both stops must be on this route');
}

export async function setFare(companyId, routeId, { stopAId, stopBId, amountCents, effectiveFrom }) {
  try {
    return await withTransaction(async (db) => {
      await requireRoute(db, companyId, routeId);
      await requireStopsOnRoute(db, routeId, [{ stopAId, stopBId }]);
      return applyFare(db, routeId, { stopAId, stopBId, amountCents }, effectiveFrom ?? new Date());
    });
  } catch (err) {
    if (err.code === PG_EXCLUSION) throw conflict('FARE_OVERLAP', 'A fare for this pair already covers that start time');
    throw err;
  }
}

// Many fares at once (the fare table): all are saved together or none are, all starting at the same moment.
export async function setFares(companyId, routeId, fares, effectiveFrom) {
  try {
    return await withTransaction(async (db) => {
      await requireRoute(db, companyId, routeId);
      await requireStopsOnRoute(db, routeId, fares);
      const from = effectiveFrom ?? new Date();
      const saved = [];
      for (const f of fares) saved.push(await applyFare(db, routeId, f, from));
      return saved;
    });
  } catch (err) {
    if (err.code === PG_EXCLUSION) throw conflict('FARE_OVERLAP', 'A fare for one of these pairs already covers that start time');
    throw err;
  }
}

// Fixes the amount of a fare nobody has paid yet (a typing mistake). Once tickets were sold at it, it is history:
// set a new fare instead.
export async function correctFare(companyId, routeId, fareId, amountCents) {
  await withTransaction(async (db) => {
    await requireRoute(db, companyId, routeId);
    const f = (await db.query('SELECT id FROM fare_rules WHERE id = $1 AND route_id = $2 FOR UPDATE', [fareId, routeId])).rows[0];
    if (!f) throw new HttpError(404, 'FARE_NOT_FOUND', 'Fare not found');
    const sold = (await db.query('SELECT count(*)::int AS n FROM tickets WHERE fare_rule_id = $1', [fareId])).rows[0].n;
    if (sold) throw new HttpError(409, 'IN_USE', `${sold === 1 ? '1 ticket was' : `${sold} tickets were`} sold at this fare, so it cannot be changed. Set a new fare instead; this one stays as history.`);
    await db.query('UPDATE fare_rules SET amount_cents = $2 WHERE id = $1', [fareId, amountCents]);
  });
}

const inUse = (message) => new HttpError(409, 'IN_USE', message);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Removing a record is only allowed when nothing else points at it. Trips, tickets and payments are the company's
// business records, so anything with that history is deactivated instead.
export async function deleteRoute(companyId, routeId) {
  await withTransaction(async (db) => {
    const r = await db.query('SELECT name FROM routes WHERE id = $1 AND company_id = $2 FOR UPDATE', [routeId, companyId]);
    if (!r.rows[0]) throw new HttpError(404, 'ROUTE_NOT_FOUND', 'Route not found');
    const trips = (await db.query('SELECT count(*)::int AS n FROM trips WHERE route_id = $1', [routeId])).rows[0].n;
    if (trips) throw inUse(`Route ${r.rows[0].name} has ${plural(trips, 'trip')} on record, so it cannot be deleted. Deactivate it instead; its history is kept.`);
    await db.query('DELETE FROM routes WHERE id = $1', [routeId]);
  });
}

export async function deleteStop(companyId, stopId) {
  await withTransaction(async (db) => {
    const s = await db.query('SELECT name FROM stops WHERE id = $1 AND company_id = $2 FOR UPDATE', [stopId, companyId]);
    if (!s.rows[0]) throw new HttpError(404, 'STOP_NOT_FOUND', 'Stop not found');
    const routes = (await db.query(
      `SELECT DISTINCT r.name FROM route_stops rs JOIN routes r ON r.id = rs.route_id WHERE rs.stop_id = $1 ORDER BY r.name`, [stopId])).rows;
    if (routes.length) throw inUse(`Stop ${s.rows[0].name} is on ${routes.length === 1 ? 'route' : 'routes'} ${routes.map((x) => x.name).join(', ')}. Delete ${routes.length === 1 ? 'that route' : 'those routes'} first.`);
    const tickets = (await db.query('SELECT count(*)::int AS n FROM tickets WHERE board_stop_id = $1 OR alight_stop_id = $1', [stopId])).rows[0].n;
    if (tickets) throw inUse(`Stop ${s.rows[0].name} appears on ${plural(tickets, 'ticket')} on record, so it cannot be deleted.`);
    await db.query('DELETE FROM stops WHERE id = $1', [stopId]);
  });
}

// A fare that tickets were sold on is kept as history. Deleting the newest fare of a pair reopens the one it replaced,
// so a mistaken fare can be taken back.
export async function deleteFare(companyId, routeId, fareId) {
  await withTransaction(async (db) => {
    await requireRoute(db, companyId, routeId);
    const f = (await db.query('SELECT stop_a_id, stop_b_id, effective_from FROM fare_rules WHERE id = $1 AND route_id = $2 FOR UPDATE', [fareId, routeId])).rows[0];
    if (!f) throw new HttpError(404, 'FARE_NOT_FOUND', 'Fare not found');
    const sold = (await db.query('SELECT count(*)::int AS n FROM tickets WHERE fare_rule_id = $1', [fareId])).rows[0].n;
    if (sold) throw inUse(`${plural(sold, 'ticket')} ${sold === 1 ? 'was' : 'were'} sold at this fare, so it cannot be deleted. Set a new fare instead; this one stays as history.`);
    await db.query('DELETE FROM fare_rules WHERE id = $1', [fareId]);
    await db.query(
      `UPDATE fare_rules SET effective_to = NULL
        WHERE route_id = $1 AND LEAST(stop_a_id, stop_b_id) = LEAST($2::bigint, $3::bigint) AND GREATEST(stop_a_id, stop_b_id) = GREATEST($2::bigint, $3::bigint)
          AND effective_to = $4
          AND NOT EXISTS (SELECT 1 FROM fare_rules n WHERE n.route_id = $1 AND n.effective_from >= $4
                            AND LEAST(n.stop_a_id, n.stop_b_id) = LEAST($2::bigint, $3::bigint) AND GREATEST(n.stop_a_id, n.stop_b_id) = GREATEST($2::bigint, $3::bigint))`,
      [routeId, f.stop_a_id, f.stop_b_id, f.effective_from],
    );
  });
}
