import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:iticket_conductor/fare.dart';
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';
import 'package:iticket_conductor/ui/check_ticket_screen.dart';

// Illustrative test data only, not official fares.
final pack = TripPack(
  tripId: 7,
  direction: 'outbound',
  registration: 'TEST 001',
  standingCapacity: 0,
  stops: const [
    RouteStop(stopId: 1, sequence: 1, distanceFromStartM: 0, name: 'Mbabane'),
    RouteStop(stopId: 2, sequence: 2, distanceFromStartM: 35000, name: 'Manzini'),
  ],
  fareRules: const [],
  seats: const [Seat(id: 11, seatNumber: 1, blocked: false)],
);

Ticket synced({String no = 'TK00000007', String status = 'issued', int paid = 0}) => Ticket(
      key: 's7',
      id: 7,
      ticketNo: no,
      seatId: 11,
      seatNumber: 1,
      boardStopId: 1,
      alightStopId: 2,
      boardPos: 0,
      alightPos: 1,
      fareCents: 2500,
      paidCents: paid,
      status: status,
    );

http.Response serverReply(http.Request r) {
  if (r.url.path == '/tickets/verify/TK00000042') {
    return http.Response(
        jsonEncode({
          'ticket': {'ticketNo': 'TK00000042', 'seatNumber': 3, 'boardStop': 'Mbabane', 'alightStop': 'Manzini', 'fareCents': 2500, 'paidCents': 0},
          'registration': 'BUS 9',
          'valid': true,
          'reason': null,
        }),
        200);
  }
  if (r.url.path == '/tickets/verify/TK00000043') {
    return http.Response(
        jsonEncode({
          'ticket': {'ticketNo': 'TK00000043', 'seatNumber': null, 'boardStop': 'Mbabane', 'alightStop': 'Manzini', 'fareCents': 2500, 'paidCents': 2500},
          'registration': 'BUS 9',
          'valid': false,
          'reason': 'TRIP_ENDED',
        }),
        200);
  }
  return http.Response(jsonEncode({'error': 'TICKET_NOT_FOUND', 'message': 'No such ticket'}), 404);
}

Future<ConductorStore> storeWith(http.Client client, List<Ticket> tickets) async {
  final persistence = MemoryPersistence()
    ..state = StoredState(token: 'tok', user: const User(id: 1, role: 'conductor', fullName: 'Con'), trip: TripState(pack: pack, tickets: tickets));
  final store = ConductorStore(baseUrl: 'http://test', httpClient: client, persistence: persistence);
  await store.restore();
  while (store.syncing) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  return store;
}

MockClient online() => MockClient((r) async => serverReply(r));
MockClient offline() => MockClient((_) async => throw const SocketException('offline'));

void main() {
  test('online: the server answer is used, including invalid reasons', () async {
    final store = await storeWith(online(), []);

    final ok = await store.checkTicket(' tk00000042 ');
    expect([ok.valid, ok.paid, ok.fromPhone, ok.registration, ok.seatNumber], [true, false, false, 'BUS 9', 3]);
    expect(ok.dueCents, 2500);

    final ended = await store.checkTicket('TK00000043');
    expect([ended.valid, ended.reason, ended.paid, ended.seatNumber], [false, 'TRIP_ENDED', true, null]);
  });

  test('bad numbers are refused before any request; unknown tickets say so', () async {
    var requests = 0;
    final store = await storeWith(MockClient((r) async {
      requests++;
      return serverReply(r);
    }), []);
    requests = 0;
    for (final bad in ['', 'TK123', 'XX00000042', 'TK0000004a', "TK00000042' OR 1=1"]) {
      await expectLater(store.checkTicket(bad), throwsA(isA<ActionException>()));
    }
    expect(requests, 0);
    await expectLater(store.checkTicket('TK99999999'), throwsA(isA<ActionException>().having((e) => e.message, 'message', contains('No such ticket'))));
  });

  test('offline: falls back to this phone\'s copy and says so', () async {
    final store = await storeWith(offline(), [synced(paid: 2500), synced(no: 'TK00000008', status: 'cancelled'), synced(no: 'TK00000009', status: 'completed')]);

    final a = await store.checkTicket('TK00000007');
    expect([a.fromPhone, a.valid, a.paid, a.boardStop, a.alightStop], [true, true, true, 'Mbabane', 'Manzini']);
    expect((await store.checkTicket('TK00000008')).reason, 'CANCELLED');
    expect((await store.checkTicket('TK00000009')).reason, 'ALREADY_ALIGHTED');
    await expectLater(store.checkTicket('TK00000050'), throwsA(isA<ActionException>().having((e) => e.message, 'message', contains('not saved on this phone'))));
  });

  testWidgets('screen: enter digits, see a valid result with seat, route and amount owing', (tester) async {
    final store = (await tester.runAsync(() => storeWith(online(), [])))!;
    await tester.pumpWidget(MaterialApp(home: Builder(builder: (c) => TextButton(onPressed: () => Navigator.of(c).push(MaterialPageRoute<void>(builder: (_) => _screen(store))), child: const Text('open')))));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    final button = find.widgetWithText(FilledButton, 'Check');
    expect(tester.widget<FilledButton>(button).onPressed, isNull);
    await tester.enterText(find.byType(TextField), '0000004');
    await tester.pump();
    expect(tester.widget<FilledButton>(button).onPressed, isNull);
    await tester.enterText(find.byType(TextField), '00000042');
    await tester.pump();
    await tester.tap(button);
    await tester.pumpAndSettle();

    expect(find.text('Valid ticket'), findsOneWidget);
    expect(find.textContaining('Bus BUS 9'), findsOneWidget);
    expect(find.text('Seat 3'), findsOneWidget);
    expect(find.text('Mbabane to Manzini'), findsOneWidget);
    expect(find.textContaining('Owing ${money(2500)}'), findsOneWidget);
  });

  testWidgets('screen: an ended trip shows the reason; an unknown ticket shows an error; offline copy is flagged', (tester) async {
    Future<void> run(ConductorStore store, String digits) async {
      await tester.pumpWidget(MaterialApp(home: _screen(store)));
      await tester.enterText(find.byType(TextField), digits);
      await tester.pump();
      await tester.tap(find.widgetWithText(FilledButton, 'Check'));
      await tester.pumpAndSettle();
    }

    final on = (await tester.runAsync(() => storeWith(online(), [])))!;
    await run(on, '00000043');
    expect(find.text('The trip for this ticket has ended'), findsOneWidget);
    expect(find.text('Valid ticket'), findsNothing);

    await run(on, '99999999');
    expect(find.textContaining('No such ticket'), findsOneWidget);

    final off = (await tester.runAsync(() => storeWith(offline(), [synced()])))!;
    await run(off, '00000007');
    expect(find.text('Valid ticket'), findsOneWidget);
    expect(find.textContaining('may be out of date'), findsOneWidget);
  });
}

Widget _screen(ConductorStore store) => CheckTicketScreen(store: store);
