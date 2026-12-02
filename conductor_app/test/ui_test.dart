import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:iticket_conductor/fare.dart';
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';
import 'package:iticket_conductor/ui/app.dart';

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
    FareRule(id: 1, stopAId: 1, stopBId: 2, amountCents: 2500, effectiveFrom: DateTime.utc(2020, 1, 1)),
    FareRule(id: 2, stopAId: 1, stopBId: 3, amountCents: 10000, effectiveFrom: DateTime.utc(2020, 1, 1)),
  ],
  seats: const [Seat(id: 11, seatNumber: 1, blocked: false), Seat(id: 12, seatNumber: 2, blocked: true)],
);

// Every request fails as if there were no signal, so these tests exercise the offline path.
ConductorStore offlineStore(StoredState state) {
  final persistence = MemoryPersistence()..state = state;
  return ConductorStore(
    baseUrl: 'http://test',
    httpClient: MockClient((_) async => throw const SocketException('offline')),
    persistence: persistence,
  );
}

Future<void> pick(WidgetTester tester, int dropdownIndex, String label) async {
  await tester.tap(find.byType(DropdownButtonFormField<int>).at(dropdownIndex));
  await tester.pumpAndSettle();
  await tester.tap(find.text(label).last);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('signed-out app shows the sign-in form and any work saved on the phone', (tester) async {
    final trip = TripState(pack: pack, queue: [const PendingOp(type: 'alight', key: 'x')]);
    final store = offlineStore(StoredState(trip: trip));
    await store.restore();
    await tester.pumpWidget(ConductorApp(store: store));

    expect(find.text('Sign in'), findsWidgets);
    expect(find.text('Email or phone'), findsOneWidget);
    expect(find.textContaining('1 entries are saved on this phone'), findsOneWidget);
  });

  testWidgets('offline: issue a ticket, see the fare, collect cash and see the change', (tester) async {
    final store = offlineStore(StoredState(token: 'tok', user: const User(id: 1, role: 'conductor', fullName: 'Con'), trip: TripState(pack: pack)));
    await store.restore();
    await tester.pumpWidget(ConductorApp(store: store));
    await tester.pumpAndSettle();

    expect(find.text('Bus TEST 001'), findsOneWidget);
    expect(find.text('Nobody on board yet.'), findsOneWidget);

    // Blocked seat 2 cannot be tapped; seat 1 opens the sheet.
    await tester.tap(find.text('2'));
    await tester.pumpAndSettle();
    expect(find.text('Boarding at'), findsNothing);

    await tester.tap(find.text('1'));
    await tester.pumpAndSettle();
    expect(find.text('Seat 1'), findsOneWidget);
    await pick(tester, 0, 'Mbabane');
    await pick(tester, 1, 'Manzini');
    expect(find.text('E25.00'), findsOneWidget);

    await tester.tap(find.text('Issue ticket'));
    await tester.pumpAndSettle();

    expect(store.trip!.tickets.single.fareCents, 2500);
    expect(find.textContaining('Owing E25.00'), findsWidgets);
    expect(find.textContaining('not synced'), findsOneWidget);

    await tester.tap(find.text('Collect'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), '50');
    await tester.pump();
    expect(find.text('Change E25.00'), findsOneWidget);

    await tester.tap(find.text('Record payment'));
    await tester.pumpAndSettle();
    expect(find.textContaining('Paid'), findsWidgets);
    expect(store.trip!.tickets.single.paidCents, 2500);
    expect(store.pending, 2);
  });

  testWidgets('an underpayment cannot be recorded', (tester) async {
    final store = offlineStore(StoredState(token: 'tok', user: const User(id: 1, role: 'conductor', fullName: 'Con'), trip: TripState(pack: pack)));
    await store.restore();
    await tester.pumpWidget(ConductorApp(store: store));
    store.addTicket(seatId: 11, seatNumber: 1, boardStopId: 1, alightStopId: 3);
    await tester.pumpAndSettle();

    await tester.tap(find.text('Collect'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), '40');
    await tester.pump();

    expect(find.text('Amount is less than the fare'), findsOneWidget);
    final button = tester.widget<FilledButton>(find.widgetWithText(FilledButton, 'Record payment'));
    expect(button.onPressed, isNull);
  });
}
