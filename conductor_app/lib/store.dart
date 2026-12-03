import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:uuid/uuid.dart';

import 'api.dart';
import 'fare.dart';
import 'location.dart';
import 'models.dart';
import 'persistence.dart';

class ActionException implements Exception {
  const ActionException(this.message);
  final String message;
  @override
  String toString() => message;
}

/// Holds the session and the trip. Every change is saved to the phone first, then queued for the server,
/// so nothing is lost if the connection drops or the app is closed.
class ConductorStore extends ChangeNotifier {
  ConductorStore({
    required String baseUrl,
    required http.Client httpClient,
    required this._persistence,
    this._location,
    Uuid? uuid,
    DateTime Function()? now,
  })  : _uuid = uuid ?? const Uuid(),
        _now = now ?? DateTime.now {
    _api = ApiClient(baseUrl: baseUrl, client: httpClient, token: () => token, onUnauthorized: _expireSession);
  }

  final Persistence _persistence;
  final LocationSource? _location;
  final Uuid _uuid;
  final DateTime Function() _now;
  late final ApiClient _api;

  String? token;
  User? user;
  TripState? trip;
  SetupOptions? options;
  List<TripAlert> alerts = [];
  bool online = true;
  bool syncing = false;

  StreamSubscription<GpsPoint>? _gpsSub;
  DateTime _lastGps = DateTime.fromMillisecondsSinceEpoch(0);
  Timer? _timer;

  int get pending => trip?.queue.length ?? 0;

  Future<void> restore() async {
    final s = await _persistence.load();
    token = s.token;
    user = s.user;
    trip = s.trip;
    if (trip != null) _startGps();
    notifyListeners();
    if (token != null && trip != null) unawaited(sync());
  }

  void attachConnectivity(Stream<bool> onlineChanges) {
    onlineChanges.listen((isOnline) {
      online = isOnline;
      notifyListeners();
      if (isOnline) unawaited(sync());
    });
    _timer ??= Timer.periodic(const Duration(seconds: 30), (_) {
      if (trip != null && token != null) unawaited(sync());
    });
  }

  Future<void> _save() => _persistence.save(StoredState(token: token, user: user, trip: trip));

  void _expireSession() {
    token = null;
    unawaited(_save());
    notifyListeners();
  }

  // ---------- session ----------

  Future<void> login(String identifier, String password) async {
    try {
      final r = await _api.post('/auth/login', {'login': identifier.trim(), 'password': password});
      token = r['token'] as String;
      user = User.fromJson(r['user'] as Map<String, dynamic>);
      await _save();
      notifyListeners();
      await loadOptionsOrResume();
    } on OfflineException {
      throw const ActionException('No connection. Signing in needs internet.');
    } on RejectedException catch (e) {
      throw ActionException(e.message);
    }
  }

  Future<void> logout() async {
    try {
      await _api.send('POST', '/auth/logout');
    } on Object {
      // The token is cleared on this phone either way.
    }
    _stopGps();
    token = null;
    user = null;
    options = null;
    await _save();
    notifyListeners();
  }

  Future<void> loadOptionsOrResume() async {
    if (trip != null) {
      unawaited(sync());
      return;
    }
    try {
      final o = SetupOptions.fromJson(await _api.get('/setup-options'));
      options = o;
      if (o.activeTripId != null) await _openTrip(o.activeTripId!);
      notifyListeners();
    } on OfflineException {
      throw const ActionException('No connection. Loading your buses needs internet.');
    } on RejectedException catch (e) {
      throw ActionException(e.message);
    }
  }

  Future<void> startTrip({required int busId, required int routeId, required String direction, int? driverId}) async {
    try {
      final t = await _api.post('/trips', {'busId': busId, 'routeId': routeId, 'direction': direction, 'driverId': ?driverId});
      await _openTrip((t['id'] as num).toInt());
      notifyListeners();
    } on OfflineException {
      throw const ActionException('Starting a trip needs internet.');
    } on RejectedException catch (e) {
      throw ActionException(e.message);
    }
  }

  Future<void> _openTrip(int tripId) async {
    final pack = TripPack.fromJson(await _api.get('/trips/$tripId/pack'));
    final dash = await _api.get('/trips/$tripId/dashboard');
    trip = TripState(pack: pack, tickets: (dash['tickets'] as List).map((e) => Ticket.fromServer(e as Map<String, dynamic>, pack)).toList());
    await _save();
    _startGps();
  }

  // ---------- trip actions (all work offline) ----------

  Ticket addTicket({int? seatId, int? seatNumber, required int boardStopId, required int alightStopId, String? name}) {
    final t = trip!;
    final FareQuote q;
    try {
      q = quoteFare(
        stops: t.pack.stops,
        direction: t.pack.direction,
        fareRules: t.pack.fareRules,
        boardStopId: boardStopId,
        alightStopId: alightStopId,
        at: _now(),
      );
    } on FareException catch (e) {
      throw ActionException(e.message);
    }
    final live = t.tickets.where((x) => x.status != 'cancelled').toList();
    if (seatId != null) {
      if (freeSeatIds(seatIds: [seatId], tickets: live, boardPos: q.boardPos, alightPos: q.alightPos).isEmpty) {
        throw const ActionException('That seat is taken for part of this journey');
      }
    } else {
      final standing = live.where((x) => x.seatId == null && x.boardPos < q.alightPos && q.boardPos < x.alightPos).length;
      if (standing >= t.pack.standingCapacity) throw const ActionException('No standing room for this journey');
    }
    final key = _uuid.v4();
    final cleanName = (name ?? '').trim();
    final ticket = Ticket(
      key: key,
      seatId: seatId,
      seatNumber: seatNumber,
      boardStopId: boardStopId,
      alightStopId: alightStopId,
      boardPos: q.boardPos,
      alightPos: q.alightPos,
      name: cleanName.isEmpty ? null : cleanName,
      fareCents: q.amountCents,
      paidCents: 0,
      status: 'issued',
    );
    t.tickets.add(ticket);
    _enqueue(PendingOp(type: 'ticket', key: key, body: {
      'seatId': seatId,
      'boardStopId': boardStopId,
      'alightStopId': alightStopId,
      if (ticket.name != null) 'passengerName': ticket.name,
      'clientTicketId': key,
    }));
    return ticket;
  }

  Change collectCash(Ticket t, int tenderedCents) {
    final Change c;
    try {
      c = computeChange(dueCents: t.dueCents, tenderedCents: tenderedCents);
    } on FareException catch (e) {
      throw ActionException(e.message);
    }
    t.paidCents += c.amountCents;
    _enqueue(PendingOp(type: 'payment', key: t.key, body: {'method': 'cash', 'tenderedCents': tenderedCents, 'clientPaymentId': _uuid.v4()}));
    return c;
  }

  void markAlighted(Ticket t) {
    t.status = 'completed';
    _enqueue(PendingOp(type: 'alight', key: t.key));
  }

  void cancelTicket(Ticket t) {
    if (t.paidCents > 0) throw const ActionException('This ticket has a payment and cannot be cancelled');
    t.status = 'cancelled';
    _enqueue(PendingOp(type: 'cancel', key: t.key));
  }

  /// Asks the server; with no signal, falls back to tickets already synced to this phone.
  Future<TicketCheck> checkTicket(String raw) async {
    final no = raw.trim().toUpperCase();
    if (!RegExp(r'^TK\d{8}$').hasMatch(no)) throw const ActionException('Ticket numbers look like TK00000123');
    try {
      return TicketCheck.fromServer(await _api.get('/tickets/verify/$no'));
    } on OfflineException {
      final t = trip;
      if (t != null) {
        for (final x in t.tickets) {
          if (x.ticketNo == no) return TicketCheck.fromPhone(x, t.pack);
        }
      }
      throw const ActionException('No connection, and this ticket is not saved on this phone.');
    } on RejectedException catch (e) {
      throw ActionException(e.status == 404 ? 'No such ticket for your company' : e.message);
    }
  }

  /// Fetches the trip's payments from the server and keeps a copy on the phone for reading offline.
  Future<void> refreshPayments() async {
    final t = trip;
    if (t == null) return;
    try {
      await _loadPayments(t);
      notifyListeners();
    } on OfflineException {
      throw const ActionException('No connection. Showing the last saved list.');
    } on RejectedException catch (e) {
      throw ActionException(e.message);
    }
  }

  Future<void> _loadPayments(TripState t) async {
    t.payments = PaymentHistory.fromServer(await _api.get('/trips/${t.id}/payments'), _now());
    await _save();
  }

  /// Saves an incident report on the phone and sends it when there is a connection.
  void reportIncident({required String kind, required String description, bool includePosition = true}) {
    final text = description.trim();
    if (text.isEmpty) throw const ActionException('Please describe what happened');
    final id = _uuid.v4();
    final p = _lastPoint;
    final fresh = includePosition && p != null && _now().difference(p.recordedAt).inMinutes < 15;
    _enqueue(PendingOp(type: 'incident', key: id, body: {
      'kind': kind,
      'description': text,
      'clientIncidentId': id,
      if (fresh) 'latitude': p.latitude,
      if (fresh) 'longitude': p.longitude,
    }));
  }

  /// Saves a found-item note (something left on the bus) and sends it when there is a connection.
  void logFoundItem({required String description, int? seatNumber}) {
    final text = description.trim();
    if (text.isEmpty) throw const ActionException('Please say what was found');
    final id = _uuid.v4();
    _enqueue(PendingOp(type: 'found', key: id, body: {'itemDescription': text, 'clientItemId': id, 'seatNumber': ?seatNumber}));
  }

  int get pendingReports => trip?.queue.where((o) => o.type == 'incident' || o.type == 'found').length ?? 0;

  int get pendingPayments => trip?.queue.where((o) => o.type == 'payment').length ?? 0;

  void dismissRejection(int index) {
    trip!.rejected.removeAt(index);
    unawaited(_save());
    notifyListeners();
  }

  void _enqueue(PendingOp op) {
    trip!.queue.add(op);
    unawaited(_save());
    notifyListeners();
    unawaited(sync());
  }

  Future<void> completeTrip() async {
    await sync();
    final t = trip!;
    if (t.queue.isNotEmpty) await sync();
    if (t.queue.isNotEmpty) throw const ActionException('Some entries are not synced yet. Connect to the internet, then try again.');
    try {
      await _api.post('/trips/${t.id}/complete');
    } on OfflineException {
      throw const ActionException('Closing the trip needs internet.');
    } on RejectedException catch (e) {
      throw ActionException(e.message);
    }
    _stopGps();
    trip = null;
    alerts = [];
    await _save();
    notifyListeners();
    try {
      await loadOptionsOrResume();
    } on ActionException {
      // The trip is closed; the start screen will retry loading the bus list.
    }
  }

  // ---------- sync ----------

  static const _opPaths = {'payment': 'payments', 'alight': 'alight', 'cancel': 'cancel'};

  Future<void>? _inflight;

  /// Callers share one running sync, so awaiting it always means "a full pass has finished".
  Future<void> sync() => _inflight ??= _run().whenComplete(() => _inflight = null);

  Future<void> _run() async {
    final t = trip;
    if (token == null || t == null) return;
    syncing = true;
    notifyListeners();
    try {
      while (t.queue.isNotEmpty) {
        final op = t.queue.first;
        final ticket = t.byKey(op.key);
        // Incident reports and found items are not tied to a ticket.
        final standalone = op.type == 'incident' || op.type == 'found';
        if (!standalone && op.type != 'ticket' && ticket?.id == null) {
          t.rejected.add('${op.type} for a ticket that was not accepted was dropped');
          t.queue.removeAt(0);
          continue;
        }
        try {
          if (standalone) {
            await _api.post('/trips/${t.id}/${op.type == 'incident' ? 'incidents' : 'found-items'}', op.body);
          } else if (op.type == 'ticket') {
            final res = await _api.post('/trips/${t.id}/tickets', op.body);
            ticket!.applyServer(res);
          } else {
            final res = await _api.post('/tickets/${ticket!.id}/${_opPaths[op.type]}', op.body);
            if (op.type == 'payment') ticket.paidCents = ((res['ticket'] as Map<String, dynamic>)['paidCents'] as num).toInt();
          }
        } on RejectedException catch (e) {
          if (e.status == 401) rethrow;
          final label = standalone
              ? (op.type == 'incident' ? 'Incident report' : 'Found item')
              : ticket == null
                  ? op.type
                  : '${ticket.seatNumber != null ? 'Seat ${ticket.seatNumber}' : 'Standing'} ${t.pack.stopName(ticket.boardStopId)} to ${t.pack.stopName(ticket.alightStopId)}';
          t.rejected.add('$label: ${e.message}');
          if (op.type == 'ticket' && ticket != null) ticket.status = 'cancelled';
        }
        t.queue.removeAt(0);
        await _save();
        notifyListeners();
      }
      await _flushGps(t);
      await _refreshFromServer(t);
      await _refreshAlerts(t);
      await _loadPayments(t);
    } on OfflineException {
      // Everything stays queued on the phone and is retried on reconnect.
    } on RejectedException {
      // 401 already cleared the token; the login screen explains.
    } finally {
      syncing = false;
      notifyListeners();
    }
  }

  Future<void> _refreshFromServer(TripState t) async {
    final dash = await _api.get('/trips/${t.id}/dashboard');
    // Only replace local tickets when nothing new was queued while the request was in flight.
    if (t.queue.isEmpty && identical(trip, t)) {
      t.tickets = (dash['tickets'] as List).map((e) => Ticket.fromServer(e as Map<String, dynamic>, t.pack)).toList();
      await _save();
    }
  }

  Future<void> _refreshAlerts(TripState t) async {
    try {
      final r = await _api.get('/trips/${t.id}/alerts');
      alerts = (r['alerts'] as List).map((e) => TripAlert.fromJson(e as Map<String, dynamic>)).toList();
    } on RejectedException {
      alerts = [];
    }
  }

  // ---------- GPS ----------

  GpsPoint? _lastPoint;

  void recordLocation(GpsPoint p) {
    _lastPoint = p;
    final t = trip;
    if (t == null || p.recordedAt.difference(_lastGps).inSeconds < 20) return;
    _lastGps = p.recordedAt;
    t.gps.add(p);
    if (t.gps.length > 1000) t.gps = t.gps.sublist(t.gps.length - 1000);
    unawaited(_save());
  }

  void _startGps() {
    final src = _location;
    if (src == null || _gpsSub != null) return;
    _gpsSub = src.positions().listen(recordLocation, onError: (Object _) {});
  }

  void _stopGps() {
    unawaited(_gpsSub?.cancel());
    _gpsSub = null;
  }

  Future<void> _flushGps(TripState t) async {
    while (t.gps.isNotEmpty) {
      final batch = t.gps.take(200).toList();
      try {
        await _api.post('/trips/${t.id}/locations', {'points': batch.map((g) => g.toJson()).toList()});
      } on RejectedException catch (e) {
        if (e.status == 401) rethrow;
      }
      t.gps = t.gps.sublist(batch.length);
      await _save();
    }
  }

  @override
  void dispose() {
    _timer?.cancel();
    _stopGps();
    super.dispose();
  }
}
