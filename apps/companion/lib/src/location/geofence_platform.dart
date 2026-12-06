/// Real OS geofences: the Android Geofencing API (`GeofencingClient`), through the small Kotlin
/// side in `GeofenceChannel.kt`. Nothing is polled. Crossings are written to a native queue by
/// `GeofenceReceiver.kt`, even while Dart is not running; Dart reads them, queues the events in
/// its persistent outbox, and only then acknowledges them, so none is lost.
library;

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'fences.dart';

class GeofenceCrossing {
  const GeofenceCrossing({required this.key, required this.id, required this.transition, required this.at});

  /// The native queue's key for it: acknowledge it with this.
  final String key;
  final String id;
  final GeofenceTransition transition;
  final int at;
}

/// The OS refused (location off, too many fences, no permission).
class GeofenceError implements Exception {
  const GeofenceError(this.reason, this.message);

  /// `location-off`, `too-many`, `permission`, `failed`.
  final String reason;
  final String message;

  @override
  String toString() => 'GeofenceError($reason: $message)';
}

abstract interface class GeofencePlatform {
  /// Adds or replaces these fences with the OS. [initial]: a dwell fence fires even if the phone
  /// is already inside (only when a fence is first added, not when restoring after a restart).
  Future<void> register(List<Fence> fences, {required int now, bool initial = false});

  Future<void> unregister(List<String> ids);

  Future<void> unregisterAll();

  /// Fires when the native queue has new crossings.
  Stream<void> get wakeups;

  /// The queued crossings, oldest first. They stay queued until [acknowledge]d.
  Future<List<GeofenceCrossing>> queued();

  Future<void> acknowledge(List<String> keys);
}

class NoGeofencePlatform implements GeofencePlatform {
  const NoGeofencePlatform();
  @override
  Future<void> register(List<Fence> fences, {required int now, bool initial = false}) async =>
      throw const GeofenceError('failed', 'geofences are not available');
  @override
  Future<void> unregister(List<String> ids) async {}
  @override
  Future<void> unregisterAll() async {}
  @override
  Stream<void> get wakeups => const Stream.empty();
  @override
  Future<List<GeofenceCrossing>> queued() async => const [];
  @override
  Future<void> acknowledge(List<String> keys) async {}
}

const _never = -1;

/// The wire format to the Kotlin side.
Map<String, Object?> nativeFence(Fence f, int now) => {
      'id': f.id,
      'lat': f.center.lat,
      'lon': f.center.lon,
      'radiusM': f.radiusM.toDouble(),
      'enter': f.on.contains(GeofenceTransition.enter),
      'exit': f.on.contains(GeofenceTransition.exit),
      'dwell': f.on.contains(GeofenceTransition.dwell),
      'dwellMs': f.dwellMs ?? defaultDwellMs,
      'expiresInMs': f.expiresAt == null ? _never : (f.expiresAt! - now).clamp(1, 1 << 52),
    };

GeofenceCrossing? parseCrossing(Object? m) {
  if (m is! Map) return null;
  final key = m['key'];
  final id = m['id'];
  final at = m['at'];
  GeofenceTransition? t;
  for (final v in GeofenceTransition.values) {
    if (v.wire == m['transition']) t = v;
  }
  if (key is! String || id is! String || at is! int || t == null) return null;
  return GeofenceCrossing(key: key, id: id, transition: t, at: at);
}

class AndroidGeofencePlatform implements GeofencePlatform {
  static const _methods = MethodChannel('app.rpchat.companion/geofence');
  static const _events = EventChannel('app.rpchat.companion/geofence-events');

  @override
  late final Stream<void> wakeups = _events.receiveBroadcastStream().map((_) {});

  Future<T?> _invoke<T>(String method, [Object? args]) async {
    try {
      return await _methods.invokeMethod<T>(method, args);
    } on PlatformException catch (e) {
      throw GeofenceError(e.code, e.message ?? e.code);
    }
  }

  @override
  Future<void> register(List<Fence> fences, {required int now, bool initial = false}) async {
    if (fences.isEmpty) return;
    await _invoke<void>('register', {
      'fences': [for (final f in fences) nativeFence(f, now)],
      'initial': initial,
    });
  }

  @override
  Future<void> unregister(List<String> ids) async {
    if (ids.isEmpty) return;
    await _invoke<void>('unregister', {'ids': ids});
  }

  @override
  Future<void> unregisterAll() => _invoke<void>('unregisterAll');

  @override
  Future<List<GeofenceCrossing>> queued() async {
    final l = await _invoke<List<Object?>>('queued') ?? const [];
    return [for (final m in l) ?parseCrossing(m)];
  }

  @override
  Future<void> acknowledge(List<String> keys) async {
    if (keys.isEmpty) return;
    await _invoke<void>('acknowledge', {'keys': keys});
  }
}
