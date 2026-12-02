import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';

// Runs the real store against a real backend, so JSON shapes and idempotency are checked end to end.
//   LIVE_API_BASE=http://localhost:3100 LIVE_LOGIN=conductor@example.test LIVE_PASSWORD_FILE=<path to a file holding the password> flutter test test/live_server_test.dart
// The account needs a bus and a route with at least two stops and a fare between the first two. Skipped when LIVE_API_BASE is unset.
final base = Platform.environment['LIVE_API_BASE'];

class SwitchableClient extends http.BaseClient {
  SwitchableClient(this.inner);
  final http.Client inner;
  bool offline = false;
  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) {
    if (offline) throw const SocketException('offline');
    return inner.send(request);
  }
}

void main() {
  test('offline work syncs to a real server exactly once, then the trip closes', () async {
    HttpOverrides.global = null;
    final password = File(Platform.environment['LIVE_PASSWORD_FILE']!).readAsStringSync().trim();
    final client = SwitchableClient(http.Client());
    final persistence = MemoryPersistence();
    final store = ConductorStore(baseUrl: base!, httpClient: client, persistence: persistence);

    await store.login(Platform.environment['LIVE_LOGIN']!, password);
    expect(store.token, isNotNull);
    if (store.trip == null) {
      final o = store.options!;
      await store.startTrip(busId: o.buses.first.id, routeId: o.routes.first.id, direction: 'outbound');
    }
    final pack = store.trip!.pack;
    expect(pack.stops.length, greaterThanOrEqualTo(2));
    final seat = pack.seats.firstWhere((s) => !s.blocked);

    client.offline = true;
    final t = store.addTicket(seatId: seat.id, seatNumber: seat.seatNumber, boardStopId: pack.stops[0].stopId, alightStopId: pack.stops[1].stopId, name: 'Live Test');
    final fare = t.fareCents;
    store.collectCash(t, fare + 5000);
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(store.pending, 2);

    client.offline = false;
    await store.sync();
    await store.sync();
    expect(store.pending, 0);
    final synced = store.trip!.tickets.firstWhere((x) => x.name == 'Live Test');
    expect(synced.ticketNo, startsWith('TK'));
    expect(synced.fareCents, fare);
    expect(synced.paidCents, fare);

    store.recordLocation(GpsPoint(recordedAt: DateTime.now().toUtc(), latitude: -26.3167, longitude: 31.1333, speedKmh: 30));
    await store.sync();
    expect(store.trip!.gps, isEmpty);

    store.markAlighted(synced);
    await store.sync();
    expect(store.trip!.tickets.firstWhere((x) => x.name == 'Live Test').status, 'completed');

    await store.completeTrip();
    expect(store.trip, isNull);
    await store.logout();
    expect(store.token, isNull);
  }, skip: base == null ? 'LIVE_API_BASE not set' : false);
}
