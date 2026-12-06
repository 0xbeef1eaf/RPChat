/// The phone's position and location permission, behind an interface so tests use a fake.
/// On the phone: `geolocator` for the fix, `permission_handler` for the two-step Android
/// permission ("while in use", then "Allow all the time" for geofences).
library;

import 'dart:io' as io;

import 'package:geolocator/geolocator.dart' as gl;
import 'package:permission_handler/permission_handler.dart' as ph;

import 'geo.dart';

enum LocationAccess {
  /// No location permission (or denied for good).
  denied,

  /// "Only while using the app": `current()` works while the app is open; no geofences.
  whileInUse,

  /// "Allow all the time": everything, geofences included.
  always;

  bool get any => this != denied;
}

class Fix {
  const Fix({required this.point, required this.accuracyM, required this.at});
  final GeoPoint point;
  final double accuracyM;

  /// Epoch ms of the fix.
  final int at;
}

/// A fix could not be had: location services off, no permission, timed out.
class LocationUnavailable implements Exception {
  const LocationUnavailable(this.reason, this.message);

  /// `location-off`, `permission`, `timeout`, `failed`.
  final String reason;
  final String message;

  @override
  String toString() => 'LocationUnavailable($reason: $message)';
}

abstract interface class LocationPlatform {
  Future<LocationAccess> access();

  /// Asks for "while in use" location (the first Android dialog).
  Future<LocationAccess> requestForeground();

  /// Asks for "Allow all the time". On Android 11+ this opens the app's location settings page.
  Future<LocationAccess> requestBackground();

  /// The current position, fresh. Throws [LocationUnavailable].
  Future<Fix> current({Duration timeout});
}

/// No location at all (tests, and before the real one is wired).
class NoLocationPlatform implements LocationPlatform {
  const NoLocationPlatform();
  @override
  Future<LocationAccess> access() async => LocationAccess.denied;
  @override
  Future<LocationAccess> requestForeground() async => LocationAccess.denied;
  @override
  Future<LocationAccess> requestBackground() async => LocationAccess.denied;
  @override
  Future<Fix> current({Duration timeout = const Duration(seconds: 20)}) async =>
      throw const LocationUnavailable('permission', 'location is not available');
}

class DeviceLocationPlatform implements LocationPlatform {
  const DeviceLocationPlatform();

  @override
  Future<LocationAccess> access() async => _map(await gl.Geolocator.checkPermission());

  static LocationAccess _map(gl.LocationPermission p) => switch (p) {
        gl.LocationPermission.always => LocationAccess.always,
        gl.LocationPermission.whileInUse => LocationAccess.whileInUse,
        _ => LocationAccess.denied,
      };

  @override
  Future<LocationAccess> requestForeground() async {
    // iOS: geolocator asks "while using the app" itself (permission_handler needs build macros there).
    if (io.Platform.isIOS) return _map(await gl.Geolocator.requestPermission());
    // permission_handler asks for fine (and coarse) location only, never background with it:
    // Android 11+ refuses both when they are asked together.
    await ph.Permission.location.request();
    return access();
  }

  @override
  Future<LocationAccess> requestBackground() async {
    // iOS: no geofences yet, so "Always" is never asked for.
    if (io.Platform.isIOS) return access();
    if (!(await ph.Permission.location.isGranted)) return access();
    await ph.Permission.locationAlways.request();
    return access();
  }

  @override
  Future<Fix> current({Duration timeout = const Duration(seconds: 20)}) async {
    if (!await gl.Geolocator.isLocationServiceEnabled()) {
      throw const LocationUnavailable('location-off', 'location is switched off on the phone');
    }
    try {
      final p = await gl.Geolocator.getCurrentPosition(
        locationSettings: gl.LocationSettings(accuracy: gl.LocationAccuracy.high, timeLimit: timeout),
      );
      return Fix(point: GeoPoint(p.latitude, p.longitude), accuracyM: p.accuracy, at: p.timestamp.millisecondsSinceEpoch);
    } on gl.PermissionDeniedException catch (e) {
      throw LocationUnavailable('permission', e.message ?? 'no location permission');
    } on gl.LocationServiceDisabledException {
      throw const LocationUnavailable('location-off', 'location is switched off on the phone');
    } on Object catch (e) {
      // geolocator throws a TimeoutException on timeLimit.
      final timeout = e.runtimeType.toString().contains('Timeout');
      throw LocationUnavailable(timeout ? 'timeout' : 'failed', timeout ? 'no location fix in time' : 'no location: $e');
    }
  }
}
