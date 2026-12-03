import { fileURLToPath } from 'node:url';
import express from 'express';
import { login, logout, requireAuth } from './auth.js';
import { errorHandler, HttpError } from './errors.js';
import { rateLimit } from './ratelimit.js';
import { publicBaseUrl, seatQrSvg } from './qr.js';
import * as admin from './admin.js';
import * as buses from './buses.js';
import * as staff from './staff.js';
import * as company from './company.js';
import * as faults from './faults.js';
import * as inbox from './inbox.js';
import * as mm from './mobilemoney.js';
import * as reports from './reports.js';
import { PERIOD_NAMES } from './reports.js';
import { DEFAULT_LAYOUT, GRID_LIMITS, LAYOUTS, layoutColumns, seatLayout } from './layout.js';
import * as svc from './service.js';
import * as tracking from './tracking.js';
import * as v from './validate.js';

const STAFF = ['conductor', 'owner', 'admin'];
const PAYMENT_METHODS = ['cash', 'mobile_money', 'card', 'wallet'];

// Optional street-map tiles for the owner map, e.g. https://tiles.example.com/{z}/{x}/{y}.png. Unset = routes and buses only.
export function parseTileUrl(value) {
  if (!value) return { url: null, origin: null };
  let u;
  try { u = new URL(value.replace('{z}', '0').replace('{x}', '0').replace('{y}', '0')); } catch { throw new Error('MAP_TILE_URL is not a valid URL'); }
  if (u.protocol !== 'https:' || !/\{z\}/.test(value) || !/\{x\}/.test(value) || !/\{y\}/.test(value)) {
    throw new Error('MAP_TILE_URL must be an https URL containing {z}, {x} and {y}');
  }
  return { url: value, origin: u.origin };
}

export function createApp({ loginLimit = 10, publicLimit = 60, lostLimit = 10, registerLimit = 5 } = {}) {
  const mapTiles = parseTileUrl(process.env.MAP_TILE_URL);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', process.env.TRUST_PROXY === '1');
  app.use((_req, res, next) => {
    res.set({
      'Content-Security-Policy': `default-src 'self'; img-src 'self' data:${mapTiles.origin ? ` ${mapTiles.origin}` : ''}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });
  // The raw body is kept so webhook signatures can be verified against exactly what was sent.
  app.use(express.json({ limit: '50kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

  const pages = fileURLToPath(new URL('../public/', import.meta.url));
  const page = (file) => (_req, res) => res.sendFile(file, { root: pages });
  app.get('/s/:token', page('passenger.html'));
  app.get('/b/:token', page('bus.html'));
  app.get('/lost/:token', page('lost.html'));
  app.get('/conductor', page('conductor.html'));
  app.get('/owner', page('owner.html'));
  app.get('/register', page('register.html'));
  // Browser build of the QR generator, served from our own origin so passengers' phones draw ticket codes locally.
  app.get('/vendor/qrcode.js', (_req, res) => res.sendFile(fileURLToPath(new URL('../node_modules/qrcode-generator/dist/qrcode.js', import.meta.url))));
  app.get('/shared/fare.js', (_req, res) => res.sendFile(fileURLToPath(new URL('./fare.js', import.meta.url))));
  app.use(express.static(pages, { index: false, maxAge: 0 }));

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

  app.get('/setup-options', requireAuth(...STAFF), async (req, res) => {
    res.json({ ...(await reports.setupOptions(req.user)), mobileMoney: mm.mobileMoneyEnabled() });
  });

  app.get('/trips/:id/pack', requireAuth(...STAFF), async (req, res) => {
    res.json(await reports.tripPack(req.user.companyId, v.id(req.params.id, 'id')));
  });

  app.get('/trips/:id/report', requireAuth(...STAFF), async (req, res) => {
    res.json(await reports.tripReport(req.user.companyId, v.id(req.params.id, 'id')));
  });

  app.post('/trips/:id/locations', requireAuth(...STAFF), async (req, res) => {
    const b = v.body(req);
    if (!Array.isArray(b.points) || b.points.length < 1 || b.points.length > 200) {
      throw new HttpError(400, 'BAD_INPUT', 'points: provide 1 to 200 locations');
    }
    const now = Date.now();
    const points = b.points.map((p, i) => {
      const recordedAt = v.optionalDate(p?.recordedAt, `points[${i}].recordedAt`);
      if (!recordedAt || recordedAt.getTime() > now + 300_000 || recordedAt.getTime() < now - 86_400_000) {
        throw new HttpError(400, 'BAD_INPUT', `points[${i}].recordedAt: must be within the last 24 hours`);
      }
      return {
        recordedAt,
        latitude: v.number(p.latitude, `points[${i}].latitude`, { min: -90, max: 90 }),
        longitude: v.number(p.longitude, `points[${i}].longitude`, { min: -180, max: 180 }),
        speedKmh: v.optionalNumber(p.speedKmh, `points[${i}].speedKmh`, { min: 0, max: 300 }),
      };
    });
    res.status(201).json(await tracking.recordLocations({ companyId: req.user.companyId, tripId: v.id(req.params.id, 'id'), points }));
  });

  app.get('/trips/:id/alerts', requireAuth(...STAFF), async (req, res) => {
    res.json(await tracking.destinationAlerts({ companyId: req.user.companyId, tripId: v.id(req.params.id, 'id') }));
  });

  app.get('/trips/:id/payments', requireAuth(...STAFF), async (req, res) => {
    res.json(await svc.tripPayments({ companyId: req.user.companyId, tripId: v.id(req.params.id, 'id') }));
  });

  app.post('/trips/:id/incidents', requireAuth(...STAFF), async (req, res) => {
    const b = v.body(req);
    const hasPos = b.latitude != null || b.longitude != null;
    const { incident, created } = await inbox.createIncident({
      companyId: req.user.companyId,
      tripId: v.id(req.params.id, 'id'),
      userId: req.user.id,
      kind: v.oneOf(b.kind, 'kind', inbox.INCIDENT_KINDS),
      description: v.text(b.description, 'description', { required: true, max: 1000 }),
      latitude: hasPos ? v.number(b.latitude, 'latitude', { min: -90, max: 90 }) : null,
      longitude: hasPos ? v.number(b.longitude, 'longitude', { min: -180, max: 180 }) : null,
      clientIncidentId: v.uuid(b.clientIncidentId, 'clientIncidentId'),
    });
    res.status(created ? 201 : 200).json(incident);
  });

  app.post('/trips/:id/found-items', requireAuth(...STAFF), async (req, res) => {
    const b = v.body(req);
    const { item, created } = await inbox.createFoundItem({
      companyId: req.user.companyId,
      tripId: v.id(req.params.id, 'id'),
      userId: req.user.id,
      itemDescription: v.text(b.itemDescription, 'itemDescription', { required: true, max: 500 }),
      seatNumber: b.seatNumber == null ? null : v.int(b.seatNumber, 'seatNumber', { min: 1, max: 200 }),
      clientItemId: v.uuid(b.clientItemId, 'clientItemId'),
    });
    res.status(created ? 201 : 200).json(item);
  });

  app.get('/trips/:id/lost-property', requireAuth(...STAFF), async (req, res) => {
    res.json(await inbox.tripLostProperty(req.user.companyId, v.id(req.params.id, 'id')));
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

  app.get('/tickets/verify/:no', requireAuth(...STAFF), async (req, res) => {
    const no = String(req.params.no).toUpperCase();
    if (!/^TK\d{8}$/.test(no)) throw new HttpError(400, 'BAD_INPUT', 'no: ticket numbers look like TK00000123');
    res.json(await svc.verifyTicket({ companyId: req.user.companyId, ticketNo: no }));
  });

  app.post('/tickets/:id/payment-requests', requireAuth(...STAFF), async (req, res) => {
    const b = v.body(req);
    const msisdn = String(b.msisdn ?? '').replace(/[\s+()-]/g, '');
    if (!/^\d{8,15}$/.test(msisdn)) throw new HttpError(400, 'BAD_INPUT', 'msisdn: enter the passenger\'s mobile number, digits only');
    const { request, created } = await mm.requestMobileMoney({
      companyId: req.user.companyId,
      ticketId: v.id(req.params.id, 'id'),
      msisdn,
      clientRequestId: v.uuid(b.clientRequestId, 'clientRequestId'),
      userId: req.user.id,
    });
    res.status(created ? 201 : 200).json(request);
  });

  app.get('/payment-requests/:id', requireAuth(...STAFF), async (req, res) => {
    res.json(await mm.refreshRequest({ companyId: req.user.companyId, id: v.id(req.params.id, 'id') }));
  });

  // Called by the payment provider, not by a signed-in user: authenticity comes from the provider's signature.
  app.post('/payment-webhooks/:provider', rateLimit(120, 60_000), async (req, res) => {
    if (!req.rawBody) throw new HttpError(400, 'BAD_INPUT', 'JSON body required');
    res.json(await mm.handleWebhook(v.text(req.params.provider, 'provider', { required: true, max: 40 }), req.rawBody, req.headers));
  });

  app.post('/tickets/:id/alight', requireAuth(...STAFF), async (req, res) => {
    res.json(await svc.confirmAlight({ companyId: req.user.companyId, ticketId: v.id(req.params.id, 'id') }));
  });

  app.post('/tickets/:id/cancel', requireAuth(...STAFF), async (req, res) => {
    res.json(await svc.cancelTicket({ companyId: req.user.companyId, ticketId: v.id(req.params.id, 'id') }));
  });

  const adm = express.Router();
  adm.use(requireAuth('owner', 'admin'));

  const busDetails = (b) => ({
    registration: v.text(b.registration, 'registration', { required: true, max: 20 }),
    make: v.text(b.make, 'make', { max: 50 }),
    model: v.text(b.model, 'model', { max: 50 }),
    yearOfManufacture: v.optionalYear(b.yearOfManufacture, 'yearOfManufacture'),
    standingCapacity: v.int(b.standingCapacity ?? 0, 'standingCapacity', { min: 0, max: 100 }),
  });
  const seatPlan = (b) => v.seatGrid(b.seats, 'seats', GRID_LIMITS);

  // A pattern drawn as seats, for the seat-plan editor to start from.
  adm.get('/seat-pattern', async (req, res) => {
    const layout = v.oneOf(req.query.layout, 'layout', LAYOUTS);
    const count = v.int(Number(req.query.count), 'count', { min: 1, max: 100 });
    res.json({ columns: layoutColumns(layout), seats: seatLayout(count, layout).map(({ row, col }) => ({ row, col })) });
  });

  adm.get('/buses', async (req, res) => res.json(await buses.listBuses(req.user.companyId)));
  adm.post('/buses', async (req, res) => {
    const b = v.body(req);
    const plan = b.seats == null
      ? { seatCount: v.int(b.seatCount, 'seatCount', { min: 1, max: 100 }), layout: v.oneOf(b.layout ?? DEFAULT_LAYOUT, 'layout', LAYOUTS) }
      : { seats: seatPlan(b) };
    res.status(201).json(await buses.createBus(req.user.companyId, {
      ...busDetails(b), ...plan, driverId: v.optionalId(b.driverId, 'driverId'), standbyDriverId: v.optionalId(b.standbyDriverId, 'standbyDriverId'), conductorIds: v.idList(b.conductorIds, 'conductorIds', { max: buses.MAX_CONDUCTORS }), routeId: v.optionalId(b.routeId, 'routeId'),
    }));
  });
  adm.put('/buses/:id', async (req, res) => {
    res.json(await buses.updateBusDetails(req.user.companyId, v.id(req.params.id, 'id'), busDetails(v.body(req))));
  });
  adm.delete('/buses/:id', async (req, res) => {
    await buses.deleteBus(req.user.companyId, v.id(req.params.id, 'id'));
    res.status(204).end();
  });
  adm.put('/buses/:id/layout', async (req, res) => {
    const b = v.body(req);
    const change = b.seats == null
      ? { layout: v.oneOf(b.layout, 'layout', LAYOUTS) }
      : { seats: seatPlan(b), renumber: b.renumber === true };
    await buses.setBusLayout(req.user.companyId, v.id(req.params.id, 'id'), change);
    res.status(204).end();
  });
  adm.get('/buses/:id/seats', async (req, res) => res.json(await buses.listSeats(req.user.companyId, v.id(req.params.id, 'id'))));
  adm.put('/buses/:id/photo', express.raw({ type: ['image/jpeg', 'image/png', 'image/webp'], limit: '2mb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(415, 'BAD_IMAGE', 'Send the photo as a JPEG, PNG or WebP image');
    await buses.setBusPhoto(req.user.companyId, v.id(req.params.id, 'id'), req.body);
    res.status(204).end();
  });
  adm.delete('/buses/:id/photo', async (req, res) => {
    await buses.deleteBusPhoto(req.user.companyId, v.id(req.params.id, 'id'));
    res.status(204).end();
  });
  adm.put('/buses/:id/crew', async (req, res) => {
    const b = v.body(req);
    await buses.setBusCrew(req.user.companyId, v.id(req.params.id, 'id'), {
      driverId: v.optionalId(b.driverId, 'driverId'),
      standbyDriverId: v.optionalId(b.standbyDriverId, 'standbyDriverId'),
      conductorIds: v.idList(b.conductorIds, 'conductorIds', { max: buses.MAX_CONDUCTORS }),
    });
    res.status(204).end();
  });
  adm.put('/buses/:id/route', async (req, res) => {
    await buses.setBusRoute(req.user.companyId, v.id(req.params.id, 'id'), v.optionalId(v.body(req).routeId, 'routeId'));
    res.status(204).end();
  });
  adm.get('/buses/:id/faults', async (req, res) => {
    res.json(await faults.listFaults(req.user.companyId, 'all', v.id(req.params.id, 'id')));
  });
  adm.put('/buses/:id/active', async (req, res) => {
    const b = v.body(req);
    if (typeof b.active !== 'boolean') throw new HttpError(400, 'BAD_INPUT', 'active: must be true or false');
    await buses.setBusActive(req.user.companyId, v.id(req.params.id, 'id'), b.active);
    res.status(204).end();
  });
  adm.put('/routes/:id/active', async (req, res) => {
    const b = v.body(req);
    if (typeof b.active !== 'boolean') throw new HttpError(400, 'BAD_INPUT', 'active: must be true or false');
    await admin.setRouteActive(req.user.companyId, v.id(req.params.id, 'id'), b.active);
    res.status(204).end();
  });
  adm.get('/buses/:id/qr', async (req, res) => {
    const { registration, qrToken, seats } = await buses.listSeats(req.user.companyId, v.id(req.params.id, 'id'));
    const base = publicBaseUrl(req);
    const doorUrl = `${base}/b/${encodeURIComponent(qrToken)}`;
    res.json({
      registration,
      bus: { url: doorUrl, svg: seatQrSvg(doorUrl) },
      seats: seats.map((s) => {
        const url = `${base}/s/${encodeURIComponent(s.qrToken)}`;
        return { seatNumber: s.seatNumber, blocked: s.blocked, url, svg: seatQrSvg(url) };
      }),
    });
  });
  adm.put('/buses/:id/seats/:number/blocked', async (req, res) => {
    const b = v.body(req);
    if (typeof b.blocked !== 'boolean') throw new HttpError(400, 'BAD_INPUT', 'blocked: must be true or false');
    await buses.setSeatBlocked(req.user.companyId, v.id(req.params.id, 'id'), v.id(req.params.number, 'number'), b.blocked);
    res.status(204).end();
  });

  adm.get('/stops', async (req, res) => res.json(await admin.listStops(req.user.companyId)));
  adm.post('/stops', async (req, res) => {
    const b = v.body(req);
    res.status(201).json(await admin.createStop(req.user.companyId, {
      name: v.text(b.name, 'name', { required: true, max: 100 }),
      latitude: v.optionalNumber(b.latitude, 'latitude', { min: -90, max: 90 }),
      longitude: v.optionalNumber(b.longitude, 'longitude', { min: -180, max: 180 }),
    }));
  });

  adm.delete('/stops/:id', async (req, res) => {
    await admin.deleteStop(req.user.companyId, v.id(req.params.id, 'id'));
    res.status(204).end();
  });
  adm.delete('/routes/:id', async (req, res) => {
    await admin.deleteRoute(req.user.companyId, v.id(req.params.id, 'id'));
    res.status(204).end();
  });
  adm.delete('/routes/:id/fares/:fareId', async (req, res) => {
    await admin.deleteFare(req.user.companyId, v.id(req.params.id, 'id'), v.id(req.params.fareId, 'fareId'));
    res.status(204).end();
  });
  adm.get('/routes', async (req, res) => res.json(await admin.listRoutes(req.user.companyId)));
  adm.post('/routes', async (req, res) => {
    const b = v.body(req);
    if (!Array.isArray(b.stops) || b.stops.length < 2 || b.stops.length > 100) {
      throw new HttpError(400, 'BAD_INPUT', 'stops: provide 2 to 100 stops in outbound order');
    }
    const stops = b.stops.map((s, i) => ({
      stopId: v.id(s?.stopId, `stops[${i}].stopId`),
      distanceFromStartM: v.int(s?.distanceFromStartM ?? 0, `stops[${i}].distanceFromStartM`, { min: 0, max: 5_000_000 }),
    }));
    if (stops.some((s, i) => i > 0 && s.distanceFromStartM < stops[i - 1].distanceFromStartM)) {
      throw new HttpError(400, 'BAD_INPUT', 'stops: distanceFromStartM must not decrease along the route');
    }
    res.status(201).json(await admin.createRoute(req.user.companyId, { name: v.text(b.name, 'name', { required: true, max: 100 }), stops }));
  });
  adm.get('/routes/:id/fares', async (req, res) => res.json(await admin.listFares(req.user.companyId, v.id(req.params.id, 'id'))));
  adm.post('/routes/:id/fares', async (req, res) => {
    const b = v.body(req);
    const stopAId = v.id(b.stopAId, 'stopAId');
    const stopBId = v.id(b.stopBId, 'stopBId');
    if (stopAId === stopBId) throw new HttpError(400, 'BAD_INPUT', 'stopAId and stopBId must differ');
    res.status(201).json(await admin.setFare(req.user.companyId, v.id(req.params.id, 'id'), {
      stopAId, stopBId,
      amountCents: v.cents(b.amountCents, 'amountCents'),
      effectiveFrom: v.optionalDate(b.effectiveFrom, 'effectiveFrom'),
    }));
  });

  const fareAmount = (b, name) => v.cents(b[name], name);
  adm.post('/routes/:id/fares/bulk', async (req, res) => {
    const b = v.body(req);
    if (!Array.isArray(b.fares) || b.fares.length < 1 || b.fares.length > 400) throw new HttpError(400, 'BAD_INPUT', 'fares: provide 1 to 400 fares');
    const seen = new Set();
    const list = b.fares.map((f, i) => {
      const stopAId = v.id(f?.stopAId, `fares[${i}].stopAId`);
      const stopBId = v.id(f?.stopBId, `fares[${i}].stopBId`);
      if (stopAId === stopBId) throw new HttpError(400, 'BAD_INPUT', `fares[${i}]: the two stops must differ`);
      const key = [stopAId, stopBId].sort().join('-');
      if (seen.has(key)) throw new HttpError(400, 'BAD_INPUT', `fares[${i}]: this pair of stops appears twice`);
      seen.add(key);
      return { stopAId, stopBId, amountCents: fareAmount(f, 'amountCents') };
    });
    res.status(201).json(await admin.setFares(req.user.companyId, v.id(req.params.id, 'id'), list, v.optionalDate(b.effectiveFrom, 'effectiveFrom')));
  });
  adm.put('/routes/:id/fares/:fareId', async (req, res) => {
    await admin.correctFare(req.user.companyId, v.id(req.params.id, 'id'), v.id(req.params.fareId, 'fareId'), fareAmount(v.body(req), 'amountCents'));
    res.status(204).end();
  });
  adm.get('/fleet', async (req, res) => res.json(await tracking.fleetOverview(req.user.companyId)));
  adm.get('/reports/revenue', async (req, res) => {
    const to = v.optionalDate(req.query.to, 'to') ?? new Date();
    const from = v.optionalDate(req.query.from, 'from') ?? new Date(to.getTime() - 30 * 86_400_000);
    const period = v.oneOf(req.query.period ?? 'day', 'period', PERIOD_NAMES);
    res.json(await reports.revenueReport(req.user.companyId, from, to, period));
  });

  const statusFilter = (req, allowed) => (req.query.status == null ? null : v.oneOf(req.query.status, 'status', allowed));
  adm.get('/inbox-counts', async (req, res) => {
    const c = await inbox.inboxCounts(req.user.companyId);
    res.json({ incidents: Number(c.incidents), lostProperty: Number(c.lostProperty), faults: Number(c.faults), busesOutOfService: Number(c.busesOutOfService) });
  });
  adm.get('/incidents', async (req, res) => res.json(await inbox.listIncidents(req.user.companyId, statusFilter(req, [...inbox.INCIDENT_STATUSES, 'active']))));
  adm.put('/incidents/:id', async (req, res) => {
    const b = v.body(req);
    res.json(await inbox.updateIncident(req.user.companyId, v.id(req.params.id, 'id'), {
      status: v.oneOf(b.status, 'status', inbox.INCIDENT_STATUSES), note: v.text(b.note, 'note', { max: 1000 }),
    }));
  });
  adm.get('/lost-property', async (req, res) => res.json(await inbox.listLostProperty(req.user.companyId, statusFilter(req, [...inbox.LOST_STATUSES, 'active']))));
  adm.put('/lost-property/:id', async (req, res) => {
    const b = v.body(req);
    res.json(await inbox.updateLostProperty(req.user.companyId, v.id(req.params.id, 'id'), {
      status: v.oneOf(b.status, 'status', inbox.LOST_STATUSES), note: v.text(b.note, 'note', { max: 1000 }),
    }));
  });

  adm.get('/payment-requests', async (req, res) => {
    res.json(await mm.listRequests(req.user.companyId, statusFilter(req, ['pending', 'succeeded', 'failed', 'expired', 'needs_review'])));
  });

  adm.get('/payments', async (req, res) => {
    const to = v.optionalDate(req.query.to, 'to') ?? new Date();
    const from = v.optionalDate(req.query.from, 'from') ?? new Date(to.getTime() - 7 * 86_400_000);
    const limit = req.query.limit == null ? 100 : v.int(Number(req.query.limit), 'limit', { min: 1, max: 500 });
    if (!(to > from)) throw new HttpError(400, 'BAD_INPUT', 'to must be after from');
    res.json(await svc.recentPayments({ companyId: req.user.companyId, from, to, limit }));
  });

  adm.get('/map', async (req, res) => {
    res.json({ ...(await tracking.mapOverview(req.user.companyId)), tileUrl: mapTiles.url, attribution: process.env.MAP_ATTRIBUTION ?? null });
  });

  const contact = (b) => ({
    fullName: v.text(b.fullName, 'fullName', { required: true, max: 100 }),
    email: v.optionalEmail(b.email, 'email'),
    phone: v.text(b.phone, 'phone', { max: 30 }),
  });
  adm.get('/staff', async (req, res) => res.json(await staff.listStaff(req.user.companyId)));
  adm.post('/staff', async (req, res) => {
    const b = v.body(req);
    const role = v.oneOf(b.role, 'role', ['conductor', 'driver']);
    const who = contact(b);
    if (role === 'conductor' && (!who.email && !who.phone || b.password == null)) {
      throw new HttpError(400, 'BAD_INPUT', 'conductor needs a password and an email or phone to sign in');
    }
    const created = await staff.createStaff(req.user.companyId, { role, ...who, password: b.password == null ? null : v.password(b.password, 'password') });
    res.status(201).json(created);
  });
  adm.put('/staff/:id', async (req, res) => {
    res.json(await staff.updateStaff(req.user.companyId, v.id(req.params.id, 'id'), contact(v.body(req))));
  });
  adm.delete('/staff/:id', async (req, res) => {
    await staff.deleteStaff(req.user.companyId, v.id(req.params.id, 'id'));
    res.status(204).end();
  });
  adm.put('/staff/:id/password', async (req, res) => {
    await staff.resetStaffPassword(req.user.companyId, v.id(req.params.id, 'id'), v.password(v.body(req).password, 'password'));
    res.status(204).end();
  });
  adm.put('/staff/:id/bus', async (req, res) => {
    const b = v.body(req);
    if (b.standby != null && typeof b.standby !== 'boolean') throw new HttpError(400, 'BAD_INPUT', 'standby: must be true or false');
    await staff.setStaffBus(req.user.companyId, v.id(req.params.id, 'id'), v.optionalId(b.busId, 'busId'), { standby: b.standby === true });
    res.status(204).end();
  });
  adm.put('/staff/:id/active', async (req, res) => {
    const b = v.body(req);
    if (typeof b.active !== 'boolean') throw new HttpError(400, 'BAD_INPUT', 'active: must be true or false');
    await staff.setStaffActive(req.user.companyId, v.id(req.params.id, 'id'), b.active);
    res.status(204).end();
  });
  const FAULT_BODY = (b) => ({
    severity: v.oneOf(b.severity, 'severity', faults.FAULT_SEVERITIES),
    description: v.text(b.description, 'description', { required: true, max: 1000 }),
  });
  adm.get('/faults', async (req, res) => {
    res.json(await faults.listFaults(req.user.companyId, v.oneOf(req.query.status ?? 'active', 'status', faults.FAULT_FILTERS)));
  });
  adm.post('/buses/:id/faults', async (req, res) => {
    res.status(201).json(await faults.reportFault(req.user, v.id(req.params.id, 'id'), FAULT_BODY(v.body(req))));
  });
  adm.put('/faults/:id', async (req, res) => {
    const b = v.body(req);
    res.json(await faults.updateFault(req.user, v.id(req.params.id, 'id'), {
      status: b.status == null ? null : v.oneOf(b.status, 'status', faults.FAULT_STATUSES),
      severity: b.severity == null ? null : v.oneOf(b.severity, 'severity', faults.FAULT_SEVERITIES),
      note: v.text(b.note, 'note', { max: 1000 }),
    }));
  });

  const profile = (b) => ({
    name: v.text(b.name, 'name', { required: true, max: 100 }),
    address: v.text(b.address, 'address', { max: 300 }),
    contactPhone: v.text(b.contactPhone, 'contactPhone', { max: 30 }),
    contactEmail: v.optionalEmail(b.contactEmail, 'contactEmail'),
    permitNumber: v.text(b.permitNumber, 'permitNumber', { max: 60 }),
  });
  adm.get('/company', async (req, res) => res.json(await company.getCompany(req.user.companyId)));
  adm.put('/company', async (req, res) => res.json(await company.updateCompany(req.user.companyId, profile(v.body(req)))));
  adm.get('/me', async (req, res) => res.json(await company.getMe(req.user.id)));
  adm.put('/me', async (req, res) => {
    const b = v.body(req);
    res.json(await company.updateMe(req.user.id, {
      fullName: v.text(b.fullName, 'fullName', { required: true, max: 100 }),
      email: v.optionalEmail(b.email, 'email'),
      phone: v.text(b.phone, 'phone', { max: 30 }),
    }));
  });
  adm.put('/me/password', async (req, res) => {
    const b = v.body(req);
    await company.changePassword(req.user.id, req.token, {
      currentPassword: v.text(b.currentPassword, 'currentPassword', { required: true, max: 200 }),
      newPassword: v.password(b.newPassword, 'newPassword'),
    });
    res.status(204).end();
  });
  // Co-owners: only an owner (not an admin) can add or deactivate another owner.
  adm.get('/owners', requireAuth('owner'), async (req, res) => res.json(await company.listOwners(req.user.companyId)));
  adm.post('/owners', requireAuth('owner'), async (req, res) => {
    const b = v.body(req);
    const email = v.optionalEmail(b.email, 'email');
    if (!email) throw new HttpError(400, 'BAD_INPUT', 'email: is required, the new owner signs in with it');
    res.status(201).json(await company.addOwner(req.user.companyId, {
      fullName: v.text(b.fullName, 'fullName', { required: true, max: 100 }),
      email, phone: v.text(b.phone, 'phone', { max: 30 }), password: v.password(b.password, 'password'),
    }));
  });
  adm.put('/owners/:id/active', requireAuth('owner'), async (req, res) => {
    const b = v.body(req);
    if (typeof b.active !== 'boolean') throw new HttpError(400, 'BAD_INPUT', 'active: must be true or false');
    await company.setOwnerActive(req.user.companyId, req.user.id, v.id(req.params.id, 'id'), b.active);
    res.status(204).end();
  });
  app.use('/admin', adm);

  // Conductors report a fault on their own bus; the owner follows it up in Setup.
  app.post('/buses/:id/faults', requireAuth('conductor'), async (req, res) => {
    res.status(201).json(await faults.reportFault(req.user, v.id(req.params.id, 'id'), FAULT_BODY(v.body(req))));
  });

  app.post('/trips/:id/faults', requireAuth('conductor'), async (req, res) => {
    res.status(201).json(await faults.reportFaultForTrip(req.user, v.id(req.params.id, 'id'), FAULT_BODY(v.body(req))));
  });

  // A bus company registers itself. It stays pending until the platform operator approves it (scripts/company-status.js).
  app.post('/register', rateLimit(registerLimit, 3_600_000), async (req, res) => {
    const b = v.body(req);
    const email = v.optionalEmail(b.email, 'email');
    const phone = v.text(b.phone, 'phone', { required: true, max: 30 });
    if (!email) throw new HttpError(400, 'BAD_INPUT', 'email: is required');
    if (b.acceptedTerms !== true) throw new HttpError(400, 'BAD_INPUT', 'acceptedTerms: you must agree to the terms');
    res.status(201).json(await company.registerCompany({
      companyName: v.text(b.companyName, 'companyName', { required: true, max: 100 }),
      fullName: v.text(b.fullName, 'fullName', { required: true, max: 100 }),
      email, phone,
      password: v.password(b.password, 'password'),
      permitNumber: v.text(b.permitNumber, 'permitNumber', { max: 60 }),
      address: v.text(b.address, 'address', { max: 300 }),
    }));
  });

  app.get('/bus-photo/:token', rateLimit(publicLimit, 60_000), async (req, res) => {
    const photo = await buses.busPhotoByToken(req.params.token);
    if (!photo) throw new HttpError(404, 'NO_PHOTO', 'No photo for this bus');
    res.set({ 'Content-Type': photo.contentType, 'Cache-Control': 'no-cache' }).send(photo.data);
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
  const busToken = (req) => v.text(req.params.token, 'token', { required: true, max: 64 });

  // Passengers report lost property after leaving the bus, so this works whether or not a trip is running.
  pub.get('/lost/:token', async (req, res) => {
    res.json({ registration: (await inbox.busByToken(busToken(req))).registration });
  });
  pub.post('/lost/:token', rateLimit(lostLimit, 3_600_000), async (req, res) => {
    const b = v.body(req);
    const contactPhone = v.text(b.contactPhone, 'contactPhone', { max: 30 });
    const contactEmail = v.optionalEmail(b.contactEmail, 'contactEmail');
    if (!contactPhone && !contactEmail) throw new HttpError(400, 'BAD_INPUT', 'contact: give a phone number or an email address so we can reach you');
    const result = await inbox.createLostReport(busToken(req), {
      itemDescription: v.text(b.itemDescription, 'itemDescription', { required: true, max: 500 }),
      journeyDate: v.pastDate(b.journeyDate, 'journeyDate'),
      approxTime: v.text(b.approxTime, 'approxTime', { max: 40 }),
      seatNumber: b.seatNumber == null || b.seatNumber === '' ? null : v.int(b.seatNumber, 'seatNumber', { min: 1, max: 200 }),
      contactName: v.text(b.contactName, 'contactName', { max: 100 }),
      contactPhone,
      contactEmail,
    });
    res.status(201).json(result);
  });
  pub.get('/buses/:token', async (req, res) => res.json(await svc.busSeatMap(busToken(req))));
  pub.get('/buses/:token/availability', async (req, res) => {
    res.json(await svc.busAvailability(busToken(req), v.id(req.query.board, 'board'), v.id(req.query.alight, 'alight')));
  });
  pub.post('/buses/:token/tickets', async (req, res) => {
    const b = v.body(req);
    const seat = await svc.busSeatContext(busToken(req), v.int(b.seatNumber, 'seatNumber', { min: 1, max: 200 }));
    const { ticket, created } = await svc.issueTicket({
      ...seat,
      boardStopId: v.id(b.boardStopId, 'boardStopId'),
      alightStopId: v.id(b.alightStopId, 'alightStopId'),
      passengerName: v.text(b.passengerName, 'passengerName'),
      source: 'passenger_seatmap',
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
