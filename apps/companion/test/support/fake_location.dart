import 'dart:async';

import 'package:companion/src/location/fences.dart';
import 'package:companion/src/location/geo.dart';
import 'package:companion/src/location/geofence_platform.dart';
import 'package:companion/src/location/location_platform.dart';

class FakeLocationPlatform implements LocationPlatform {
  LocationAccess granted = LocationAccess.always;
  LocationAccess onRequestForeground = LocationAccess.whileInUse;
  LocationAccess onRequestBackground = LocationAccess.always;
  Fix fix = const Fix(point: GeoPoint(52.520008, 13.404954), accuracyM: 8, at: 1765015200000);
  LocationUnavailable? error;
  int fixes = 0;

  @override
  Future<LocationAccess> access() async => granted;
  @override
  Future<LocationAccess> requestForeground() async => granted = onRequestForeground;
  @override
  Future<LocationAccess> requestBackground() async => granted = onRequestBackground;
  @override
  Future<Fix> current({Duration timeout = const Duration(seconds: 20)}) async {
    fixes++;
    if (error != null) throw error!;
    return fix;
  }
}

class FakeGeofencePlatform implements GeofencePlatform {
  /// What the OS watches now, by id.
  final Map<String, Fence> registered = {};
  final List<({List<String> ids, bool initial})> registerCalls = [];
  final List<GeofenceCrossing> queue = [];
  final List<String> acked = [];
  final _wake = StreamController<void>.broadcast();
  GeofenceError? error;

  @override
  Future<void> register(List<Fence> fences, {required int now, bool initial = false}) async {
    if (error != null) throw error!;
    registerCalls.add((ids: [for (final f in fences) f.id], initial: initial));
    for (final f in fences) {
      registered[f.id] = f;
    }
  }

  @override
  Future<void> unregister(List<String> ids) async => ids.forEach(registered.remove);
  @override
  Future<void> unregisterAll() async => registered.clear();
  @override
  Stream<void> get wakeups => _wake.stream;
  @override
  Future<List<GeofenceCrossing>> queued() async => [...queue];
  @override
  Future<void> acknowledge(List<String> keys) async {
    acked.addAll(keys);
    queue.removeWhere((c) => keys.contains(c.key));
  }

  /// The OS saw a crossing (GeofenceReceiver.kt).
  void cross(String key, String id, dynamic transition, int at) {
    queue.add(GeofenceCrossing(key: key, id: id, transition: transition, at: at));
    _wake.add(null);
  }
}
