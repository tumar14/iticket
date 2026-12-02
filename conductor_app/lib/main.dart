import 'package:connectivity_plus/connectivity_plus.dart';
import 'package:flutter/material.dart';
import 'package:http/http.dart' as http;

import 'location.dart';
import 'persistence.dart';
import 'store.dart';
import 'ui/app.dart';

// Set at build time: flutter build apk --dart-define=API_BASE=https://your-server
// The default reaches a server running on the development PC from the Android emulator.
const apiBase = String.fromEnvironment('API_BASE', defaultValue: 'http://10.0.2.2:3000');

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final store = ConductorStore(
    baseUrl: apiBase,
    httpClient: http.Client(),
    persistence: DevicePersistence(),
    location: GeolocatorSource(),
  );
  await store.restore();
  store.attachConnectivity(Connectivity().onConnectivityChanged.map((r) => !r.contains(ConnectivityResult.none)));
  runApp(ConductorApp(store: store));
}
