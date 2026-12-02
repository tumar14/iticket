import 'package:flutter_test/flutter_test.dart';
import 'package:iticket_conductor/fare.dart';

// Same illustrative data as backend/test/fare.test.js. Not verified official fares.
const stops = [
  RouteStop(stopId: 1, sequence: 1, distanceFromStartM: 0, name: 'Mbabane'),
  RouteStop(stopId: 2, sequence: 2, distanceFromStartM: 35000, name: 'Manzini'),
  RouteStop(stopId: 3, sequence: 3, distanceFromStartM: 40000, name: 'Matsapha'),
  RouteStop(stopId: 4, sequence: 4, distanceFromStartM: 80000, name: 'Bhunya'),
  RouteStop(stopId: 5, sequence: 5, distanceFromStartM: 120000, name: 'Nhlangano'),
];
final rules = [
  FareRule(id: 10, stopAId: 1, stopBId: 2, amountCents: 2500, effectiveFrom: DateTime.utc(2026, 1, 1)),
  FareRule(id: 11, stopAId: 1, stopBId: 5, amountCents: 10000, effectiveFrom: DateTime.utc(2026, 1, 1), effectiveTo: DateTime.utc(2026, 6, 1)),
  FareRule(id: 12, stopAId: 1, stopBId: 5, amountCents: 11000, effectiveFrom: DateTime.utc(2026, 6, 1)),
  FareRule(id: 13, stopAId: 2, stopBId: 5, amountCents: 7500, effectiveFrom: DateTime.utc(2026, 1, 1)),
];
final at = DateTime.utc(2026, 12, 2);

FareQuote quote({String direction = 'outbound', int board = 1, int alight = 2, DateTime? when}) => quoteFare(
      stops: stops, direction: direction, fareRules: rules, boardStopId: board, alightStopId: alight, at: when ?? at);

void expectCode(void Function() fn, String code) {
  expect(fn, throwsA(isA<FareException>().having((e) => e.code, 'code', code)));
}

class Claim implements SeatClaim {
  Claim(this.seatId, this.boardPos, this.alightPos, this.status);
  @override
  final int? seatId;
  @override
  final int boardPos;
  @override
  final int alightPos;
  @override
  final String status;
}

void main() {
  test('quote uses the fare table, not distance', () {
    final q = quote(alight: 5);
    expect(q.amountCents, 11000);
    expect(q.fareRuleId, 12);
    expect(q.distanceM, 120000);
    expect([q.boardPos, q.alightPos], [0, 4]);
  });

  test('rule in force at the given time is chosen', () {
    expect(quote(alight: 5, when: DateTime.utc(2026, 3, 1)).amountCents, 10000);
  });

  test('inbound trip uses the same rule and reversed positions', () {
    final q = quote(direction: 'inbound', board: 5, alight: 2);
    expect(q.amountCents, 7500);
    expect([q.boardPos, q.alightPos], [0, 3]);
    expect(q.distanceM, 85000);
  });

  test('rejects same stop, unknown stop, wrong direction, missing fare, bad direction', () {
    expectCode(() => quote(alight: 1), 'SAME_STOP');
    expectCode(() => quote(alight: 99), 'UNKNOWN_STOP');
    expectCode(() => quote(board: 5, alight: 2), 'WRONG_DIRECTION');
    expectCode(() => quote(alight: 3), 'NO_FARE_RULE');
    expectCode(() => quote(direction: 'sideways'), 'BAD_DIRECTION');
  });

  test('a seat is reusable once the earlier passenger alights', () {
    final claims = [Claim(5, 0, 1, 'issued')];
    expect(freeSeatIds(seatIds: [5, 6], tickets: claims, boardPos: 1, alightPos: 4), [5, 6]);
    expect(freeSeatIds(seatIds: [5, 6], tickets: claims, boardPos: 0, alightPos: 2), [6]);
  });

  test('cancelled tickets and standing passengers do not hold seats', () {
    final claims = [Claim(5, 0, 4, 'cancelled'), Claim(null, 0, 4, 'issued')];
    expect(freeSeatIds(seatIds: [5], tickets: claims, boardPos: 0, alightPos: 4), [5]);
  });

  test('change is computed in whole cents and underpayment is refused', () {
    final c = computeChange(dueCents: 7500, tenderedCents: 10000);
    expect([c.amountCents, c.tenderedCents, c.changeCents], [7500, 10000, 2500]);
    expectCode(() => computeChange(dueCents: 7500, tenderedCents: 5000), 'UNDERPAID');
    expectCode(() => computeChange(dueCents: 0, tenderedCents: 100), 'BAD_AMOUNT');
  });

  test('money formats cents as emalangeni', () {
    expect(money(2500), 'E25.00');
    expect(money(5), 'E0.05');
  });
}
