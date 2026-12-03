import { pool } from './db.js';
import { HttpError } from './errors.js';
import { orderedStops } from './fare.js';

const TZ = 'Africa/Mbabane';

// Dimension expressions are fixed strings, never built from user input.
const DIMENSIONS = {
  bus: { select: 'b.registration', label: 'bus' },
  route: { select: 'r.name', label: 'route' },
  conductor: { select: `COALESCE(c.full_name, 'Unassigned')`, label: 'conductor' },
};

// Weeks start on Monday and are labelled by that date; months by YYYY-MM. Fixed strings, never built from input.
const PERIODS = {
  day: `to_char((k.created_at AT TIME ZONE '${TZ}')::date, 'YYYY-MM-DD')`,
  week: `to_char(date_trunc('week', k.created_at AT TIME ZONE '${TZ}'), 'YYYY-MM-DD')`,
  month: `to_char(date_trunc('month', k.created_at AT TIME ZONE '${TZ}'), 'YYYY-MM')`,
};
export const PERIOD_NAMES = Object.keys(PERIODS);

const FROM = `
  FROM tickets k
  JOIN trips tr ON tr.id = k.trip_id
  JOIN buses b ON b.id = tr.bus_id
  JOIN routes r ON r.id = tr.route_id
  LEFT JOIN users c ON c.id = tr.conductor_id
  LEFT JOIN (SELECT ticket_id, sum(amount_cents) AS paid FROM payments GROUP BY ticket_id) p ON p.ticket_id = k.id
 WHERE k.company_id = $1 AND k.status <> 'cancelled' AND k.created_at >= $2 AND k.created_at < $3`;

export async function revenueReport(companyId, from, to, period = 'day') {
  if (!(to > from)) throw new HttpError(400, 'BAD_INPUT', 'to must be after from');
  if (!PERIODS[period]) throw new HttpError(400, 'BAD_INPUT', `period: must be one of ${PERIOD_NAMES.join(', ')}`);
  const args = [companyId, from, to];

  const groups = {};
  for (const [key, d] of Object.entries({ ...DIMENSIONS, period: { select: PERIODS[period] } })) {
    const { rows } = await pool.query(
      `SELECT ${d.select} AS name, count(*) AS tickets,
              count(*) FILTER (WHERE COALESCE(p.paid, 0) >= k.fare_cents) AS "paidTickets",
              COALESCE(sum(k.fare_cents), 0) AS "expectedCents",
              COALESCE(sum(LEAST(COALESCE(p.paid, 0), k.fare_cents)), 0) AS "collectedCents"
         ${FROM} GROUP BY 1 ORDER BY ${key === 'period' ? '1' : '"expectedCents" DESC, 1'}`,
      args,
    );
    groups[key] = rows.map((r) => ({
      name: r.name,
      tickets: r.tickets,
      paidTickets: r.paidTickets,
      expectedCents: Number(r.expectedCents),
      collectedCents: Number(r.collectedCents),
      outstandingCents: Number(r.expectedCents) - Number(r.collectedCents),
    }));
  }

  const methods = await pool.query(
    `SELECT pm.method, sum(pm.amount_cents) AS cents
       FROM payments pm JOIN tickets k ON k.id = pm.ticket_id JOIN trips tr ON tr.id = k.trip_id
      WHERE k.company_id = $1 AND k.status <> 'cancelled' AND k.created_at >= $2 AND k.created_at < $3
      GROUP BY pm.method`,
    args,
  );

  const sum = (key) => groups.period.reduce((n, r) => n + r[key], 0);
  return {
    from, to, period, timezone: TZ,
    totals: {
      tickets: sum('tickets'), paidTickets: sum('paidTickets'),
      expectedCents: sum('expectedCents'), collectedCents: sum('collectedCents'), outstandingCents: sum('outstandingCents'),
      collectedByMethod: Object.fromEntries(methods.rows.map((r) => [r.method, Number(r.cents)])),
    },
    byBus: groups.bus, byRoute: groups.route, byConductor: groups.conductor, byPeriod: groups.period,
  };
}

// Boardings and alightings per stop for a finished or running trip.
export async function tripReport(companyId, tripId) {
  const trip = await pool.query(
    `SELECT t.id, t.status, t.direction, t.route_id AS "routeId", t.departed_at AS "departedAt", t.arrived_at AS "arrivedAt",
            b.registration, d.full_name AS driver, c.full_name AS conductor
       FROM trips t JOIN buses b ON b.id = t.bus_id LEFT JOIN users d ON d.id = t.driver_id LEFT JOIN users c ON c.id = t.conductor_id
      WHERE t.id = $1 AND t.company_id = $2`,
    [tripId, companyId],
  );
  if (!trip.rows[0]) throw new HttpError(404, 'TRIP_NOT_FOUND', 'Trip not found');
  const t = trip.rows[0];

  const [stops, tk, pay] = await Promise.all([
    pool.query(
      `SELECT rs.stop_id AS "stopId", rs.sequence, rs.distance_from_start_m AS "distanceFromStartM", s.name
         FROM route_stops rs JOIN stops s ON s.id = rs.stop_id WHERE rs.route_id = $1`,
      [t.routeId],
    ),
    pool.query(
      `SELECT k.board_stop_id AS "boardStopId", k.alight_stop_id AS "alightStopId", k.fare_cents AS "fareCents",
              COALESCE((SELECT sum(amount_cents) FROM payments WHERE ticket_id = k.id), 0) AS paid
         FROM tickets k WHERE k.trip_id = $1 AND k.status <> 'cancelled'`,
      [tripId],
    ),
    pool.query(
      `SELECT p.method, sum(p.amount_cents) AS cents FROM payments p JOIN tickets k ON k.id = p.ticket_id WHERE k.trip_id = $1 GROUP BY p.method`,
      [tripId],
    ),
  ]);

  const byStop = orderedStops(stops.rows, t.direction).map((s) => ({
    stopId: s.stopId, name: s.name,
    boarded: tk.rows.filter((k) => k.boardStopId === s.stopId).length,
    alighting: tk.rows.filter((k) => k.alightStopId === s.stopId).length,
    revenueFromBoardingCents: tk.rows.filter((k) => k.boardStopId === s.stopId).reduce((n, k) => n + k.fareCents, 0),
  }));
  const expected = tk.rows.reduce((n, k) => n + k.fareCents, 0);
  const collected = tk.rows.reduce((n, k) => n + Math.min(Number(k.paid), k.fareCents), 0);
  return {
    trip: { id: t.id, status: t.status, direction: t.direction, registration: t.registration, driver: t.driver, conductor: t.conductor, departedAt: t.departedAt, arrivedAt: t.arrivedAt },
    totals: {
      tickets: tk.rows.length, paidTickets: tk.rows.filter((k) => Number(k.paid) >= k.fareCents).length,
      expectedCents: expected, collectedCents: collected, outstandingCents: expected - collected,
      collectedByMethod: Object.fromEntries(pay.rows.map((r) => [r.method, Number(r.cents)])),
    },
    byStop,
  };
}

// Everything the conductor app needs to price and issue tickets with no signal.
export async function tripPack(companyId, tripId) {
  const trip = await pool.query(
    `SELECT t.id, t.status, t.direction, t.route_id AS "routeId", t.bus_id AS "busId", b.registration, b.standing_capacity AS "standingCapacity", b.layout_columns AS "layoutColumns"
       FROM trips t JOIN buses b ON b.id = t.bus_id WHERE t.id = $1 AND t.company_id = $2`,
    [tripId, companyId],
  );
  if (!trip.rows[0]) throw new HttpError(404, 'TRIP_NOT_FOUND', 'Trip not found');
  const t = trip.rows[0];
  const [stops, rules, seats] = await Promise.all([
    pool.query(
      `SELECT rs.stop_id AS "stopId", rs.sequence, rs.distance_from_start_m AS "distanceFromStartM", s.name
         FROM route_stops rs JOIN stops s ON s.id = rs.stop_id WHERE rs.route_id = $1`,
      [t.routeId],
    ),
    pool.query(
      `SELECT id, stop_a_id AS "stopAId", stop_b_id AS "stopBId", amount_cents AS "amountCents",
              effective_from AS "effectiveFrom", effective_to AS "effectiveTo"
         FROM fare_rules WHERE route_id = $1`,
      [t.routeId],
    ),
    pool.query('SELECT id, seat_number AS "seatNumber", blocked, layout_row AS row, layout_col AS col FROM seats WHERE bus_id = $1 ORDER BY seat_number', [t.busId]),
  ]);
  return {
    trip: { id: t.id, status: t.status, direction: t.direction, registration: t.registration, standingCapacity: t.standingCapacity, layoutColumns: t.layoutColumns },
    stops: orderedStops(stops.rows, t.direction),
    fareRules: rules.rows,
    seats: seats.rows,
  };
}

export async function setupOptions(user) {
  const companyId = user.companyId;
  const [buses, routes, active, drivers] = await Promise.all([
    // A conductor only sees buses with no assigned conductor, or assigned to them.
    pool.query(
      `SELECT b.id, b.registration, b.driver_id AS "driverId", b.standby_driver_id AS "standbyDriverId", b.route_id AS "routeId",
              EXISTS (SELECT 1 FROM bus_faults f WHERE f.bus_id = b.id AND f.status <> 'resolved' AND f.severity = 'out_of_service') AS "outOfService"
         FROM buses b
        WHERE b.company_id = $1 AND b.active AND ($2::text <> 'conductor' OR NOT EXISTS (SELECT 1 FROM bus_conductors x WHERE x.bus_id = b.id)
               OR EXISTS (SELECT 1 FROM bus_conductors x WHERE x.bus_id = b.id AND x.user_id = $3::bigint))
        ORDER BY b.registration`,
      [companyId, user.role, user.id],
    ),
    pool.query('SELECT id, name FROM routes WHERE company_id = $1 AND active ORDER BY name', [companyId]),
    pool.query("SELECT id FROM trips WHERE company_id = $1 AND conductor_id = $2 AND status = 'active' LIMIT 1", [companyId, user.id]),
    pool.query("SELECT id, full_name AS \"fullName\" FROM users WHERE company_id = $1 AND role = 'driver' AND active ORDER BY full_name", [companyId]),
  ]);
  return { buses: buses.rows.map((b) => ({ ...b, label: b.outOfService ? `${b.registration} (out of service)` : b.registration })), routes: routes.rows, drivers: drivers.rows, activeTripId: active.rows[0]?.id ?? null };
}
