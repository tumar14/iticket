import express from 'express';
import { login, logout, requireAuth } from './auth.js';
import { errorHandler, HttpError } from './errors.js';
import { rateLimit } from './ratelimit.js';
import * as svc from './service.js';
import * as v from './validate.js';

const STAFF = ['conductor', 'owner', 'admin'];
const PAYMENT_METHODS = ['cash', 'mobile_money', 'card', 'wallet'];

export function createApp({ loginLimit = 10, publicLimit = 60 } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY === '1');
  app.use(express.json({ limit: '50kb' }));

  app.get('/health', (_req, res) => res.json({ ok: true }));

  app.post('/auth/login', rateLimit(loginLimit, 60_000), async (req, res) => {
    const b = v.body(req);
    const result = await login(v.text(b.login, 'login', { required: true, max: 200 }), v.text(b.password, 'password', { required: true, max: 200 }));
    res.json(result);
  });

  app.post('/auth/logout', requireAuth(), async (req, res) => {
    await logout(req.token);
    res.status(204).end();
  });

  app.post('/trips', requireAuth(...STAFF), async (req, res) => {
    const b = v.body(req);
    const trip = await svc.startTrip(req.user, {
      busId: v.id(b.busId, 'busId'),
      routeId: v.id(b.routeId, 'routeId'),
      direction: v.oneOf(b.direction, 'direction', ['outbound', 'inbound']),
      driverId: v.optionalId(b.driverId, 'driverId'),
    });
    res.status(201).json(trip);
  });

  app.get('/trips/:id/dashboard', requireAuth(...STAFF), async (req, res) => {
    res.json(await svc.tripDashboard({ companyId: req.user.companyId, tripId: v.id(req.params.id, 'id') }));
  });

  app.post('/trips/:id/complete', requireAuth(...STAFF), async (req, res) => {
    res.json(await svc.completeTrip({ companyId: req.user.companyId, tripId: v.id(req.params.id, 'id') }));
  });

  app.post('/trips/:id/tickets', requireAuth(...STAFF), async (req, res) => {
    const b = v.body(req);
    const { ticket, created } = await svc.issueTicket({
      companyId: req.user.companyId,
      tripId: v.id(req.params.id, 'id'),
      seatId: v.optionalId(b.seatId, 'seatId'),
      boardStopId: v.id(b.boardStopId, 'boardStopId'),
      alightStopId: v.id(b.alightStopId, 'alightStopId'),
      passengerName: v.text(b.passengerName, 'passengerName'),
      source: 'conductor',
      issuedBy: req.user.id,
      clientTicketId: v.uuid(b.clientTicketId, 'clientTicketId'),
    });
    res.status(created ? 201 : 200).json(ticket);
  });

  app.post('/tickets/:id/payments', requireAuth(...STAFF), async (req, res) => {
    const b = v.body(req);
    const method = v.oneOf(b.method, 'method', PAYMENT_METHODS);
    const result = await svc.recordPayment({
      companyId: req.user.companyId,
      ticketId: v.id(req.params.id, 'id'),
      method,
      tenderedCents: method === 'cash' ? v.cents(b.tenderedCents, 'tenderedCents') : 0,
      clientPaymentId: v.uuid(b.clientPaymentId, 'clientPaymentId'),
      recordedBy: req.user.id,
    });
    res.status(result.created ? 201 : 200).json(result);
  });

  app.post('/tickets/:id/alight', requireAuth(...STAFF), async (req, res) => {
    res.json(await svc.confirmAlight({ companyId: req.user.companyId, ticketId: v.id(req.params.id, 'id') }));
  });

  app.post('/tickets/:id/cancel', requireAuth(...STAFF), async (req, res) => {
    res.json(await svc.cancelTicket({ companyId: req.user.companyId, ticketId: v.id(req.params.id, 'id') }));
  });

  const pub = express.Router();
  pub.use(rateLimit(publicLimit, 60_000));

  pub.get('/seats/:token', async (req, res) => {
    res.json(await svc.seatTokenInfo(v.text(req.params.token, 'token', { required: true, max: 64 })));
  });

  pub.get('/seats/:token/quote', async (req, res) => {
    res.json(await svc.seatTokenQuote(
      v.text(req.params.token, 'token', { required: true, max: 64 }),
      v.id(req.query.board, 'board'),
      v.id(req.query.alight, 'alight'),
    ));
  });

  pub.post('/seats/:token/tickets', async (req, res) => {
    const b = v.body(req);
    const ctx = await svc.resolveSeatToken(v.text(req.params.token, 'token', { required: true, max: 64 }));
    if (ctx.blocked) throw new HttpError(409, 'SEAT_BLOCKED', 'Seat is not available');
    const { ticket, created } = await svc.issueTicket({
      companyId: ctx.companyId,
      tripId: ctx.tripId,
      seatId: ctx.seatId,
      boardStopId: v.id(b.boardStopId, 'boardStopId'),
      alightStopId: v.id(b.alightStopId, 'alightStopId'),
      passengerName: v.text(b.passengerName, 'passengerName'),
      source: 'passenger_qr',
      issuedBy: null,
      clientTicketId: v.uuid(b.clientTicketId, 'clientTicketId'),
    });
    res.status(created ? 201 : 200).json(ticket);
  });
  app.use('/public', pub);

  app.use((_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'No such endpoint')));
  app.use(errorHandler);
  return app;
}
