import 'package:geolocator/geolocator.dart';

import 'models.dart';

abstract interface class LocationSource {
  Stream<GpsPoint> positions();
}

/// Foreground tracking only: points are recorded while the app is open on the trip screen.
class GeolocatorSource implements LocationSource {
  @override
  Stream<GpsPoint> positions() async* {
    if (!await Geolocator.isLocationServiceEnabled()) return;
    var permission = await Geolocator.checkPermission();
    if (permission == LocationPermission.denied) permission = await Geolocator.requestPermission();
    if (permission == LocationPermission.denied || permission == LocationPermission.deniedForever) return;

    yield* Geolocator.getPositionStream(
      locationSettings: const LocationSettings(accuracy: LocationAccuracy.high, distanceFilter: 25),
    ).map((p) => GpsPoint(
          recordedAt: p.timestamp,
          latitude: p.latitude,
          longitude: p.longitude,
          speedKmh: p.speed >= 0 ? p.speed * 3.6 : null,
        ));
  }
}
