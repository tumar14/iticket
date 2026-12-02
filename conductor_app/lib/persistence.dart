import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'models.dart';

class StoredState {
  const StoredState({this.token, this.user, this.trip});
  final String? token;
  final User? user;
  final TripState? trip;
}

abstract interface class Persistence {
  Future<StoredState> load();
  Future<void> save(StoredState state);
}

class MemoryPersistence implements Persistence {
  StoredState state = const StoredState();
  @override
  Future<StoredState> load() async => state;
  @override
  Future<void> save(StoredState s) async => state = s;
}

/// The session token lives in the Android keystore; the trip data (including passenger names) stays in app-private storage.
class DevicePersistence implements Persistence {
  DevicePersistence({FlutterSecureStorage? secure}) : _secure = secure ?? const FlutterSecureStorage();
  final FlutterSecureStorage _secure;

  static const _tokenKey = 'iticket.token';
  static const _stateKey = 'iticket.state';

  @override
  Future<StoredState> load() async {
    final token = await _secure.read(key: _tokenKey);
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString(_stateKey);
    if (raw == null) return StoredState(token: token);
    try {
      final j = jsonDecode(raw) as Map<String, dynamic>;
      return StoredState(
        token: token,
        user: j['user'] == null ? null : User.fromJson(j['user'] as Map<String, dynamic>),
        trip: j['trip'] == null ? null : TripState.fromJson(j['trip'] as Map<String, dynamic>),
      );
    } on Object {
      // Unreadable saved state is dropped rather than crashing the app on every start.
      await prefs.remove(_stateKey);
      return StoredState(token: token);
    }
  }

  @override
  Future<void> save(StoredState s) async {
    if (s.token == null) {
      await _secure.delete(key: _tokenKey);
    } else {
      await _secure.write(key: _tokenKey, value: s.token);
    }
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_stateKey, jsonEncode({'user': s.user?.toJson(), 'trip': s.trip?.toJson()}));
  }
}
