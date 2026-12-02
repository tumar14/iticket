import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:iticket_conductor/fare.dart';
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';

// Illustrative test data only, not official fares.
final pack = TripPack(
  tripId: 7,
  direction: 'outbound',
  registration: 'TEST 001',
  standingCapacity: 1,
  stops: const [
    RouteStop(stopId: 1, sequence: 1, distanceFromStartM: 0, name: 'Mbabane'),
    RouteStop(stopId: 2, sequence: 2, distanceFromStartM: 35000, name: 'Manzini'),
    RouteStop(stopId: 3, sequence: 3, distanceFromStartM: 120000, name: 'Nhlangano'),
  ],
  fareRules: [
    FareRule(id: 1, stopAId: 1, stopBId: 2, amountCents: 2500, effectiveFrom: DateTime.utc(2026, 1, 1)),
    FareRule(id: 2, stopAId: 1, stopBId: 3, amountCents: 10000, effectiveFrom: DateTime.utc(2026, 1, 1)),
    FareRule(id: 3, stopAId: 2, stopBId: 3, amountCents: 7500, effectiveFrom: DateTime.utc(2026, 1, 1)),
  ],
  seats: const [Seat(id: 11, seatNumber: 1, blocked: false), Seat(id: 12, seatNumber: 2, blocked: false)],
);

class FakeServer {
  bool offline = false;
  int unauthorizedAfter = -1;
  final Map<String, Map<String, dynamic>> tickets = {}; // by clientTicketId
  final List<String> calls = [];
  final Set<String> refuse = {};
  int nextId = 100;

  Map<String, dynamic> _ticketJson(String cid) {
    final t = tickets[cid]!;
    return {...t, 'paidCents': t['paidCents'] ?? 0, 'ticketNo': 'TK${t['id']}', 'status': t['status'] ?? 'issued'};
  }

  Future<http.Response> handle(http.Request r) async {
    if (offline) throw const SocketException('offline');
    calls.add('${r.method} ${r.url.path}');
    if (unauthorizedAfter == 0) return http.Response(jsonEncode({'error': 'BAD_TOKEN', 'message': 'Session expired'}), 401);
    final body = r.body.isEmpty ? <String, dynamic>{} : jsonDecode(r.body) as Map<String, dynamic>;
    Map<String, dynamic>? byId(int id) {
      for (final t in tickets.values) {
        if (t['id'] == id) return t;
      }
      return null;
    }

    final path = r.url.path;
    if (path == '/trips/7/tickets') {
      final cid = body['clientTicketId'] as String;
      if (refuse.contains('ticket')) return http.Response(jsonEncode({'error': 'SEAT_TAKEN', 'message': 'Seat is already taken'}), 409);
      final isNew = !tickets.containsKey(cid);
      if (isNew) {
        tickets[cid] = {
          'id': nextId++,
          'seatId': body['seatId'],
          'seatNumber': body['seatId'] == null ? null : body['seatId'] - 10,
          'boardStopId': body['boardStopId'],
          'alightStopId': body['alightStopId'],
          'passengerName': body['passengerName'],
          'fareCents': (body['boardStopId'] == 1 && body['alightStopId'] == 2) ? 2500 : 10000,
        };
      }
      return http.Response(jsonEncode(_ticketJson(cid)), isNew ? 201 : 200);
    }
    final pay = RegExp(r'^/tickets/(\d+)/payments$').firstMatch(path);
    if (pay != null) {
      final t = byId(int.parse(pay.group(1)!))!;
      t['paidCents'] = t['fareCents'];
      return http.Response(jsonEncode({'ticket': t}), 201);
    }
    final alight = RegExp(r'^/tickets/(\d+)/alight$').firstMatch(path);
    if (alight != null) {
      byId(int.parse(alight.group(1)!))!['status'] = 'completed';
      return http.Response(jsonEncode({}), 200);
    }
    if (path == '/trips/7/dashboard') {
      return http.Response(jsonEncode({'tickets': tickets.keys.map(_ticketJson).toList()}), 200);
    }
    if (path == '/trips/7/alerts') return http.Response(jsonEncode({'alerts': []}), 200);
    if (path == '/trips/7/locations') return http.Response(jsonEncode({'stored': 1, 'received': 1}), 201);
    if (path == '/trips/7/complete') return http.Response(jsonEncode({}), 200);
    if (path == '/setup-options') return http.Response(jsonEncode({'buses': [], 'routes': [], 'activeTripId': null}), 200);
    return http.Response(jsonEncode({'error': 'NOT_FOUND', 'message': 'No such endpoint'}), 404);
  }
}

Future<(ConductorStore, FakeServer, MemoryPersistence)> setup() async {
  final server = FakeServer();
  final persistence = MemoryPersistence()
    ..state = StoredState(token: 'tok', user: const User(id: 1, role: 'conductor', fullName: 'Con'), trip: TripState(pack: pack));
  final store = ConductorStore(
    baseUrl: 'http://test',
    httpClient: MockClient(server.handle),
    persistence: persistence,
    now: () => DateTime.utc(2026, 12, 2),
  );
  await store.restore();
  while (store.syncing) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  server.calls.clear();
  return (store, server, persistence);
}

Future<void> settle(ConductorStore s) async {
  await Future<void>.delayed(Duration.zero);
  while (s.syncing) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
}

void main() {
  test('offline: tickets are priced on the phone, queued and saved', () async {
    final (store, server, persistence) = await setup();
    server.offline = true;

    final t = store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 3, name: ' Thandi ');
    expect(t.fareCents, 10000);
    expect(t.name, 'Thandi');
    expect(store.pending, 1);

    final c = store.collectCash(t, 20000);
    expect(c.changeCents, 10000);
    expect(t.paidCents, 10000);
    expect(store.pending, 2);

    await Future<void>.delayed(Duration.zero);
    expect(persistence.state.trip!.queue.length, 2);
    expect(server.calls, isEmpty);
  });

  test('offline: seat clashes and standing limits are refused locally', () async {
    final (store, server, _) = await setup();
    server.offline = true;
    store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 2);

    expect(() => store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 3), throwsA(isA<ActionException>()));
    store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 2, alightStopId: 3); // adjacent range is fine

    store.addTicket(boardStopId: 1, alightStopId: 3);
    expect(() => store.addTicket(boardStopId: 1, alightStopId: 3), throwsA(isA<ActionException>().having((e) => e.message, 'message', contains('standing'))));
    expect(() => store.addTicket(seatId: 12, seatNumber: 2, boardStopId: 3, alightStopId: 1), throwsA(isA<ActionException>()));
  });

  test('reconnect: queue drains in order and server ids replace local ones', () async {
    final (store, server, persistence) = await setup();
    server.offline = true;
    final t = store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 3);
    store.collectCash(t, 10000);
    store.markAlighted(t);
    expect(store.pending, 3);

    await settle(store);
    server.offline = false;
    await store.sync();

    expect(store.pending, 0);
    expect(server.calls.where((c) => c.contains('/tickets')).toList(), ['POST /trips/7/tickets', 'POST /tickets/100/payments', 'POST /tickets/100/alight']);
    final synced = store.trip!.tickets.single;
    expect(synced.id, 100);
    expect(synced.ticketNo, 'TK100');
    expect(synced.paidCents, 10000);
    expect(synced.status, 'completed');
    expect(persistence.state.trip!.queue, isEmpty);
  });

  test('retrying the same ticket does not create a duplicate (same client id)', () async {
    final (store, server, _) = await setup();
    server.offline = true;
    store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 2);
    final cid = store.trip!.queue.single.body!['clientTicketId'];

    await settle(store);
    server.offline = false;
    await store.sync();
    // The same request replayed (e.g. response lost) hits the server's idempotency.
    await server.handle(http.Request('POST', Uri.parse('http://test/trips/7/tickets'))
      ..body = jsonEncode({'seatId': 11, 'boardStopId': 1, 'alightStopId': 2, 'clientTicketId': cid}));
    expect(server.tickets.length, 1);
  });

  test('a refused ticket is reported, its dependent payment is dropped, and the queue keeps moving', () async {
    final (store, server, _) = await setup();
    server.offline = true;
    final bad = store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 2);
    store.collectCash(bad, 2500);
    await settle(store);
    server.offline = false;
    server.refuse.add('ticket');
    await store.sync();

    expect(store.pending, 0);
    expect(store.trip!.rejected.length, 2);
    expect(store.trip!.rejected.first, contains('Seat 1 Mbabane to Manzini: Seat is already taken'));
    expect(store.trip!.rejected.last, contains('payment'));
  });

  test('expired session keeps the saved work and asks for sign-in', () async {
    final (store, server, persistence) = await setup();
    server.offline = true;
    store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 2);
    await settle(store);
    server.offline = false;
    server.unauthorizedAfter = 0;
    await store.sync();

    expect(store.token, isNull);
    expect(store.pending, 1);
    expect(persistence.state.token, isNull);
    expect(persistence.state.trip!.queue.length, 1);
  });

  test('a restart resumes with the queue intact and syncs it', () async {
    final (store, server, persistence) = await setup();
    server.offline = true;
    store.addTicket(seatId: 12, seatNumber: 2, boardStopId: 1, alightStopId: 3);
    await Future<void>.delayed(Duration.zero);

    final server2 = FakeServer();
    final reopened = ConductorStore(baseUrl: 'http://test', httpClient: MockClient(server2.handle), persistence: persistence);
    await reopened.restore();
    await Future<void>.delayed(const Duration(milliseconds: 50));

    expect(reopened.pending, 0);
    expect(server2.tickets.length, 1);
  });

  test('closing a trip is blocked while entries are unsynced', () async {
    final (store, server, _) = await setup();
    server.offline = true;
    store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 2);
    await expectLater(store.completeTrip(), throwsA(isA<ActionException>().having((e) => e.message, 'message', contains('not synced'))));
    expect(store.trip, isNotNull);

    await settle(store);
    server.offline = false;
    await store.completeTrip();
    expect(store.trip, isNull);
    expect(server.calls, contains('POST /trips/7/complete'));
  });

  test('a paid ticket cannot be cancelled; unpaid can', () async {
    final (store, server, _) = await setup();
    server.offline = true;
    final paid = store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 2);
    store.collectCash(paid, 2500);
    expect(() => store.cancelTicket(paid), throwsA(isA<ActionException>()));
    final unpaid = store.addTicket(seatId: 12, seatNumber: 2, boardStopId: 1, alightStopId: 2);
    store.cancelTicket(unpaid);
    expect(unpaid.status, 'cancelled');
  });

  test('GPS points are throttled to one per 20 seconds and uploaded in a batch', () async {
    final (store, server, _) = await setup();
    final t0 = DateTime.utc(2026, 12, 2, 10);
    store.recordLocation(GpsPoint(recordedAt: t0, latitude: -26.3, longitude: 31.1, speedKmh: 40));
    store.recordLocation(GpsPoint(recordedAt: t0.add(const Duration(seconds: 5)), latitude: -26.3, longitude: 31.1));
    store.recordLocation(GpsPoint(recordedAt: t0.add(const Duration(seconds: 25)), latitude: -26.31, longitude: 31.1));
    expect(store.trip!.gps.length, 2);

    await store.sync();
    expect(store.trip!.gps, isEmpty);
    expect(server.calls, contains('POST /trips/7/locations'));
  });
}
