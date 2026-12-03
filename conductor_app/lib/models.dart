import 'fare.dart';

int _i(Object? v) => (v as num).toInt();
int? _iOrNull(Object? v) => v == null ? null : (v as num).toInt();

class User {
  const User({required this.id, required this.role, required this.fullName});
  factory User.fromJson(Map<String, dynamic> j) => User(id: _i(j['id']), role: j['role'] as String, fullName: j['fullName'] as String);
  final int id;
  final String role;
  final String fullName;
  Map<String, dynamic> toJson() => {'id': id, 'role': role, 'fullName': fullName};
}

class Seat {
  const Seat({required this.id, required this.seatNumber, required this.blocked, this.row, this.col});
  factory Seat.fromJson(Map<String, dynamic> j) => Seat(
        id: _i(j['id']),
        seatNumber: _i(j['seatNumber']),
        blocked: j['blocked'] as bool,
        row: _iOrNull(j['row']),
        col: _iOrNull(j['col']),
      );
  final int id;
  final int seatNumber;
  final bool blocked;

  /// Position on the bus blueprint: row from the front, column from the left (the aisle is the unused column).
  /// Null for buses without a layout, which are drawn as a plain list.
  final int? row;
  final int? col;
  Map<String, dynamic> toJson() => {'id': id, 'seatNumber': seatNumber, 'blocked': blocked, 'row': row, 'col': col};
}

// Everything needed to price and issue tickets with no signal.
class TripPack {
  const TripPack({
    required this.tripId,
    required this.direction,
    required this.registration,
    required this.standingCapacity,
    this.layoutColumns = 4,
    required this.stops,
    required this.fareRules,
    required this.seats,
  });

  factory TripPack.fromJson(Map<String, dynamic> j) {
    final t = j['trip'] as Map<String, dynamic>;
    return TripPack(
      tripId: _i(t['id']),
      direction: t['direction'] as String,
      registration: t['registration'] as String,
      standingCapacity: _i(t['standingCapacity']),
      layoutColumns: _iOrNull(t['layoutColumns']) ?? 4,
      stops: (j['stops'] as List).map((e) => RouteStop.fromJson(e as Map<String, dynamic>)).toList(),
      fareRules: (j['fareRules'] as List).map((e) => FareRule.fromJson(e as Map<String, dynamic>)).toList(),
      seats: (j['seats'] as List).map((e) => Seat.fromJson(e as Map<String, dynamic>)).toList(),
    );
  }

  final int tripId;
  final String direction;
  final String registration;
  final int standingCapacity;
  final int layoutColumns;
  final List<RouteStop> stops;
  final List<FareRule> fareRules;
  final List<Seat> seats;

  String stopName(int id) {
    for (final s in stops) {
      if (s.stopId == id) return s.name;
    }
    return '?';
  }

  int posOf(int stopId) => stops.indexWhere((s) => s.stopId == stopId);

  Map<String, dynamic> toJson() => {
        'trip': {'id': tripId, 'direction': direction, 'registration': registration, 'standingCapacity': standingCapacity, 'layoutColumns': layoutColumns},
        'stops': stops.map((s) => s.toJson()).toList(),
        'fareRules': fareRules.map((r) => r.toJson()).toList(),
        'seats': seats.map((s) => s.toJson()).toList(),
      };
}

class Ticket implements SeatClaim {
  Ticket({
    required this.key,
    this.id,
    this.ticketNo,
    this.seatId,
    this.seatNumber,
    required this.boardStopId,
    required this.alightStopId,
    required this.boardPos,
    required this.alightPos,
    this.name,
    required this.fareCents,
    required this.paidCents,
    required this.status,
  });

  factory Ticket.fromServer(Map<String, dynamic> j, TripPack pack) => Ticket(
        key: 's${_i(j['id'])}',
        id: _i(j['id']),
        ticketNo: j['ticketNo'] as String?,
        seatId: _iOrNull(j['seatId']),
        seatNumber: _iOrNull(j['seatNumber']),
        boardStopId: _i(j['boardStopId']),
        alightStopId: _i(j['alightStopId']),
        boardPos: pack.posOf(_i(j['boardStopId'])),
        alightPos: pack.posOf(_i(j['alightStopId'])),
        name: j['passengerName'] as String?,
        fareCents: _i(j['fareCents']),
        paidCents: _i(j['paidCents']),
        status: j['status'] as String,
      );

  factory Ticket.fromJson(Map<String, dynamic> j) => Ticket(
        key: j['key'] as String,
        id: _iOrNull(j['id']),
        ticketNo: j['ticketNo'] as String?,
        seatId: _iOrNull(j['seatId']),
        seatNumber: _iOrNull(j['seatNumber']),
        boardStopId: _i(j['boardStopId']),
        alightStopId: _i(j['alightStopId']),
        boardPos: _i(j['boardPos']),
        alightPos: _i(j['alightPos']),
        name: j['name'] as String?,
        fareCents: _i(j['fareCents']),
        paidCents: _i(j['paidCents']),
        status: j['status'] as String,
      );

  // Local key: the client UUID for tickets made on this phone, "s<id>" for tickets loaded from the server.
  final String key;
  int? id;
  String? ticketNo;
  @override
  final int? seatId;
  int? seatNumber;
  final int boardStopId;
  final int alightStopId;
  @override
  final int boardPos;
  @override
  final int alightPos;
  String? name;
  int fareCents;
  int paidCents;
  @override
  String status;

  int get dueCents => fareCents > paidCents ? fareCents - paidCents : 0;
  bool get onBoard => status == 'issued';

  void applyServer(Map<String, dynamic> j) {
    id = _i(j['id']);
    ticketNo = j['ticketNo'] as String?;
    fareCents = _i(j['fareCents']);
    paidCents = _i(j['paidCents']);
    seatNumber = _iOrNull(j['seatNumber']);
    status = j['status'] as String;
  }

  Map<String, dynamic> toJson() => {
        'key': key,
        'id': id,
        'ticketNo': ticketNo,
        'seatId': seatId,
        'seatNumber': seatNumber,
        'boardStopId': boardStopId,
        'alightStopId': alightStopId,
        'boardPos': boardPos,
        'alightPos': alightPos,
        'name': name,
        'fareCents': fareCents,
        'paidCents': paidCents,
        'status': status,
      };
}

class PendingOp {
  const PendingOp({required this.type, required this.key, this.body});
  factory PendingOp.fromJson(Map<String, dynamic> j) =>
      PendingOp(type: j['type'] as String, key: j['key'] as String, body: j['body'] as Map<String, dynamic>?);
  final String type; // ticket | payment | alight | cancel
  final String key;
  final Map<String, dynamic>? body;
  Map<String, dynamic> toJson() => {'type': type, 'key': key, 'body': body};
}

class GpsPoint {
  const GpsPoint({required this.recordedAt, required this.latitude, required this.longitude, this.speedKmh});
  factory GpsPoint.fromJson(Map<String, dynamic> j) => GpsPoint(
        recordedAt: DateTime.parse(j['recordedAt'] as String),
        latitude: (j['latitude'] as num).toDouble(),
        longitude: (j['longitude'] as num).toDouble(),
        speedKmh: (j['speedKmh'] as num?)?.toDouble(),
      );
  final DateTime recordedAt;
  final double latitude;
  final double longitude;
  final double? speedKmh;
  Map<String, dynamic> toJson() => {
        'recordedAt': recordedAt.toUtc().toIso8601String(),
        'latitude': latitude,
        'longitude': longitude,
        if (speedKmh != null) 'speedKmh': speedKmh,
      };
}

class TripState {
  TripState({required this.pack, List<Ticket>? tickets, List<PendingOp>? queue, List<String>? rejected, List<GpsPoint>? gps, this.payments})
      : tickets = tickets ?? [],
        queue = queue ?? [],
        rejected = rejected ?? [],
        gps = gps ?? [];

  factory TripState.fromJson(Map<String, dynamic> j) => TripState(
        pack: TripPack.fromJson(j['pack'] as Map<String, dynamic>),
        tickets: (j['tickets'] as List).map((e) => Ticket.fromJson(e as Map<String, dynamic>)).toList(),
        queue: (j['queue'] as List).map((e) => PendingOp.fromJson(e as Map<String, dynamic>)).toList(),
        rejected: (j['rejected'] as List).cast<String>().toList(),
        gps: (j['gps'] as List).map((e) => GpsPoint.fromJson(e as Map<String, dynamic>)).toList(),
        payments: j['payments'] == null ? null : PaymentHistory.fromJson(j['payments'] as Map<String, dynamic>),
      );

  final TripPack pack;
  List<Ticket> tickets;
  final List<PendingOp> queue;
  final List<String> rejected;
  List<GpsPoint> gps;
  PaymentHistory? payments;

  int get id => pack.tripId;

  Ticket? byKey(String key) {
    for (final t in tickets) {
      if (t.key == key) return t;
    }
    return null;
  }

  Map<String, dynamic> toJson() => {
        'pack': pack.toJson(),
        'payments': payments?.toJson(),
        'tickets': tickets.map((t) => t.toJson()).toList(),
        'queue': queue.map((o) => o.toJson()).toList(),
        'rejected': rejected,
        'gps': gps.map((g) => g.toJson()).toList(),
      };
}

class TicketCheck {
  const TicketCheck({
    required this.ticketNo,
    required this.registration,
    this.seatNumber,
    required this.boardStop,
    required this.alightStop,
    required this.fareCents,
    required this.paidCents,
    required this.valid,
    this.reason,
    required this.fromPhone,
  });

  factory TicketCheck.fromServer(Map<String, dynamic> j) {
    final t = j['ticket'] as Map<String, dynamic>;
    return TicketCheck(
      ticketNo: t['ticketNo'] as String,
      registration: j['registration'] as String,
      seatNumber: _iOrNull(t['seatNumber']),
      boardStop: t['boardStop'] as String,
      alightStop: t['alightStop'] as String,
      fareCents: _i(t['fareCents']),
      paidCents: _i(t['paidCents']),
      valid: j['valid'] as bool,
      reason: j['reason'] as String?,
      fromPhone: false,
    );
  }

  // Offline fallback: built from the ticket as last synced to this phone, so it may be out of date.
  factory TicketCheck.fromPhone(Ticket t, TripPack pack) => TicketCheck(
        ticketNo: t.ticketNo!,
        registration: pack.registration,
        seatNumber: t.seatNumber,
        boardStop: pack.stopName(t.boardStopId),
        alightStop: pack.stopName(t.alightStopId),
        fareCents: t.fareCents,
        paidCents: t.paidCents,
        valid: t.status == 'issued',
        reason: t.status == 'cancelled' ? 'CANCELLED' : t.status == 'completed' ? 'ALREADY_ALIGHTED' : null,
        fromPhone: true,
      );

  final String ticketNo;
  final String registration;
  final int? seatNumber;
  final String boardStop;
  final String alightStop;
  final int fareCents;
  final int paidCents;
  final bool valid;
  final String? reason;
  final bool fromPhone;

  bool get paid => paidCents >= fareCents;
  int get dueCents => paid ? 0 : fareCents - paidCents;
}

class PaymentRow {
  const PaymentRow({required this.ticketNo, this.seatNumber, required this.method, required this.amountCents, required this.changeCents, required this.createdAt});
  factory PaymentRow.fromJson(Map<String, dynamic> j) => PaymentRow(
        ticketNo: j['ticketNo'] as String,
        seatNumber: _iOrNull(j['seatNumber']),
        method: j['method'] as String,
        amountCents: _i(j['amountCents']),
        changeCents: _i(j['changeCents']),
        createdAt: DateTime.parse(j['createdAt'] as String),
      );
  final String ticketNo;
  final int? seatNumber;
  final String method;
  final int amountCents;
  final int changeCents;
  final DateTime createdAt;
  Map<String, dynamic> toJson() => {
        'ticketNo': ticketNo,
        'seatNumber': seatNumber,
        'method': method,
        'amountCents': amountCents,
        'changeCents': changeCents,
        'createdAt': createdAt.toUtc().toIso8601String(),
      };
}

/// Payments for the trip as last fetched from the server, kept on the phone so it can still be read offline.
class PaymentHistory {
  const PaymentHistory({required this.rows, required this.amountCents, required this.changeGivenCents, required this.byMethod, required this.at});

  factory PaymentHistory.fromServer(Map<String, dynamic> j, DateTime at) {
    final totals = j['totals'] as Map<String, dynamic>;
    final methods = totals['byMethod'] as Map<String, dynamic>;
    return PaymentHistory(
      rows: (j['payments'] as List).map((e) => PaymentRow.fromJson(e as Map<String, dynamic>)).toList(),
      amountCents: _i(totals['amountCents']),
      changeGivenCents: _i(totals['changeGivenCents']),
      byMethod: {for (final e in methods.entries) e.key: _i((e.value as Map)['amountCents'])},
      at: at,
    );
  }

  factory PaymentHistory.fromJson(Map<String, dynamic> j) => PaymentHistory(
        rows: (j['rows'] as List).map((e) => PaymentRow.fromJson(e as Map<String, dynamic>)).toList(),
        amountCents: _i(j['amountCents']),
        changeGivenCents: _i(j['changeGivenCents']),
        byMethod: {for (final e in (j['byMethod'] as Map<String, dynamic>).entries) e.key: _i(e.value)},
        at: DateTime.parse(j['at'] as String),
      );

  final List<PaymentRow> rows;
  final int amountCents;
  final int changeGivenCents;
  final Map<String, int> byMethod;
  final DateTime at;

  Map<String, dynamic> toJson() => {
        'rows': rows.map((r) => r.toJson()).toList(),
        'amountCents': amountCents,
        'changeGivenCents': changeGivenCents,
        'byMethod': byMethod,
        'at': at.toUtc().toIso8601String(),
      };
}

class AlertPassenger {
  const AlertPassenger({required this.ticketId, this.seatNumber, this.name});
  factory AlertPassenger.fromJson(Map<String, dynamic> j) =>
      AlertPassenger(ticketId: _i(j['ticketId']), seatNumber: _iOrNull(j['seatNumber']), name: j['passengerName'] as String?);
  final int ticketId;
  final int? seatNumber;
  final String? name;
}

class TripAlert {
  const TripAlert({required this.stopName, required this.distanceM, required this.passengers});
  factory TripAlert.fromJson(Map<String, dynamic> j) {
    final stop = j['stop'] as Map<String, dynamic>;
    return TripAlert(
      stopName: stop['name'] as String,
      distanceM: _i(stop['distanceM']),
      passengers: (j['passengers'] as List).map((e) => AlertPassenger.fromJson(e as Map<String, dynamic>)).toList(),
    );
  }
  final String stopName;
  final int distanceM;
  final List<AlertPassenger> passengers;
}

class SetupOptions {
  const SetupOptions({required this.buses, required this.routes, this.drivers = const [], this.activeTripId});
  factory SetupOptions.fromJson(Map<String, dynamic> j) => SetupOptions(
        buses: (j['buses'] as List).map((e) => NamedItem(_i((e as Map)['id']), (e['label'] ?? e['registration']) as String, defaultDriverId: _iOrNull(e['driverId']), defaultRouteId: _iOrNull(e['routeId']), standbyDriverId: _iOrNull(e['standbyDriverId']))).toList(),
        routes: (j['routes'] as List).map((e) => NamedItem(_i((e as Map)['id']), e['name'] as String)).toList(),
        drivers: ((j['drivers'] as List?) ?? const []).map((e) => NamedItem(_i((e as Map)['id']), e['fullName'] as String)).toList(),
        activeTripId: _iOrNull(j['activeTripId']),
      );
  final List<NamedItem> buses;
  final List<NamedItem> routes;
  final List<NamedItem> drivers;
  final int? activeTripId;
}

class NamedItem {
  const NamedItem(this.id, this.label, {this.defaultDriverId, this.defaultRouteId, this.standbyDriverId});
  final int id;
  final String label;
  final int? defaultDriverId;
  final int? defaultRouteId;
  final int? standbyDriverId;
}
