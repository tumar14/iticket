import { pool, withTransaction } from './db.js';
import { blockingFault } from './faults.js';
import { HttpError } from './errors.js';
import { quoteFare, orderedStops, computeChange, freeSeatIds } from './fare.js';

const PG_EXCLUSION = '23P01';
const PG_UNIQUE = '23505';

async function loadRouteData(db, routeId) {
  const [stops, rules] = await Promise.all([
    db.query(
      `SELECT rs.stop_id AS "stopId", rs.sequence, rs.distance_from_start_m AS "distanceFromStartM", s.name
         FROM route_stops rs JOIN stops s ON s.id = rs.stop_id
        WHERE rs.route_id = $1 ORDER BY rs.sequence`,
      [routeId],
    ),
    db.query(
      `SELECT id, stop_a_id AS "stopAId", stop_b_id AS "stopBId", amount_cents AS "amountCents",
              effective_from AS "effectiveFrom", effective_to AS "effectiveTo"
         FROM fare_rules WHERE route_id = $1`,
      [routeId],
    ),
  ]);
  return { stops: stops.rows, fareRules: rules.rows };
}

async function getTrip(db, tripId, companyId) {
  const { rows } = await db.query(
    `SELECT t.id, t.company_id AS "companyId", t.bus_id AS "busId", t.route_id AS "routeId",
            t.direction, t.status, b.registration, b.seat_count AS "seatCount",
            b.standing_capacity AS "standingCapacity", b.layout_columns AS "layoutColumns"
       FROM trips t JOIN buses b ON b.id = t.bus_id
      WHERE t.id = $1 AND t.company_id = $2`,
    [tripId, companyId],
  );
  if (!rows[0]) throw new HttpError(404, 'TRIP_NOT_FOUND', 'Trip not found');
  return rows[0];
}

export async function startTrip(user, { busId, routeId, direction, driverId }) {
  try {
    return await withTransaction(async (db) => {
      const bus = await db.query(`SELECT b.id, b.registration, b.driver_id, b.route_id, r.name AS route_name,
              (SELECT count(*) FROM bus_conductors WHERE bus_id = b.id)::int AS conductors,
              EXISTS (SELECT 1 FROM bus_conductors WHERE bus_id = b.id AND user_id = $3) AS mine
         FROM buses b LEFT JOIN routes r ON r.id = b.route_id WHERE b.id = $1 AND b.company_id = $2 AND b.active`, [busId, user.companyId, user.id]);
      const route = await db.query('SELECT id FROM routes WHERE id = $1 AND company_id = $2 AND active', [routeId, user.companyId]);
      if (!bus.rows[0]) throw new HttpError(404, 'BUS_NOT_FOUND', 'Bus not found');
      if (!route.rows[0]) throw new HttpError(404, 'ROUTE_NOT_FOUND', 'Route not found');
      if (user.role === 'conductor' && bus.rows[0].conductors > 0 && !bus.rows[0].mine) {
        throw new HttpError(403, 'NOT_ASSIGNED', 'This bus is assigned to other conductors');
      }
      if (user.role === 'conductor' && bus.rows[0].route_id != null && bus.rows[0].route_id !== routeId) {
        throw new HttpError(403, 'WRONG_ROUTE', `${bus.rows[0].registration} is assigned to route ${bus.rows[0].route_name}. Ask the owner to change it if the bus is running another route.`);
      }
      const fault = await blockingFault(db, busId);
      if (fault) throw new HttpError(409, 'BUS_OUT_OF_SERVICE', `${bus.rows[0].registration} is out of service: ${fault.description}`);
      driverId = driverId ?? bus.rows[0].driver_id;
      if (driverId != null) {
        const d = await db.query(`SELECT id FROM users WHERE id = $1 AND company_id = $2 AND role = 'driver' AND active`, [driverId, user.companyId]);
        if (!d.rows[0]) throw new HttpError(404, 'DRIVER_NOT_FOUND', 'Driver not found');
      }
      const { rows } = await db.query(
        `INSERT INTO trips (company_id, bus_id, route_id, direction, driver_id, conductor_id, status, departed_at)
         VALUES ($1,$2,$3,$4,$5,$6,'active', now())
         RETURNING id, bus_id AS "busId", route_id AS "routeId", direction, status, departed_at AS "departedAt"`,
        [user.companyId, busId, routeId, direction, driverId ?? null, user.role === 'conductor' ? user.id : null],
      );
      return rows[0];
    });
  } catch (err) {
    if (err.code === PG_UNIQUE) throw new HttpError(409, 'BUS_BUSY', 'This bus already has an active trip');
    throw err;
  }
}

export async function issueTicket({ companyId, tripId, seatId, boardStopId, alightStopId, passengerName, source, issuedBy, clientTicketId }) {
  const existing = await findTicketByClientId(companyId, clientTicketId);
  if (existing) return { ticket: existing, created: false };

  try {
    return await withTransaction(async (db) => {
      const trip = await getTrip(db, tripId, companyId);
      if (trip.status !== 'active') throw new HttpError(409, 'TRIP_NOT_ACTIVE', 'Trip is not active');

      const { stops, fareRules } = await loadRouteData(db, trip.routeId);
      const q = quoteFare({ stops, direction: trip.direction, fareRules, boardStopId, alightStopId, at: new Date() });

      if (seatId != null) {
        const seat = await db.query('SELECT id, blocked FROM seats WHERE id = $1 AND bus_id = $2', [seatId, trip.busId]);
        if (!seat.rows[0]) throw new HttpError(422, 'SEAT_NOT_ON_BUS', 'Seat does not belong to this bus');
        if (seat.rows[0].blocked) throw new HttpError(409, 'SEAT_BLOCKED', 'Seat is not available');
      } else {
        const standing = await db.query(
          `SELECT count(*) AS n FROM tickets
            WHERE trip_id = $1 AND seat_id IS NULL AND status <> 'cancelled'
              AND board_pos < $3 AND $2 < alight_pos`,
          [tripId, q.boardPos, q.alightPos],
        );
        if (standing.rows[0].n >= trip.standingCapacity) {
          throw new HttpError(409, 'NO_STANDING_ROOM', 'No standing capacity left for this journey');
        }
      }

      const { rows } = await db.query(
        `INSERT INTO tickets (company_id, trip_id, ticket_no, seat_id, passenger_name, board_stop_id, alight_stop_id,
                              board_pos, alight_pos, fare_rule_id, fare_cents, source, issued_by, client_ticket_id)
         VALUES ($1,$2,'TK' || lpad(nextval('ticket_no_seq')::text, 8, '0'),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING id`,
        [companyId, tripId, seatId ?? null, passengerName ?? null, boardStopId, alightStopId,
         q.boardPos, q.alightPos, q.fareRuleId, q.amountCents, source, issuedBy ?? null, clientTicketId],
      );
      return { ticket: await getTicket(db, rows[0].id, companyId), created: true };
    });
  } catch (err) {
    if (err.code === PG_EXCLUSION) throw new HttpError(409, 'SEAT_TAKEN', 'Seat is already taken for part of this journey');
    if (err.code === PG_UNIQUE && err.constraint?.includes('client_ticket_id')) {
      const again = await findTicketByClientId(companyId, clientTicketId);
      if (again) return { ticket: again, created: false };
    }
    throw err;
  }
}

const TICKET_SELECT = `
  SELECT t.id, t.ticket_no AS "ticketNo", t.trip_id AS "tripId", t.seat_id AS "seatId", s.seat_number AS "seatNumber",
         t.passenger_name AS "passengerName", t.status, t.source,
         t.board_stop_id AS "boardStopId", t.alight_stop_id AS "alightStopId",
         bs.name AS "boardStop", als.name AS "alightStop", t.fare_cents AS "fareCents",
         COALESCE((SELECT sum(p.amount_cents) FROM payments p WHERE p.ticket_id = t.id), 0) AS "paidCents",
         t.created_at AS "createdAt", t.alighted_at AS "alightedAt"
    FROM tickets t
    LEFT JOIN seats s ON s.id = t.seat_id
    JOIN stops bs ON bs.id = t.board_stop_id
    JOIN stops als ON als.id = t.alight_stop_id`;

function shapeTicket(row) {
  return { ...row, paid: row.paidCents >= row.fareCents, dueCents: Math.max(row.fareCents - row.paidCents, 0) };
}

async function getTicket(db, ticketId, companyId) {
  const { rows } = await db.query(`${TICKET_SELECT} WHERE t.id = $1 AND t.company_id = $2`, [ticketId, companyId]);
  if (!rows[0]) throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
  return shapeTicket(rows[0]);
}

async function findTicketByClientId(companyId, clientTicketId) {
  const { rows } = await pool.query(`${TICKET_SELECT} WHERE t.company_id = $1 AND t.client_ticket_id = $2`, [companyId, clientTicketId]);
  return rows[0] ? shapeTicket(rows[0]) : null;
}

export async function recordPayment({ companyId, ticketId, method, tenderedCents, clientPaymentId, recordedBy }) {
  try {
    return await withTransaction(async (db) => {
      const locked = await db.query(
        'SELECT id, fare_cents, status FROM tickets WHERE id = $1 AND company_id = $2 FOR UPDATE',
        [ticketId, companyId],
      );
      const t = locked.rows[0];
      if (!t) throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');

      const replay = await db.query('SELECT amount_cents, tendered_cents, change_cents, ticket_id FROM payments WHERE company_id = $1 AND client_payment_id = $2', [companyId, clientPaymentId]);
      if (replay.rows[0]) {
        const r = replay.rows[0];
        if (r.ticket_id !== ticketId) throw new HttpError(409, 'PAYMENT_ID_REUSED', 'Payment id already used for another ticket');
        return { ticket: await getTicket(db, ticketId, companyId), payment: { amountCents: r.amount_cents, tenderedCents: r.tendered_cents, changeCents: r.change_cents }, created: false };
      }

      if (t.status === 'cancelled') throw new HttpError(409, 'TICKET_CANCELLED', 'Ticket is cancelled');
      const paid = await db.query('SELECT COALESCE(sum(amount_cents), 0) AS n FROM payments WHERE ticket_id = $1', [ticketId]);
      const dueCents = t.fare_cents - paid.rows[0].n;
      if (dueCents <= 0) throw new HttpError(409, 'ALREADY_PAID', 'Ticket is already paid');

      const amounts = method === 'cash'
        ? computeChange({ dueCents, tenderedCents })
        : computeChange({ dueCents, tenderedCents: dueCents });

      await db.query(
        `INSERT INTO payments (company_id, ticket_id, method, amount_cents, tendered_cents, change_cents, recorded_by, client_payment_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [companyId, ticketId, method, amounts.amountCents, amounts.tenderedCents, amounts.changeCents, recordedBy ?? null, clientPaymentId],
      );
      return { ticket: await getTicket(db, ticketId, companyId), payment: amounts, created: true };
    });
  } catch (err) {
    if (err.code === PG_UNIQUE && err.constraint?.includes('client_payment_id')) {
      throw new HttpError(409, 'PAYMENT_IN_PROGRESS', 'Payment is already being recorded, retry shortly');
    }
    throw err;
  }
}

// Staff check a passenger's ticket number: is it real, for this company, on a running trip, and paid?
export async function verifyTicket({ companyId, ticketNo }) {
  const { rows } = await pool.query(`${TICKET_SELECT} WHERE t.company_id = $1 AND t.ticket_no = $2`, [companyId, ticketNo]);
  if (!rows[0]) throw new HttpError(404, 'TICKET_NOT_FOUND', 'No such ticket');
  const ticket = shapeTicket(rows[0]);
  const trip = await pool.query(
    `SELECT t.status, b.registration FROM trips t JOIN buses b ON b.id = t.bus_id WHERE t.id = $1`,
    [ticket.tripId],
  );
  const reason = ticket.status === 'cancelled' ? 'CANCELLED'
    : trip.rows[0].status !== 'active' ? 'TRIP_ENDED'
    : ticket.status === 'completed' ? 'ALREADY_ALIGHTED'
    : null;
  return { ticket, registration: trip.rows[0].registration, tripStatus: trip.rows[0].status, valid: reason === null, reason, paid: ticket.paid };
}

export async function confirmAlight({ companyId, ticketId }) {
  const { rowCount } = await pool.query(
    `UPDATE tickets SET status = 'completed', alighted_at = COALESCE(alighted_at, now())
      WHERE id = $1 AND company_id = $2 AND status IN ('issued','completed')`,
    [ticketId, companyId],
  );
  if (!rowCount) throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found or cancelled');
  return getTicket(pool, ticketId, companyId);
}

export async function cancelTicket({ companyId, ticketId }) {
  return withTransaction(async (db) => {
    const locked = await db.query('SELECT id FROM tickets WHERE id = $1 AND company_id = $2 FOR UPDATE', [ticketId, companyId]);
    if (!locked.rows[0]) throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
    const paid = await db.query('SELECT count(*) AS n FROM payments WHERE ticket_id = $1', [ticketId]);
    if (paid.rows[0].n > 0) throw new HttpError(409, 'HAS_PAYMENTS', 'Ticket has payments and cannot be cancelled');
    await db.query(`UPDATE tickets SET status = 'cancelled' WHERE id = $1`, [ticketId]);
    return getTicket(db, ticketId, companyId);
  });
}

export async function tripDashboard({ companyId, tripId }) {
  const trip = await getTrip(pool, tripId, companyId);
  const [seats, tickets, route] = await Promise.all([
    pool.query('SELECT id, seat_number AS "seatNumber", blocked, layout_row AS row, layout_col AS col FROM seats WHERE bus_id = $1 ORDER BY seat_number', [trip.busId]),
    pool.query(`${TICKET_SELECT} WHERE t.trip_id = $1 AND t.status <> 'cancelled' ORDER BY t.board_pos, t.id`, [tripId]),
    loadRouteData(pool, trip.routeId),
  ]);
  const list = tickets.rows.map(shapeTicket);
  const onBoard = list.filter((t) => t.status === 'issued');
  const bySeat = new Map();
  for (const t of onBoard) if (t.seatId != null) (bySeat.get(t.seatId) ?? bySeat.set(t.seatId, []).get(t.seatId)).push(t);

  const payments = await pool.query(
    `SELECT p.method, sum(p.amount_cents) AS cents FROM payments p JOIN tickets t ON t.id = p.ticket_id
      WHERE t.trip_id = $1 GROUP BY p.method`,
    [tripId],
  );
  const collectedByMethod = Object.fromEntries(payments.rows.map((r) => [r.method, Number(r.cents)]));

  return {
    trip: { id: trip.id, registration: trip.registration, direction: trip.direction, status: trip.status, layoutColumns: trip.layoutColumns },
    stops: orderedStops(route.stops, trip.direction).map(({ stopId, name }) => ({ stopId, name })),
    totals: {
      totalSeats: trip.seatCount,
      occupiedSeats: bySeat.size,
      availableSeats: seats.rows.filter((s) => !s.blocked).length - bySeat.size,
      passengers: list.length,
      paidPassengers: list.filter((t) => t.paid).length,
      outstandingPassengers: list.filter((t) => !t.paid).length,
      expectedCents: list.reduce((n, t) => n + t.fareCents, 0),
      collectedCents: list.reduce((n, t) => n + Math.min(t.paidCents, t.fareCents), 0),
      collectedByMethod,
    },
    seats: seats.rows.map((s) => ({ ...s, tickets: bySeat.get(s.id) ?? [] })),
    standing: onBoard.filter((t) => t.seatId == null),
    tickets: list,
  };
}

export async function completeTrip({ companyId, tripId }) {
  const trip = await getTrip(pool, tripId, companyId);
  if (trip.status !== 'active') throw new HttpError(409, 'TRIP_NOT_ACTIVE', 'Trip is not active');
  await pool.query(`UPDATE tickets SET status = 'completed', alighted_at = COALESCE(alighted_at, now()) WHERE trip_id = $1 AND status = 'issued'`, [tripId]);
  await pool.query(`UPDATE trips SET status = 'completed', arrived_at = now() WHERE id = $1`, [tripId]);
  return tripDashboard({ companyId, tripId });
}

// Passenger QR flow: the seat token identifies bus + seat; the trip is whatever is active on that bus.
export async function resolveSeatToken(qrToken) {
  const { rows } = await pool.query(
    `SELECT s.id AS "seatId", s.seat_number AS "seatNumber", s.blocked, b.id AS "busId", b.registration, b.qr_token AS "busToken",
            t.id AS "tripId", t.company_id AS "companyId", t.route_id AS "routeId", t.direction
       FROM seats s JOIN buses b ON b.id = s.bus_id
       JOIN trips t ON t.bus_id = b.id AND t.status = 'active'
       JOIN companies co ON co.id = t.company_id AND co.status = 'active'
      WHERE s.qr_token = $1`,
    [qrToken],
  );
  if (!rows[0]) throw new HttpError(404, 'SEAT_NOT_ACTIVE', 'This seat has no active trip');
  return rows[0];
}

export async function seatTokenInfo(qrToken) {
  const ctx = await resolveSeatToken(qrToken);
  const { stops } = await loadRouteData(pool, ctx.routeId);
  return {
    bus: { registration: ctx.registration },
    seat: { number: ctx.seatNumber, blocked: ctx.blocked },
    busToken: ctx.busToken,
    tripId: ctx.tripId,
    stops: orderedStops(stops, ctx.direction).map(({ stopId, name }) => ({ stopId, name })),
  };
}

export async function seatTokenQuote(qrToken, boardStopId, alightStopId) {
  const ctx = await resolveSeatToken(qrToken);
  const { stops, fareRules } = await loadRouteData(pool, ctx.routeId);
  const q = quoteFare({ stops, direction: ctx.direction, fareRules, boardStopId, alightStopId, at: new Date() });
  return { amountCents: q.amountCents, distanceM: q.distanceM };
}

// ---------- Passenger seat map (door QR) ----------

// The bus token identifies the bus; the trip is whatever is active on it. Seats are addressed by number, never by internal id.
async function resolveBusToken(busToken) {
  const { rows } = await pool.query(
    `SELECT b.id AS "busId", b.registration, b.layout_columns AS "layoutColumns", t.id AS "tripId", t.company_id AS "companyId", t.route_id AS "routeId", t.direction
       FROM buses b JOIN trips t ON t.bus_id = b.id AND t.status = 'active'
       JOIN companies co ON co.id = t.company_id AND co.status = 'active'
      WHERE b.qr_token = $1 AND b.active`,
    [busToken],
  );
  if (!rows[0]) throw new HttpError(404, 'BUS_NOT_ACTIVE', 'This bus has no active trip');
  return rows[0];
}

export async function busSeatMap(busToken) {
  const ctx = await resolveBusToken(busToken);
  const [{ stops }, seats, photo] = await Promise.all([
    loadRouteData(pool, ctx.routeId),
    pool.query('SELECT seat_number AS "seatNumber", blocked, layout_row AS row, layout_col AS col FROM seats WHERE bus_id = $1 ORDER BY seat_number', [ctx.busId]),
    pool.query('SELECT extract(epoch FROM updated_at)::bigint AS v FROM bus_photos WHERE bus_id = $1', [ctx.busId]),
  ]);
  return {
    tripId: ctx.tripId,
    bus: { registration: ctx.registration, photoUrl: photo.rows[0] ? `/bus-photo/${encodeURIComponent(busToken)}?v=${photo.rows[0].v}` : null },
    columns: ctx.layoutColumns,
    stops: orderedStops(stops, ctx.direction).map(({ stopId, name }) => ({ stopId, name })),
    seats: seats.rows,
  };
}

// For one journey: the fare, and which seats are free for the whole stretch (a seat taken only for part of it is not free).
export async function busAvailability(busToken, boardStopId, alightStopId) {
  const ctx = await resolveBusToken(busToken);
  const { stops, fareRules } = await loadRouteData(pool, ctx.routeId);
  const q = quoteFare({ stops, direction: ctx.direction, fareRules, boardStopId, alightStopId, at: new Date() });
  const [seats, tickets] = await Promise.all([
    pool.query('SELECT id, seat_number AS "seatNumber" FROM seats WHERE bus_id = $1 AND NOT blocked ORDER BY seat_number', [ctx.busId]),
    pool.query(
      `SELECT seat_id AS "seatId", board_pos AS "boardPos", alight_pos AS "alightPos", status FROM tickets
        WHERE trip_id = $1 AND seat_id IS NOT NULL AND status <> 'cancelled'`,
      [ctx.tripId],
    ),
  ]);
  const free = new Set(freeSeatIds({ seatIds: seats.rows.map((s) => s.id), tickets: tickets.rows, boardPos: q.boardPos, alightPos: q.alightPos }));
  return {
    amountCents: q.amountCents,
    distanceM: q.distanceM,
    freeSeats: seats.rows.filter((s) => free.has(s.id)).map((s) => s.seatNumber),
  };
}

export async function busSeatContext(busToken, seatNumber) {
  const ctx = await resolveBusToken(busToken);
  const { rows } = await pool.query('SELECT id FROM seats WHERE bus_id = $1 AND seat_number = $2', [ctx.busId, seatNumber]);
  if (!rows[0]) throw new HttpError(404, 'SEAT_NOT_FOUND', 'No such seat on this bus');
  return { companyId: ctx.companyId, tripId: ctx.tripId, seatId: rows[0].id };
}

// ---------- Payment history ----------

const PAYMENT_SELECT = `
  SELECT p.id, p.method, p.amount_cents AS "amountCents", p.tendered_cents AS "tenderedCents", p.change_cents AS "changeCents",
         p.created_at AS "createdAt", t.ticket_no AS "ticketNo", s.seat_number AS "seatNumber", t.passenger_name AS "passengerName",
         u.full_name AS "recordedBy", b.registration, r.name AS "route"
    FROM payments p
    JOIN tickets t ON t.id = p.ticket_id
    JOIN trips tr ON tr.id = t.trip_id
    JOIN buses b ON b.id = tr.bus_id
    JOIN routes r ON r.id = tr.route_id
    LEFT JOIN seats s ON s.id = t.seat_id
    LEFT JOIN users u ON u.id = p.recorded_by`;

function paymentTotals(rows) {
  const byMethod = {};
  for (const p of rows) {
    const m = (byMethod[p.method] ??= { count: 0, amountCents: 0 });
    m.count += 1;
    m.amountCents += p.amountCents;
  }
  return {
    count: rows.length,
    amountCents: rows.reduce((n, p) => n + p.amountCents, 0),
    tenderedCents: rows.reduce((n, p) => n + p.tenderedCents, 0),
    changeGivenCents: rows.reduce((n, p) => n + p.changeCents, 0),
    byMethod,
  };
}

export async function tripPayments({ companyId, tripId }) {
  await getTrip(pool, tripId, companyId);
  const { rows } = await pool.query(`${PAYMENT_SELECT} WHERE t.trip_id = $1 AND p.company_id = $2 ORDER BY p.created_at, p.id`, [tripId, companyId]);
  return { payments: rows, totals: paymentTotals(rows) };
}

export async function recentPayments({ companyId, from, to, limit }) {
  const { rows } = await pool.query(
    `${PAYMENT_SELECT} WHERE p.company_id = $1 AND p.created_at >= $2 AND p.created_at < $3 ORDER BY p.created_at DESC, p.id DESC LIMIT $4`,
    [companyId, from, to, limit + 1],
  );
  const payments = rows.slice(0, limit);
  return { payments, totals: paymentTotals(payments), truncated: rows.length > limit };
}
