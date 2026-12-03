import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:iticket_conductor/models.dart';
import 'package:iticket_conductor/persistence.dart';
import 'package:iticket_conductor/store.dart';
import 'package:iticket_conductor/ui/check_ticket_screen.dart';
import 'package:iticket_conductor/ui/payments_screen.dart';
import 'package:iticket_conductor/ui/scan_screen.dart';

final pack = TripPack(
  tripId: 7,
  direction: 'outbound',
  registration: 'BUS 9',
  standingCapacity: 0,
  stops: const [],
  fareRules: const [],
  seats: const [],
);

Map<String, dynamic> paymentsJson() => {
      'payments': [
        {'ticketNo': 'TK00000007', 'seatNumber': 3, 'method': 'cash', 'amountCents': 2500, 'tenderedCents': 5000, 'changeCents': 2500, 'createdAt': '2026-12-03T08:15:00.000Z'},
        {'ticketNo': 'TK00000008', 'seatNumber': null, 'method': 'mobile_money', 'amountCents': 7500, 'tenderedCents': 7500, 'changeCents': 0, 'createdAt': '2026-12-03T08:40:00.000Z'},
      ],
      'totals': {
        'count': 2,
        'amountCents': 10000,
        'tenderedCents': 12500,
        'changeGivenCents': 2500,
        'byMethod': {
          'cash': {'count': 1, 'amountCents': 2500},
          'mobile_money': {'count': 1, 'amountCents': 7500},
        },
      },
    };

http.Response reply(http.Request r) {
  if (r.url.path == '/trips/7/payments') return http.Response(jsonEncode(paymentsJson()), 200);
  if (r.url.path == '/trips/7/dashboard') return http.Response(jsonEncode({'tickets': []}), 200);
  if (r.url.path == '/trips/7/alerts') return http.Response(jsonEncode({'alerts': []}), 200);
  if (r.url.path == '/tickets/verify/TK00000042') {
    return http.Response(
        jsonEncode({
          'ticket': {'ticketNo': 'TK00000042', 'seatNumber': 3, 'boardStop': 'Mbabane', 'alightStop': 'Manzini', 'fareCents': 2500, 'paidCents': 2500},
          'registration': 'BUS 9',
          'valid': true,
          'reason': null,
        }),
        200);
  }
  return http.Response(jsonEncode({'error': 'NOT_FOUND', 'message': 'nope'}), 404);
}

class Flip {
  bool offline = false;
}

Future<(ConductorStore, MemoryPersistence, Flip)> make() async {
  final flip = Flip();
  final persistence = MemoryPersistence()
    ..state = StoredState(token: 'tok', user: const User(id: 1, role: 'conductor', fullName: 'Con'), trip: TripState(pack: pack));
  final store = ConductorStore(
    baseUrl: 'http://test',
    httpClient: MockClient((r) async {
      if (flip.offline) throw const SocketException('offline');
      return reply(r);
    }),
    persistence: persistence,
    now: () => DateTime.utc(2026, 12, 3, 9),
  );
  await store.restore();
  while (store.syncing) {
    await Future<void>.delayed(const Duration(milliseconds: 5));
  }
  return (store, persistence, flip);
}

void main() {
  test('only real ticket numbers are accepted from the camera', () {
    for (final ok in ['TK00000001', 'TK12345678']) {
      expect(ticketNumber.hasMatch(ok), isTrue, reason: ok);
    }
    for (final bad in ['', 'tk00000001', 'TK1234567', 'TK123456789', 'https://example.com', 'TK0000000A']) {
      expect(ticketNumber.hasMatch(bad), isFalse, reason: bad);
    }
  });

  test('payment history parses, is saved on the phone and survives a restart', () async {
    final (store, persistence, _) = await make();
    // sync() on restore already pulled the history from the server
    final h = store.trip!.payments!;
    expect([h.rows.length, h.amountCents, h.changeGivenCents, h.byMethod['mobile_money']], [2, 10000, 2500, 7500]);
    expect(h.rows[1].seatNumber, isNull);
    expect(persistence.state.trip!.payments!.rows.length, 2);

    final reopened = ConductorStore(baseUrl: 'http://test', httpClient: MockClient((_) async => throw const SocketException('offline')), persistence: persistence);
    await reopened.restore();
    expect(reopened.trip!.payments!.amountCents, 10000);
  });

  test('offline refresh keeps the last saved list and says so; pending payments are counted', () async {
    final (store, _, flip) = await make();
    // recorded after startup, so they stay queued instead of being synced away
    store.trip!.queue.addAll(const [PendingOp(type: 'payment', key: 'x'), PendingOp(type: 'alight', key: 'y')]);
    flip.offline = true;
    await expectLater(store.refreshPayments(), throwsA(isA<ActionException>().having((e) => e.message, 'message', contains('last saved list'))));
    expect(store.trip!.payments, isNotNull);
    expect(store.pendingPayments, 1);
  });

  testWidgets('payments screen shows totals by method, each payment, the pending note and the offline notice', (tester) async {
    late ConductorStore store;
    late Flip flip;
    await tester.runAsync(() async {
      final r = await make();
      store = r.$1;
      flip = r.$3;
      store.trip!.queue.add(const PendingOp(type: 'payment', key: 'x'));
    });
    flip.offline = true;
    store.online = false;
    await tester.pumpWidget(MaterialApp(home: PaymentsScreen(store: store)));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pumpAndSettle();

    expect(find.text('2 payments, E100.00'), findsOneWidget);
    expect(find.text('Cash: E25.00'), findsOneWidget);
    expect(find.text('Mobile money: E75.00'), findsOneWidget);
    expect(find.text('Change given: E25.00'), findsOneWidget);
    expect(find.textContaining('TK00000007  |  Seat 3'), findsOneWidget);
    expect(find.textContaining('TK00000008  |  Standing'), findsOneWidget);
    expect(find.text('E75.00'), findsOneWidget);
    expect(find.textContaining('1 payment(s) recorded on this phone are not synced yet'), findsOneWidget);
    expect(find.textContaining('No connection: showing the list as of'), findsOneWidget);
  });

  testWidgets('Scan QR code: a scanned ticket number fills the field and is checked', (tester) async {
    late ConductorStore store;
    await tester.runAsync(() async => store = (await make()).$1);
    var asked = 0;
    await tester.pumpWidget(MaterialApp(home: CheckTicketScreen(store: store, scan: (_) async {
      asked++;
      return 'TK00000042';
    })));
    await tester.tap(find.text('Scan QR code'));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pumpAndSettle();

    expect(asked, 1);
    expect(find.text('Valid ticket'), findsOneWidget);
    expect(find.text('Seat 3'), findsOneWidget);
    expect(find.text('Mbabane to Manzini'), findsOneWidget);
    expect(find.text('00000042'), findsOneWidget);
  });

  testWidgets('Scan QR code: backing out of the camera changes nothing', (tester) async {
    late ConductorStore store;
    await tester.runAsync(() async => store = (await make()).$1);
    await tester.pumpWidget(MaterialApp(home: CheckTicketScreen(store: store, scan: (_) async => null)));
    await tester.tap(find.text('Scan QR code'));
    await tester.pumpAndSettle();
    expect(find.text('Valid ticket'), findsNothing);
    expect(find.text('Check'), findsOneWidget);
  });
}
