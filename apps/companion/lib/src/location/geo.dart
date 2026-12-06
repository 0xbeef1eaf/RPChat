/// Plain geometry for the `location` ability: rounding before anything leaves the phone, and the
/// great-circle distance. No platform code, so it is unit-tested directly.
library;

import 'dart:math' as math;

class GeoPoint {
  const GeoPoint(this.lat, this.lon);

  final double lat;
  final double lon;

  bool get valid => lat.isFinite && lon.isFinite && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;

  Map<String, Object?> toJson() => {'lat': lat, 'lon': lon};

  static GeoPoint? fromJson(Object? j) {
    if (j is! Map) return null;
    final lat = j['lat'];
    final lon = j['lon'];
    if (lat is! num || lon is! num) return null;
    final p = GeoPoint(lat.toDouble(), lon.toDouble());
    return p.valid ? p : null;
  }

  @override
  bool operator ==(Object other) => other is GeoPoint && other.lat == lat && other.lon == lon;

  @override
  int get hashCode => Object.hash(lat, lon);

  @override
  String toString() => 'GeoPoint($lat, $lon)';
}

/// Rounds to [decimals] decimal places. 3 decimals is about 110 m of latitude.
double roundTo(double v, int decimals) {
  final f = math.pow(10, decimals).toDouble();
  return (v * f).roundToDouble() / f;
}

GeoPoint roundPoint(GeoPoint p, int decimals) => GeoPoint(roundTo(p.lat, decimals), roundTo(p.lon, decimals));

/// The most rounding to [decimals] can move a point: half a step of latitude, in metres.
double roundingErrorM(int decimals) => 111320 * math.pow(10, -decimals) / 2;

const _earthRadiusKm = 6371.0088;

double _rad(double deg) => deg * math.pi / 180;

/// Great-circle distance in km (haversine, mean Earth radius).
double haversineKm(GeoPoint a, GeoPoint b) {
  final dLat = _rad(b.lat - a.lat);
  final dLon = _rad(b.lon - a.lon);
  final h = math.pow(math.sin(dLat / 2), 2) + math.cos(_rad(a.lat)) * math.cos(_rad(b.lat)) * math.pow(math.sin(dLon / 2), 2);
  return 2 * _earthRadiusKm * math.asin(math.min(1, math.sqrt(h)));
}

/// Kilometres to one decimal, as `distanceFrom` reports them.
double roundKm(double km) => (km * 10).roundToDouble() / 10;
