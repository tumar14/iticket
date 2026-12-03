import { pool } from './db.js';
import { HttpError } from './errors.js';

export const INCIDENT_KINDS = ['breakdown', 'accident', 'security', 'route_disruption', 'passenger_emergency', 'other'];
export const INCIDENT_STATUSES = ['open', 'acknowledged', 'resolved'];
export const LOST_STATUSES = ['open', 'matched', 'returned', 'closed'];

async function tripBus(companyId, tripId) {
  const { rows } = await pool.query('SELECT id, bus_id AS "busId" FROM trips WHERE id = $1 AND company_id = $2', [tripId, companyId]);
  if (!rows[0]) throw new HttpError(404, 'TRIP_NOT_FOUND', 'Trip not found');
  return rows[0];
}

const INCIDENT_SELECT = `
  SELECT i.id, i.kind, i.description, i.status, i.resolution_note AS "resolutionNote", i.resolved_at AS "resolvedAt", i.created_at AS "createdAt",
         i.latitude::float AS latitude, i.longitude::float AS longitude, i.trip_id AS "tripId",
         b.registration, u.full_name AS "reportedBy", r.name AS "route"
    FROM incidents i
    JOIN buses b ON b.id = i.bus_id
    LEFT JOIN users u ON u.id = i.reported_by
    LEFT JOIN trips t ON t.id = i.trip_id
    LEFT JOIN routes r ON r.id = t.route_id`;

export async function createIncident({ companyId, tripId, userId, kind, description, latitude, longitude, clientIncidentId }) {
  const trip = await tripBus(companyId, tripId);
  const ins = await pool.query(
    `INSERT INTO incidents (company_id, bus_id, trip_id, reported_by, kind, description, latitude, longitude, client_incident_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (company_id, client_incident_id) DO NOTHING RETURNING id`,
    [companyId, trip.busId, tripId, userId, kind, description, latitude ?? null, longitude ?? null, clientIncidentId],
  );
  const created = ins.rowCount === 1;
  const { rows } = await pool.query(
    `${INCIDENT_SELECT} WHERE i.company_id = $1 AND i.client_incident_id = $2`,
    [companyId, clientIncidentId],
  );
  return { incident: rows[0], created };
}

export async function listIncidents(companyId, status, limit = 100) {
  const { rows } = await pool.query(
    // 'active' means everything still needing attention: open or acknowledged.
    `${INCIDENT_SELECT} WHERE i.company_id = $1 AND ($2::text IS NULL OR i.status = $2 OR ($2 = 'active' AND i.status <> 'resolved'))
      ORDER BY (i.status = 'open') DESC, i.created_at DESC LIMIT $3`,
    [companyId, status, limit],
  );
  return rows;
}

export async function updateIncident(companyId, id, { status, note }) {
  const { rowCount } = await pool.query(
    `UPDATE incidents SET status = $3, resolution_note = COALESCE($4, resolution_note),
            resolved_at = CASE WHEN $3 = 'resolved' THEN COALESCE(resolved_at, now()) ELSE NULL END
      WHERE id = $1 AND company_id = $2`,
    [id, companyId, status, note],
  );
  if (!rowCount) throw new HttpError(404, 'INCIDENT_NOT_FOUND', 'Incident not found');
  return (await pool.query(`${INCIDENT_SELECT} WHERE i.id = $1`, [id])).rows[0];
}

export async function inboxCounts(companyId) {
  const { rows } = await pool.query(
    `SELECT (SELECT count(*) FROM incidents WHERE company_id = $1 AND status = 'open') AS incidents,
            (SELECT count(*) FROM lost_property WHERE company_id = $1 AND status = 'open') AS "lostProperty",
            (SELECT count(*) FROM bus_faults WHERE company_id = $1 AND status <> 'resolved') AS faults,
            (SELECT count(DISTINCT bus_id) FROM bus_faults WHERE company_id = $1 AND status <> 'resolved' AND severity = 'out_of_service') AS "busesOutOfService"`,
    [companyId],
  );
  return rows[0];
}

// ---------- Lost property ----------

export async function busByToken(busToken) {
  const { rows } = await pool.query('SELECT id, company_id AS "companyId", registration FROM buses WHERE qr_token = $1 AND active', [busToken]);
  if (!rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'This bus code is not recognised');
  return rows[0];
}

export async function createLostReport(busToken, f) {
  const bus = await busByToken(busToken);
  const { rows } = await pool.query(
    `INSERT INTO lost_property (company_id, bus_id, report_type, item_description, journey_date, approx_time, seat_number, contact_name, contact_phone, contact_email)
     VALUES ($1,$2,'lost',$3,$4,$5,$6,$7,$8,$9) RETURNING id, created_at AS "createdAt"`,
    [bus.companyId, bus.id, f.itemDescription, f.journeyDate, f.approxTime, f.seatNumber, f.contactName, f.contactPhone, f.contactEmail],
  );
  return { id: rows[0].id, registration: bus.registration, createdAt: rows[0].createdAt };
}

export async function createFoundItem({ companyId, tripId, userId, itemDescription, seatNumber, clientItemId }) {
  const trip = await tripBus(companyId, tripId);
  const ins = await pool.query(
    `INSERT INTO lost_property (company_id, bus_id, trip_id, report_type, item_description, journey_date, seat_number, reported_by, client_item_id)
     VALUES ($1,$2,$3,'found',$4,(now() AT TIME ZONE 'Africa/Mbabane')::date,$5,$6,$7)
     ON CONFLICT (company_id, client_item_id) WHERE client_item_id IS NOT NULL DO NOTHING RETURNING id`,
    [companyId, trip.busId, tripId, itemDescription, seatNumber, userId, clientItemId],
  );
  const { rows } = await pool.query(`${LOST_SELECT} WHERE l.company_id = $1 AND l.client_item_id = $2`, [companyId, clientItemId]);
  return { item: crewView(rows[0]), created: ins.rowCount === 1 };
}

const LOST_SELECT = `
  SELECT l.id, l.report_type AS "reportType", l.item_description AS "itemDescription", l.journey_date AS "journeyDate", l.approx_time AS "approxTime",
         l.seat_number AS "seatNumber", l.contact_name AS "contactName", l.contact_phone AS "contactPhone", l.contact_email AS "contactEmail",
         l.status, l.note, l.created_at AS "createdAt", b.registration, u.full_name AS "reportedBy"
    FROM lost_property l JOIN buses b ON b.id = l.bus_id LEFT JOIN users u ON u.id = l.reported_by`;

// Crew see what was lost or found on their bus, never the passenger's contact details.
function crewView({ contactName, contactPhone, contactEmail, ...rest }) {
  return rest;
}

export async function listLostProperty(companyId, status, limit = 200) {
  const { rows } = await pool.query(
    // 'active' means items still being dealt with: open or matched.
    `${LOST_SELECT} WHERE l.company_id = $1 AND ($2::text IS NULL OR l.status = $2 OR ($2 = 'active' AND l.status IN ('open', 'matched')))
      ORDER BY (l.status = 'open') DESC, l.created_at DESC LIMIT $3`,
    [companyId, status, limit],
  );
  return rows;
}

export async function tripLostProperty(companyId, tripId) {
  const trip = await tripBus(companyId, tripId);
  const { rows } = await pool.query(
    `${LOST_SELECT} WHERE l.company_id = $1 AND l.bus_id = $2 AND l.status = 'open' ORDER BY l.created_at DESC LIMIT 100`,
    [companyId, trip.busId],
  );
  return rows.map(crewView);
}

export async function updateLostProperty(companyId, id, { status, note }) {
  const { rowCount } = await pool.query(
    'UPDATE lost_property SET status = $3, note = COALESCE($4, note) WHERE id = $1 AND company_id = $2',
    [id, companyId, status, note],
  );
  if (!rowCount) throw new HttpError(404, 'ITEM_NOT_FOUND', 'Item not found');
  return (await pool.query(`${LOST_SELECT} WHERE l.id = $1`, [id])).rows[0];
}
