import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';

export const FAULT_SEVERITIES = ['minor', 'out_of_service'];
export const FAULT_STATUSES = ['open', 'in_repair', 'resolved'];
export const FAULT_FILTERS = ['active', 'resolved', 'all'];

const FAULT = `f.id, f.bus_id AS "busId", b.registration, f.severity, f.description, f.status, f.created_at AS "createdAt",
               f.updated_at AS "updatedAt", f.resolved_at AS "resolvedAt", u.full_name AS "reportedBy"`;
const FROM = 'FROM bus_faults f JOIN buses b ON b.id = f.bus_id LEFT JOIN users u ON u.id = f.reported_by';

// Owners can report on any of their buses. A conductor only on the bus they are assigned to or are running right now.
export async function reportFault(user, busId, { severity, description }) {
  return withTransaction(async (db) => {
    const bus = await db.query('SELECT id FROM buses WHERE id = $1 AND company_id = $2 FOR UPDATE', [busId, user.companyId]);
    if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
    if (user.role === 'conductor') {
      const mine = await db.query(
        `SELECT 1 FROM bus_conductors WHERE bus_id = $1 AND user_id = $2
         UNION ALL SELECT 1 FROM trips WHERE bus_id = $1 AND conductor_id = $2 AND status = 'active'`, [busId, user.id]);
      if (!mine.rowCount) throw new HttpError(403, 'NOT_YOUR_BUS', 'You can only report faults on your own bus');
    }
    const { rows } = await db.query(
      'INSERT INTO bus_faults (company_id, bus_id, reported_by, severity, description) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [user.companyId, busId, user.id, severity, description],
    );
    await db.query(`INSERT INTO bus_fault_updates (fault_id, updated_by, status, severity, note) VALUES ($1,$2,'open',$3,$4)`, [rows[0].id, user.id, severity, 'Reported']);
    return one(db, user.companyId, rows[0].id);
  });
}

// The conductor's trip screen knows the trip, not the bus: the fault goes against the bus on their own trip.
export async function reportFaultForTrip(user, tripId, body) {
  const { rows } = await pool.query('SELECT bus_id FROM trips WHERE id = $1 AND company_id = $2 AND conductor_id = $3', [tripId, user.companyId, user.id]);
  if (!rows[0]) throw new HttpError(404, 'TRIP_NOT_FOUND', 'Trip not found');
  return reportFault(user, rows[0].bus_id, body);
}

async function one(db, companyId, id) {
  const { rows } = await db.query(`SELECT ${FAULT} ${FROM} WHERE f.id = $1 AND f.company_id = $2`, [id, companyId]);
  if (!rows[0]) throw new HttpError(404, 'FAULT_NOT_FOUND', 'Fault not found');
  return rows[0];
}

const FILTER_SQL = { active: "f.status <> 'resolved'", resolved: "f.status = 'resolved'", all: 'true' };

export async function listFaults(companyId, filter = 'active', busId = null) {
  const { rows } = await pool.query(
    `SELECT ${FAULT},
            COALESCE((SELECT json_agg(json_build_object('status', x.status, 'severity', x.severity, 'note', x.note, 'at', x.created_at, 'by', xu.full_name) ORDER BY x.created_at, x.id)
                        FROM bus_fault_updates x LEFT JOIN users xu ON xu.id = x.updated_by WHERE x.fault_id = f.id), '[]') AS updates
       ${FROM}
      WHERE f.company_id = $1 AND ${FILTER_SQL[filter]} AND ($2::bigint IS NULL OR f.bus_id = $2)
      ORDER BY (f.status = 'resolved'), (f.severity = 'out_of_service') DESC, f.created_at DESC LIMIT 200`,
    [companyId, busId],
  );
  return rows;
}

// Moves a fault along (open, in repair, resolved) and may change how serious it is. Each change is logged with a note.
export async function updateFault(user, id, { status, severity, note }) {
  return withTransaction(async (db) => {
    const cur = (await db.query('SELECT status, severity FROM bus_faults WHERE id = $1 AND company_id = $2 FOR UPDATE', [id, user.companyId])).rows[0];
    if (!cur) throw new HttpError(404, 'FAULT_NOT_FOUND', 'Fault not found');
    const next = { status: status ?? cur.status, severity: severity ?? cur.severity };
    if (next.status === cur.status && next.severity === cur.severity && !note) throw new HttpError(400, 'BAD_INPUT', 'Nothing to update: change the status or severity, or add a note');
    await db.query(
      `UPDATE bus_faults SET status = $2, severity = $3, updated_at = now(),
              resolved_at = CASE WHEN $2 = 'resolved' THEN COALESCE(resolved_at, now()) ELSE NULL END WHERE id = $1`,
      [id, next.status, next.severity],
    );
    await db.query('INSERT INTO bus_fault_updates (fault_id, updated_by, status, severity, note) VALUES ($1,$2,$3,$4,$5)', [id, user.id, next.status, next.severity, note ?? null]);
    return one(db, user.companyId, id);
  });
}

// Used when a trip is about to start: the fault that is keeping the bus off the road, if any.
export async function blockingFault(db, busId) {
  const { rows } = await db.query(
    `SELECT description FROM bus_faults WHERE bus_id = $1 AND severity = 'out_of_service' AND status <> 'resolved' ORDER BY created_at LIMIT 1`, [busId]);
  return rows[0] ?? null;
}
