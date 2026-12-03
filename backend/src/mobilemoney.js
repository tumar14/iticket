import { pool, withTransaction } from './db.js';
import { HttpError } from './errors.js';
import { activeProvider, providerByName } from './providers/index.js';

const PENDING_MINUTES = 10;
const PG_UNIQUE = '23505';

export function mobileMoneyEnabled() {
  try { return activeProvider() != null; } catch { return false; }
}

const SELECT = `
  SELECT r.id, r.status, r.provider, r.msisdn, r.amount_cents AS "amountCents", r.failure_reason AS "failureReason",
         r.created_at AS "createdAt", r.settled_at AS "settledAt", r.provider_ref AS "providerRef",
         t.id AS "ticketId", t.ticket_no AS "ticketNo", u.full_name AS "requestedBy"
    FROM payment_requests r JOIN tickets t ON t.id = r.ticket_id LEFT JOIN users u ON u.id = r.requested_by`;

// The full phone number is stored for the provider but never sent back to the apps.
function shape({ msisdn, providerRef, ...r }) {
  return { ...r, phone: `${'*'.repeat(Math.max(msisdn.length - 3, 0))}${msisdn.slice(-3)}` };
}

async function load(companyId, id) {
  const { rows } = await pool.query(`${SELECT} WHERE r.id = $1 AND r.company_id = $2`, [id, companyId]);
  if (!rows[0]) throw new HttpError(404, 'REQUEST_NOT_FOUND', 'Payment request not found');
  return rows[0];
}

export async function requestMobileMoney({ companyId, ticketId, msisdn, clientRequestId, userId }) {
  let provider = null;
  try { provider = activeProvider(); } catch { /* misconfigured: treated as not set up */ }
  if (!provider) throw new HttpError(503, 'MOBILE_MONEY_OFF', 'Mobile money is not set up for this system');

  const replay = await pool.query(`${SELECT} WHERE r.company_id = $1 AND r.client_request_id = $2`, [companyId, clientRequestId]);
  if (replay.rows[0]) return { request: shape(replay.rows[0]), created: false };

  let created;
  try {
    created = await withTransaction(async (db) => {
      const t = await db.query('SELECT id, ticket_no, fare_cents, status FROM tickets WHERE id = $1 AND company_id = $2 FOR UPDATE', [ticketId, companyId]);
      if (!t.rows[0]) throw new HttpError(404, 'TICKET_NOT_FOUND', 'Ticket not found');
      if (t.rows[0].status === 'cancelled') throw new HttpError(409, 'TICKET_CANCELLED', 'Ticket is cancelled');
      const paid = await db.query('SELECT COALESCE(sum(amount_cents), 0) AS n FROM payments WHERE ticket_id = $1', [ticketId]);
      const due = t.rows[0].fare_cents - paid.rows[0].n;
      if (due <= 0) throw new HttpError(409, 'ALREADY_PAID', 'Ticket is already paid');

      // A request nobody answered for a while no longer blocks a new one (a late confirmation can still be applied).
      await db.query(
        `UPDATE payment_requests SET status = 'expired', updated_at = now()
          WHERE ticket_id = $1 AND status = 'pending' AND created_at < now() - make_interval(mins => $2)`,
        [ticketId, PENDING_MINUTES],
      );
      const open = await db.query(`SELECT id FROM payment_requests WHERE ticket_id = $1 AND status = 'pending'`, [ticketId]);
      if (open.rows[0]) throw new HttpError(409, 'REQUEST_PENDING', 'A mobile money request for this ticket is already waiting for the passenger');

      const ins = await db.query(
        `INSERT INTO payment_requests (company_id, ticket_id, provider, msisdn, amount_cents, requested_by, client_request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [companyId, ticketId, provider.name, msisdn, due, userId, clientRequestId],
      );
      return { id: ins.rows[0].id, due, ticketNo: t.rows[0].ticket_no };
    });
  } catch (err) {
    if (err.code === PG_UNIQUE && err.constraint?.includes('client_request')) {
      const again = await pool.query(`${SELECT} WHERE r.company_id = $1 AND r.client_request_id = $2`, [companyId, clientRequestId]);
      if (again.rows[0]) return { request: shape(again.rows[0]), created: false };
    }
    throw err;
  }

  // The provider is called after the database work is committed, so no lock is held while waiting for the network.
  try {
    const { providerRef } = await provider.requestPayment({ reference: `iticket-${created.id}`, msisdn, amountCents: created.due, narration: `Bus ticket ${created.ticketNo}` });
    await pool.query('UPDATE payment_requests SET provider_ref = $2, updated_at = now() WHERE id = $1', [created.id, providerRef]);
  } catch {
    await pool.query(`UPDATE payment_requests SET status = 'failed', failure_reason = 'The payment provider could not be reached', updated_at = now() WHERE id = $1`, [created.id]);
  }
  return { request: shape(await load(companyId, created.id)), created: true };
}

// Applies a provider's answer. Safe to call repeatedly and from several places (polling and webhook at once).
async function settle(requestId, outcome) {
  await withTransaction(async (db) => {
    const r = (await db.query('SELECT * FROM payment_requests WHERE id = $1 FOR UPDATE', [requestId])).rows[0];
    if (!r || !['pending', 'expired'].includes(r.status)) return;
    const mark = (status, reason) => db.query(
      'UPDATE payment_requests SET status = $2, failure_reason = $3, updated_at = now(), settled_at = now() WHERE id = $1',
      [requestId, status, reason ?? null],
    );

    if (outcome.status === 'failed') {
      if (r.status === 'pending') await mark('failed', String(outcome.reason ?? 'The passenger did not complete the payment').slice(0, 300));
      return;
    }
    if (outcome.status !== 'succeeded') return;

    if (outcome.amountCents != null && outcome.amountCents !== r.amount_cents) { await mark('needs_review', 'The amount received differs from the amount requested'); return; }
    const t = (await db.query('SELECT fare_cents, status FROM tickets WHERE id = $1 FOR UPDATE', [r.ticket_id])).rows[0];
    const paid = (await db.query('SELECT COALESCE(sum(amount_cents), 0) AS n FROM payments WHERE ticket_id = $1', [r.ticket_id])).rows[0].n;
    if (t.status === 'cancelled' || t.fare_cents - paid < r.amount_cents) {
      await mark('needs_review', 'Money was received but the ticket was already paid or cancelled. Refund the passenger.');
      return;
    }
    await db.query(
      `INSERT INTO payments (company_id, ticket_id, method, amount_cents, tendered_cents, change_cents, recorded_by, client_payment_id)
       VALUES ($1,$2,'mobile_money',$3,$3,0,$4,$5) ON CONFLICT (company_id, client_payment_id) DO NOTHING`,
      [r.company_id, r.ticket_id, r.amount_cents, r.requested_by, r.payment_client_id],
    );
    await mark('succeeded', null);
  });
}

export async function refreshRequest({ companyId, id }) {
  const r = await load(companyId, id);
  if (r.status === 'pending' && r.providerRef) {
    const provider = providerByName(r.provider);
    if (provider) {
      try {
        const answer = await provider.checkStatus(r.providerRef);
        if (answer.status !== 'pending') await settle(r.id, answer);
      } catch { /* provider unreachable: try again on the next poll */ }
    }
  }
  const fresh = await load(companyId, id);
  if (fresh.status === 'pending' && Date.now() - new Date(fresh.createdAt) > PENDING_MINUTES * 60_000) {
    await pool.query(`UPDATE payment_requests SET status = 'expired', updated_at = now() WHERE id = $1 AND status = 'pending'`, [id]);
    return shape(await load(companyId, id));
  }
  return shape(fresh);
}

export async function handleWebhook(providerName, rawBody, headers) {
  const provider = providerByName(providerName);
  if (!provider) throw new HttpError(404, 'UNKNOWN_PROVIDER', 'Unknown payment provider');
  let event;
  try { event = provider.verifyWebhook({ rawBody, headers }); } catch { throw new HttpError(401, 'BAD_SIGNATURE', 'Webhook could not be verified'); }
  const { rows } = await pool.query('SELECT id FROM payment_requests WHERE provider = $1 AND provider_ref = $2', [providerName, event.providerRef]);
  if (!rows[0]) return { ok: true, ignored: true };
  await settle(rows[0].id, event);
  return { ok: true };
}

export async function listRequests(companyId, status, limit = 100) {
  const { rows } = await pool.query(
    `${SELECT} WHERE r.company_id = $1 AND ($2::text IS NULL OR r.status = $2) ORDER BY (r.status = 'needs_review') DESC, r.created_at DESC LIMIT $3`,
    [companyId, status, limit],
  );
  return rows.map(shape);
}
