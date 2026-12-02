// Port of backend/src/fare.js. Keep behaviour identical; test/fare_test.dart mirrors backend/test/fare.test.js.

class FareException implements Exception {
  const FareException(this.code, this.message);
  final String code;
  final String message;
  @override
  String toString() => message;
}

class RouteStop {
  const RouteStop({required this.stopId, required this.sequence, required this.distanceFromStartM, required this.name});

  factory RouteStop.fromJson(Map<String, dynamic> j) => RouteStop(
        stopId: (j['stopId'] as num).toInt(),
        sequence: (j['sequence'] as num).toInt(),
        distanceFromStartM: (j['distanceFromStartM'] as num).toInt(),
        name: j['name'] as String,
      );

  final int stopId;
  final int sequence;
  final int distanceFromStartM;
  final String name;

  Map<String, dynamic> toJson() => {'stopId': stopId, 'sequence': sequence, 'distanceFromStartM': distanceFromStartM, 'name': name};
}

class FareRule {
  const FareRule({
    required this.id,
    required this.stopAId,
    required this.stopBId,
    required this.amountCents,
    required this.effectiveFrom,
    this.effectiveTo,
  });

  factory FareRule.fromJson(Map<String, dynamic> j) => FareRule(
        id: (j['id'] as num).toInt(),
        stopAId: (j['stopAId'] as num).toInt(),
        stopBId: (j['stopBId'] as num).toInt(),
        amountCents: (j['amountCents'] as num).toInt(),
        effectiveFrom: DateTime.parse(j['effectiveFrom'] as String),
        effectiveTo: j['effectiveTo'] == null ? null : DateTime.parse(j['effectiveTo'] as String),
      );

  final int id;
  final int stopAId;
  final int stopBId;
  final int amountCents;
  final DateTime effectiveFrom;
  final DateTime? effectiveTo;

  Map<String, dynamic> toJson() => {
        'id': id,
        'stopAId': stopAId,
        'stopBId': stopBId,
        'amountCents': amountCents,
        'effectiveFrom': effectiveFrom.toUtc().toIso8601String(),
        'effectiveTo': effectiveTo?.toUtc().toIso8601String(),
      };
}

class FareQuote {
  const FareQuote({required this.fareRuleId, required this.amountCents, required this.boardPos, required this.alightPos, required this.distanceM});
  final int fareRuleId;
  final int amountCents;
  final int boardPos;
  final int alightPos;
  final int distanceM;
}

abstract interface class SeatClaim {
  int? get seatId;
  int get boardPos;
  int get alightPos;
  String get status;
}

List<RouteStop> orderedStops(List<RouteStop> stops, String direction) {
  if (direction != 'outbound' && direction != 'inbound') {
    throw FareException('BAD_DIRECTION', 'Unknown direction: $direction');
  }
  final sorted = [...stops]..sort((a, b) => a.sequence.compareTo(b.sequence));
  return direction == 'outbound' ? sorted : sorted.reversed.toList();
}

// The fare comes from the rule table only. Distance is for display, never for pricing.
FareQuote quoteFare({
  required List<RouteStop> stops,
  required String direction,
  required List<FareRule> fareRules,
  required int boardStopId,
  required int alightStopId,
  required DateTime at,
}) {
  final ordered = orderedStops(stops, direction);
  final boardPos = ordered.indexWhere((s) => s.stopId == boardStopId);
  final alightPos = ordered.indexWhere((s) => s.stopId == alightStopId);

  if (boardPos < 0 || alightPos < 0) throw const FareException('UNKNOWN_STOP', 'Stop is not on this route');
  if (boardPos == alightPos) throw const FareException('SAME_STOP', 'Boarding and destination must differ');
  if (alightPos < boardPos) throw const FareException('WRONG_DIRECTION', 'Destination is behind the boarding stop for this trip');

  final matches = fareRules.where((r) =>
      ((r.stopAId == boardStopId && r.stopBId == alightStopId) || (r.stopAId == alightStopId && r.stopBId == boardStopId)) &&
      !r.effectiveFrom.isAfter(at) &&
      (r.effectiveTo == null || at.isBefore(r.effectiveTo!)));
  if (matches.isEmpty) throw const FareException('NO_FARE_RULE', 'No fare is configured for this journey');
  final rule = matches.reduce((best, r) => r.effectiveFrom.isAfter(best.effectiveFrom) ? r : best);

  return FareQuote(
    fareRuleId: rule.id,
    amountCents: rule.amountCents,
    boardPos: boardPos,
    alightPos: alightPos,
    distanceM: (ordered[alightPos].distanceFromStartM - ordered[boardPos].distanceFromStartM).abs(),
  );
}

// Mirrors the server's seat exclusion: half-open [board, alight) ranges conflict only if they overlap.
List<int> freeSeatIds({required List<int> seatIds, required Iterable<SeatClaim> tickets, required int boardPos, required int alightPos}) {
  final taken = tickets
      .where((t) => t.status != 'cancelled' && t.seatId != null && t.boardPos < alightPos && boardPos < t.alightPos)
      .map((t) => t.seatId!)
      .toSet();
  return seatIds.where((id) => !taken.contains(id)).toList();
}

class Change {
  const Change({required this.amountCents, required this.tenderedCents, required this.changeCents});
  final int amountCents;
  final int tenderedCents;
  final int changeCents;
}

Change computeChange({required int dueCents, required int tenderedCents}) {
  if (dueCents <= 0 || tenderedCents < 0) throw const FareException('BAD_AMOUNT', 'Amounts must be whole cents');
  if (tenderedCents < dueCents) throw const FareException('UNDERPAID', 'Amount received is less than the fare due');
  return Change(amountCents: dueCents, tenderedCents: tenderedCents, changeCents: tenderedCents - dueCents);
}

String money(int cents) => 'E${(cents / 100).toStringAsFixed(2)}';
