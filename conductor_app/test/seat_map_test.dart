import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/testing.dart';
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';
import 'package:iticket_conductor/ui/app.dart';

TripPack packWith(List<Seat> seats, {int columns = 4}) => TripPack(
      tripId: 7,
      direction: 'outbound',
      registration: 'BUS 1',
      standingCapacity: 0,
      layoutColumns: columns,
      stops: const [],
      fareRules: const [],
      seats: seats,
    );

Future<void> show(WidgetTester tester, TripPack pack) async {
  tester.view.physicalSize = const Size(800, 1600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final persistence = MemoryPersistence()..state = StoredState(token: 'tok', user: const User(id: 1, role: 'conductor', fullName: 'Con'), trip: TripState(pack: pack));
  final store = ConductorStore(baseUrl: 'http://test', httpClient: MockClient((_) async => throw const SocketException('offline')), persistence: persistence);
  await tester.runAsync(() async {
    await store.restore();
    while (store.syncing) {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
  });
  await tester.pumpWidget(ConductorApp(store: store));
  await tester.pumpAndSettle();
}

void main() {
  test('seat rows and columns survive a save and reload; old saved trips default to a plain list', () {
    final p = packWith(const [Seat(id: 1, seatNumber: 1, blocked: false, row: 1, col: 2)], columns: 5);
    final back = TripPack.fromJson(p.toJson());
    expect([back.layoutColumns, back.seats.single.row, back.seats.single.col], [5, 1, 2]);

    final old = TripPack.fromJson({
      'trip': {'id': 1, 'direction': 'outbound', 'registration': 'X', 'standingCapacity': 0},
      'stops': [],
      'fareRules': [],
      'seats': [
        {'id': 1, 'seatNumber': 1, 'blocked': false}
      ],
    });
    expect([old.layoutColumns, old.seats.single.row, old.seats.single.col], [4, null, null]);
  });

  testWidgets('a 2+1 bus is drawn with its aisle: two seats, a gap, one seat; next row starts at the left', (tester) async {
    await show(
      tester,
      packWith(const [
        Seat(id: 1, seatNumber: 1, blocked: false, row: 1, col: 1),
        Seat(id: 2, seatNumber: 2, blocked: false, row: 1, col: 2),
        Seat(id: 3, seatNumber: 3, blocked: false, row: 1, col: 4),
        Seat(id: 4, seatNumber: 4, blocked: false, row: 2, col: 1),
      ]),
    );
    final s1 = tester.getTopLeft(find.text('1'));
    final s2 = tester.getTopLeft(find.text('2'));
    final s3 = tester.getTopLeft(find.text('3'));
    final s4 = tester.getTopLeft(find.text('4'));

    expect(s1.dy, s2.dy);
    expect(s2.dy, s3.dy);
    final step = s2.dx - s1.dx;
    expect(s3.dx - s2.dx, closeTo(step * 2, 1.5), reason: 'the aisle column leaves one empty cell between seats 2 and 3');
    expect(s4.dx, s1.dx);
    expect(s4.dy, greaterThan(s1.dy));
  });

  testWidgets('a bus without a layout is drawn as a plain wrapped list', (tester) async {
    await show(
      tester,
      packWith(const [
        Seat(id: 1, seatNumber: 1, blocked: false),
        Seat(id: 2, seatNumber: 2, blocked: false),
        Seat(id: 3, seatNumber: 3, blocked: false),
      ]),
    );
    final s1 = tester.getTopLeft(find.text('1'));
    final s2 = tester.getTopLeft(find.text('2'));
    final s3 = tester.getTopLeft(find.text('3'));
    expect(s1.dy, s2.dy);
    expect(s2.dy, s3.dy);
    expect(s2.dx - s1.dx, closeTo(s3.dx - s2.dx, 0.5));
  });

  testWidgets('tapping a seat in the blueprint still opens the add-passenger sheet', (tester) async {
    await show(
      tester,
      packWith(const [
        Seat(id: 1, seatNumber: 1, blocked: false, row: 1, col: 1),
        Seat(id: 2, seatNumber: 2, blocked: true, row: 1, col: 2),
      ]),
    );
    await tester.tap(find.text('2'));
    await tester.pumpAndSettle();
    expect(find.text('Boarding at'), findsNothing, reason: 'blocked seat cannot be tapped');
    await tester.tap(find.text('1'));
    await tester.pumpAndSettle();
    expect(find.text('Seat 1'), findsOneWidget);
  });
}
