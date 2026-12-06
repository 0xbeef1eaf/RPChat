/// Speed from location: the driving fallback when activity recognition is off.
///
/// It uses `geolocator` and runs only while the app is in front or the background service runs.
/// The permission is the location module's (`LocationPlatform`): one Android permission, one flow.
/// The service has no location type, so Android stops the readings in the background, or with
/// "Allow all the time" throttles them to a few an hour, too few for the speed rules. Driving then
/// goes back to unknown after a few minutes.
library;

import 'dart:async';

import 'package:geolocator/geolocator.dart';

import '../location/location_platform.dart';

/// One reading: metres per second, at a time in ms.
class SpeedSample {
  const SpeedSample(this.metersPerSecond, this.at);
  final double metersPerSecond;
  final int at;
}

abstract interface class SpeedSource {
  /// Whether the app may read the location (asks when [ask] and it was not decided yet).
  Future<bool> permitted({bool ask = false});

  /// Readings until the subscription is cancelled. Errors end the stream quietly.
  Stream<SpeedSample> samples();
}

class GeolocatorSpeedSource implements SpeedSource {
  const GeolocatorSpeedSource({this.platform = const DeviceLocationPlatform()});

  /// The location module's permission flow.
  final LocationPlatform platform;

  @override
  Future<bool> permitted({bool ask = false}) async {
    try {
      if (!await Geolocator.isLocationServiceEnabled()) return false;
      var access = await platform.access();
      if (!access.any && ask) access = await platform.requestForeground();
      return access.any;
    } on Object {
      return false;
    }
  }

  @override
  Stream<SpeedSample> samples() => Geolocator.getPositionStream(
        locationSettings: AndroidSettings(
          accuracy: LocationAccuracy.medium,
          distanceFilter: 0,
          intervalDuration: const Duration(seconds: 15),
        ),
      )
          .where((p) => p.speed >= 0 && (p.speedAccuracy == 0 || p.speedAccuracy < 5))
          .map((p) => SpeedSample(p.speed, p.timestamp.millisecondsSinceEpoch))
          .handleError((Object _) {});
}
