import { pool } from './db.js';
import { HttpError } from './errors.js';
import { nearbyStops, busStatus } from './gps.js';

async function activeTrip(companyId, tripId) {
  const { rows } = await pool.query(
    `SELECT id, route_id AS "routeId", status FROM trips WHERE id = $1 AND company_id = $2`,
    [tripId, companyId],
  );
  if (!rows[0]) throw new HttpError(404, 'TRIP_NOT_FOUND', 'Trip not found');
  if (rows[0].status !== 'active') throw new HttpError(409, 'TRIP_NOT_ACTIVE', 'Trip is not active');
  return rows[0];
}

// Points can arrive late in a batch after the device was offline, so duplicates are ignored.
export async function recordLocations({ companyId, tripId, points }) {
  await activeTrip(companyId, tripId);
  const { rowCount } = await pool.query(
    `INSERT INTO gps_locations (trip_id, recorded_at, latitude, longitude, speed_kmh)
     SELECT $1, * FROM unnest($2::timestamptz[], $3::numeric[], $4::numeric[], $5::numeric[])
     ON CONFLICT (trip_id, recorded_at) DO NOTHING`,
    [tripId, points.map((p) => p.recordedAt), points.map((p) => p.latitude), points.map((p) => p.longitude), points.map((p) => p.speedKmh)],
  );
  return { stored: rowCount, received: points.length };
}

export async function lastLocation(tripId) {
  const { rows } = await pool.query(
    `SELECT recorded_at AS "recordedAt", latitude::float AS latitude, longitude::float AS longitude, speed_kmh::float AS "speedKmh"
       FROM gps_locations WHERE trip_id = $1 ORDER BY recorded_at DESC LIMIT 1`,
    [tripId],
  );
  return rows[0] ?? null;
}

// GPS only predicts; the conductor confirms who actually got off via /tickets/:id/alight.
export async function destinationAlerts({ companyId, tripId }) {
  const trip = await activeTrip(companyId, tripId);
  const location = await lastLocation(tripId);
  if (!location) return { location: null, status: 'no_signal', alerts: [] };

  const stops = await pool.query(
    `SELECT s.id AS "stopId", s.name, s.latitude, s.longitude
       FROM route_stops rs JOIN stops s ON s.id = rs.stop_id WHERE rs.route_id = $1`,
    [trip.routeId],
  );
  const near = nearbyStops(location, stops.rows);
  if (near.length === 0) return { location, status: busStatus(location), alerts: [] };

  const tickets = await pool.query(
    `SELECT t.id AS "ticketId", t.alight_stop_id AS "stopId", s.seat_number AS "seatNumber", t.passenger_name AS "passengerName"
       FROM tickets t LEFT JOIN seats s ON s.id = t.seat_id
      WHERE t.trip_id = $1 AND t.status = 'issued' AND t.alight_stop_id = ANY($2::bigint[])
      ORDER BY s.seat_number NULLS LAST, t.id`,
    [tripId, near.map((n) => n.stopId)],
  );
  const alerts = near
    .map((n) => ({ stop: { stopId: n.stopId, name: n.name, distanceM: n.distanceM }, passengers: tickets.rows.filter((t) => t.stopId === n.stopId) }))
    .filter((a) => a.passengers.length > 0);
  return { location, status: busStatus(location), alerts };
}

export async function fleetOverview(companyId) {
  const { rows } = await pool.query(
    `SELECT b.id AS "busId", b.registration, t.id AS "tripId", t.route_id AS "routeId", r.name AS "route", t.direction,
            d.full_name AS "driver", c.full_name AS "conductor",
            (SELECT count(*) FROM tickets k WHERE k.trip_id = t.id AND k.status = 'issued') AS "onBoard",
            g.recorded_at AS "recordedAt", g.latitude::float AS latitude, g.longitude::float AS longitude, g.speed_kmh::float AS "speedKmh"
       FROM buses b
       LEFT JOIN trips t ON t.bus_id = b.id AND t.status = 'active'
       LEFT JOIN routes r ON r.id = t.route_id
       LEFT JOIN users d ON d.id = t.driver_id
       LEFT JOIN users c ON c.id = t.conductor_id
       LEFT JOIN LATERAL (SELECT * FROM gps_locations WHERE trip_id = t.id ORDER BY recorded_at DESC LIMIT 1) g ON true
      WHERE b.company_id = $1 AND b.active ORDER BY b.registration`,
    [companyId],
  );
  return rows.map(({ recordedAt, latitude, longitude, speedKmh, ...bus }) => {
    const last = recordedAt ? { recordedAt, latitude, longitude, speedKmh } : null;
    return { ...bus, status: bus.tripId ? busStatus(last) : 'idle', lastLocation: last };
  });
}

const TRAIL_POINTS = 40;

// Everything the owner's live map draws: buses that are running or have a position, their recent trail,
// and the stops of the routes they are on (only stops that have coordinates).
export async function mapOverview(companyId) {
  const fleet = (await fleetOverview(companyId)).filter((b) => b.tripId);
  const tripIds = fleet.map((b) => b.tripId);
  const routeIds = [...new Set(fleet.map((b) => b.routeId))];
  if (tripIds.length === 0) return { buses: [], routes: {} };

  const [trails, stops] = await Promise.all([
    pool.query(
      `SELECT trip_id AS "tripId", latitude::float AS lat, longitude::float AS lng
         FROM (SELECT g.*, row_number() OVER (PARTITION BY trip_id ORDER BY recorded_at DESC) AS rn
                 FROM gps_locations g WHERE trip_id = ANY($1::bigint[])) t
        WHERE rn <= $2 ORDER BY trip_id, recorded_at`,
      [tripIds, TRAIL_POINTS],
    ),
    pool.query(
      `SELECT rs.route_id AS "routeId", s.name, s.latitude::float AS lat, s.longitude::float AS lng
         FROM route_stops rs JOIN stops s ON s.id = rs.stop_id
        WHERE rs.route_id = ANY($1::bigint[]) AND s.latitude IS NOT NULL AND s.longitude IS NOT NULL
        ORDER BY rs.route_id, rs.sequence`,
      [routeIds],
    ),
  ]);

  const routes = {};
  for (const r of fleet) routes[r.routeId] ??= { name: r.route, stops: [] };
  for (const s of stops.rows) routes[s.routeId].stops.push({ name: s.name, lat: s.lat, lng: s.lng });
  return {
    buses: fleet.map((b) => ({ ...b, trail: trails.rows.filter((t) => t.tripId === b.tripId).map((t) => ({ lat: t.lat, lng: t.lng })) })),
    routes,
  };
}
