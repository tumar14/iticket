import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';
import 'package:iticket_conductor/ui/report_screen.dart';

final pack = TripPack(tripId: 7, direction: 'outbound', registration: 'BUS 9', standingCapacity: 0, stops: const [], fareRules: const [], seats: const []);
final now = DateTime.utc(2026, 12, 3, 9);

class Server {
  bool offline = false;
  final posts = <String, Map<String, dynamic>>{};
  int incidentStatus = 201;

  Future<http.Response> handle(http.Request r) async {
    if (offline) throw const SocketException('offline');
    final body = r.body.isEmpty ? <String, dynamic>{} : jsonDecode(r.body) as Map<String, dynamic>;
    switch ((r.method, r.url.path)) {
      case ('POST', '/trips/7/incidents'):
        if (incidentStatus != 201) return http.Response(jsonEncode({'error': 'BAD_INPUT', 'message': 'description: is required'}), incidentStatus);
        posts['incident:${body['clientIncidentId']}'] = body;
        return http.Response(jsonEncode({'id': 1}), 201);
      case ('POST', '/trips/7/found-items'):
        posts['found:${body['clientItemId']}'] = body;
        return http.Response(jsonEncode({'id': 2}), 201);
      case ('GET', '/trips/7/dashboard'):
        return http.Response(jsonEncode({'tickets': []}), 200);
      case ('GET', '/trips/7/alerts'):
        return http.Response(jsonEncode({'alerts': []}), 200);
      case ('GET', '/trips/7/payments'):
        return http.Response(jsonEncode({'payments': [], 'totals': {'count': 0, 'amountCents': 0, 'tenderedCents': 0, 'changeGivenCents': 0, 'byMethod': {}}}), 200);
    }
    return http.Response(jsonEncode({'error': 'NOT_FOUND', 'message': 'nope'}), 404);
  }
}

// Starts offline so reports stay queued, as they would on a bus without signal.
Future<(ConductorStore, Server)> make() async {
  final server = Server()..offline = true;
  final persistence = MemoryPersistence()..state = StoredState(token: 'tok', user: const User(id: 1, role: 'conductor', fullName: 'Con'), trip: TripState(pack: pack));
  final store = ConductorStore(baseUrl: 'http://test', httpClient: MockClient(server.handle), persistence: persistence, now: () => now);
  await store.restore();
  while (store.syncing) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  return (store, server);
}

Future<void> drain(ConductorStore s) async {
  await Future<void>.delayed(Duration.zero);
  while (s.syncing) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
}

void main() {
  test('an incident is saved on the phone first, with the position only when it is fresh', () async {
    final (store, _) = await make();
    store.recordLocation(GpsPoint(recordedAt: now.subtract(const Duration(minutes: 2)), latitude: -26.5, longitude: 31.3));
    store.reportIncident(kind: 'breakdown', description: '  Flat tyre  ');
    final op = store.trip!.queue.single;
    expect(op.type, 'incident');
    expect(op.body, containsPair('kind', 'breakdown'));
    expect(op.body, containsPair('description', 'Flat tyre'));
    expect(op.body, containsPair('latitude', -26.5));
    expect(op.body!['clientIncidentId'], op.key);
    expect(store.pendingReports, 1);

    store.reportIncident(kind: 'accident', description: 'x', includePosition: false);
    expect(store.trip!.queue.last.body!.containsKey('latitude'), isFalse);

    store.recordLocation(GpsPoint(recordedAt: now.subtract(const Duration(minutes: 40)), latitude: -26.9, longitude: 31.9));
    store.reportIncident(kind: 'other', description: 'stale position');
    expect(store.trip!.queue.last.body!.containsKey('latitude'), isFalse, reason: 'a 40 minute old position is not sent as the current one');
  });

  test('empty reports are refused', () async {
    final (store, _) = await make();
    expect(() => store.reportIncident(kind: 'other', description: '   '), throwsA(isA<ActionException>()));
    expect(() => store.logFoundItem(description: ''), throwsA(isA<ActionException>()));
    expect(store.pendingReports, 0);
  });

  test('queued reports are sent once the connection returns and the queue empties', () async {
    final (store, server) = await make();
    store.reportIncident(kind: 'security', description: 'Passenger shouting', includePosition: false);
    store.logFoundItem(description: 'Black umbrella', seatNumber: 4);
    store.logFoundItem(description: 'Water bottle');
    await drain(store);
    expect(store.pendingReports, 3, reason: 'still offline');

    server.offline = false;
    await store.sync();
    expect(store.pendingReports, 0);
    expect(server.posts.length, 3);
    final found = server.posts.entries.where((e) => e.key.startsWith('found:')).map((e) => e.value).toList();
    expect(found.map((b) => b['itemDescription']), ['Black umbrella', 'Water bottle']);
    expect(found.first['seatNumber'], 4);
    expect(found.last.containsKey('seatNumber'), isFalse);
  });

  test('a report the server refuses is listed for the conductor and does not block the queue', () async {
    final (store, server) = await make();
    store.reportIncident(kind: 'other', description: 'something', includePosition: false);
    store.logFoundItem(description: 'Hat');
    server.offline = false;
    server.incidentStatus = 400;
    await store.sync();
    expect(store.pendingReports, 0);
    expect(store.trip!.rejected.single, 'Incident report: description: is required');
    expect(server.posts.keys.single, startsWith('found:'));
  });

  testWidgets('report screen: pick a kind, describe it, and it is saved on the phone', (tester) async {
    late ConductorStore store;
    await tester.runAsync(() async => store = (await make()).$1);
    await tester.pumpWidget(MaterialApp(home: ReportScreen(store: store)));

    await tester.tap(find.text('Send report'));
    await tester.pump();
    expect(store.pendingReports, 0, reason: 'empty details are refused');
    expect(find.text('Please describe what happened'), findsOneWidget);

    await tester.tap(find.byType(DropdownButtonFormField<String>));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Accident').last);
    await tester.pumpAndSettle();
    await tester.enterText(find.widgetWithText(TextField, 'Details'), 'Minor collision at the rank');
    await tester.tap(find.text('Send report'));
    await tester.pumpAndSettle();

    expect(store.pendingReports, 1);
    expect(store.trip!.queue.single.body, containsPair('kind', 'accident'));
    expect(store.trip!.queue.single.body, containsPair('description', 'Minor collision at the rank'));
  });

  testWidgets('report screen: found item with a seat number', (tester) async {
    late ConductorStore store;
    await tester.runAsync(() async => store = (await make()).$1);
    await tester.pumpWidget(MaterialApp(home: ReportScreen(store: store)));
    await tester.tap(find.text('Found item'));
    await tester.pumpAndSettle();
    await tester.enterText(find.widgetWithText(TextField, 'What was found?'), 'Red scarf');
    await tester.enterText(find.widgetWithText(TextField, 'Seat number (optional)'), '12');
    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();
    expect(store.trip!.queue.single.type, 'found');
    expect(store.trip!.queue.single.body, containsPair('itemDescription', 'Red scarf'));
    expect(store.trip!.queue.single.body, containsPair('seatNumber', 12));
  });
}
