export const ALERT_RADIUS_M = 2000;
export const MOVING_KMH = 3;
export const OFFLINE_AFTER_S = 600;

export function haversineM(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// stops: [{ stopId, name, latitude, longitude }]; stops without coordinates are ignored.
export function nearbyStops(location, stops, radiusM = ALERT_RADIUS_M) {
  return stops
    .filter((s) => s.latitude != null && s.longitude != null)
    .map((s) => ({ ...s, distanceM: Math.round(haversineM(location.latitude, location.longitude, Number(s.latitude), Number(s.longitude))) }))
    .filter((s) => s.distanceM <= radiusM)
    .sort((a, b) => a.distanceM - b.distanceM);
}

export function busStatus(location, now = new Date()) {
  if (!location) return 'no_signal';
  const ageS = (now - new Date(location.recordedAt)) / 1000;
  if (ageS > OFFLINE_AFTER_S) return 'offline';
  return Number(location.speedKmh ?? 0) >= MOVING_KMH ? 'moving' : 'stationary';
}
