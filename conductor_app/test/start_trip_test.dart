import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:iticket_conductor/fare.dart';
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';
import 'package:iticket_conductor/ui/app.dart';

final pack = TripPack(
  tripId: 7,
  direction: 'outbound',
  registration: 'BUS 1',
  standingCapacity: 0,
  stops: const [
    RouteStop(stopId: 1, sequence: 1, distanceFromStartM: 0, name: 'Mbabane'),
    RouteStop(stopId: 2, sequence: 2, distanceFromStartM: 35000, name: 'Manzini'),
  ],
  fareRules: const [],
  seats: const [Seat(id: 11, seatNumber: 1, blocked: false)],
);

void main() {
  test('options parse the usual driver per bus and tolerate an older server without drivers', () {
    final o = SetupOptions.fromJson({
      'buses': [
        {'id': 1, 'registration': 'BUS 1', 'driverId': 20},
        {'id': 2, 'registration': 'BUS 2', 'driverId': null},
      ],
      'routes': [
        {'id': 5, 'name': 'R'}
      ],
      'drivers': [
        {'id': 20, 'fullName': 'Driver One'}
      ],
      'activeTripId': null,
    });
    expect([o.buses[0].defaultDriverId, o.buses[1].defaultDriverId, o.drivers.single.label], [20, null, 'Driver One']);

    final old = SetupOptions.fromJson({'buses': [], 'routes': []});
    expect(old.drivers, isEmpty);
  });

  testWidgets('choosing a bus pre-selects its driver, and the trip starts with that driver', (tester) async {
    final posts = <Map<String, dynamic>>[];
    final client = MockClient((http.Request r) async {
      if (r.method == 'POST' && r.url.path == '/trips') {
        posts.add(jsonDecode(r.body) as Map<String, dynamic>);
        return http.Response(jsonEncode({'id': 7}), 201);
      }
      if (r.url.path == '/trips/7/pack') return http.Response(jsonEncode(pack.toJson()), 200);
      if (r.url.path == '/trips/7/dashboard') return http.Response(jsonEncode({'tickets': []}), 200);
      return http.Response(jsonEncode({'error': 'NOT_FOUND', 'message': 'nope'}), 404);
    });
    final persistence = MemoryPersistence()..state = const StoredState(token: 'tok', user: User(id: 1, role: 'conductor', fullName: 'Con'));
    final store = ConductorStore(baseUrl: 'http://test', httpClient: client, persistence: persistence);
    await tester.runAsync(store.restore);
    store.options = const SetupOptions(
      buses: [NamedItem(1, 'BUS 1', defaultDriverId: 20, standbyDriverId: 21), NamedItem(2, 'BUS 2')],
      routes: [NamedItem(5, 'Mbabane - Manzini')],
      drivers: [NamedItem(20, 'Driver One'), NamedItem(21, 'Driver Two')],
    );
    await tester.pumpWidget(ConductorApp(store: store));
    await tester.pumpAndSettle();

    Future<void> pick(int index, String label) async {
      await tester.tap(find.byType(DropdownButtonFormField<int>).at(index));
      await tester.pumpAndSettle();
      await tester.tap(find.text(label).last);
      await tester.pumpAndSettle();
    }

    await pick(0, 'BUS 1');
    expect(find.text('Driver One (main driver)'), findsOneWidget);

    await pick(0, 'BUS 2');
    expect(find.text('Driver One (main driver)'), findsNothing);
    await pick(0, 'BUS 1');
    expect(find.text('Driver One (main driver)'), findsOneWidget);

    await tester.tap(find.byType(DropdownButtonFormField<int?>));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Driver Two (standby driver)').last);
    await tester.pumpAndSettle();
    await pick(1, 'Mbabane - Manzini');

    await tester.tap(find.text('Start trip'));
    await tester.pumpAndSettle();
    expect(posts.single, {'busId': 1, 'routeId': 5, 'direction': 'outbound', 'driverId': 21});
  });
}
