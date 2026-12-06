/// The small Kotlin side (`MainApplication.kt`, `CompanionService.kt`, `StopTileService.kt`):
/// device info, screen and battery state, the foreground service, and Stop presses that
/// happened in the notification or the Quick Settings tile.
library;

import 'dart:async';

import 'package:flutter/services.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class DeviceInfo {
  const DeviceInfo({required this.model, required this.appVersion});
  final String model;
  final String appVersion;
}

class DeviceState {
  const DeviceState({required this.screenOn, this.battery});
  final bool screenOn;
  final Battery? battery;
}

sealed class DeviceEvent {
  const DeviceEvent();
}

class ScreenChanged extends DeviceEvent {
  const ScreenChanged(this.on);
  final bool on;
}

class BatteryChanged extends DeviceEvent {
  const BatteryChanged(this.battery);
  final Battery battery;
}

/// Stop was pressed outside the app UI.
class StopPressed extends DeviceEvent {
  const StopPressed(this.source);
  final SafeStopSource source;
}

abstract interface class DeviceBridge {
  Future<DeviceInfo> info();
  Future<DeviceState> state();
  Stream<DeviceEvent> get events;

  /// Stop presses queued natively while Dart was not listening, oldest first. Clears them.
  Future<List<SafeStopSource>> takeQueuedStops();

  /// Starts or stops the foreground service that keeps the connection alive.
  Future<void> setServiceRunning(bool on);

  /// The service notification's text: neutral words only ("Connected", "Connecting…").
  Future<void> setServiceStatus(String text);
}

SafeStopSource _source(Object? s) =>
    SafeStopSource.values.firstWhere((v) => v.wire == s, orElse: () => SafeStopSource.notification);

Battery? _battery(Object? m) {
  if (m is! Map) return null;
  final level = (m['level'] as num?)?.toDouble();
  if (level == null || level < 0) return null;
  return Battery(level: level.clamp(0, 1).toDouble(), charging: m['charging'] == true);
}

class PlatformDeviceBridge implements DeviceBridge {
  static const _methods = MethodChannel('app.rpchat.companion/device');
  static const _events = EventChannel('app.rpchat.companion/device-events');

  @override
  late final Stream<DeviceEvent> events = _events.receiveBroadcastStream().map((e) {
    final m = e as Map;
    return switch (m['type']) {
      'screen' => ScreenChanged(m['on'] == true),
      'battery' => BatteryChanged(_battery(m) ?? const Battery(level: 0, charging: false)),
      'stop' => StopPressed(_source(m['source'])),
      _ => null,
    };
  }).where((e) => e != null).cast<DeviceEvent>();

  @override
  Future<DeviceInfo> info() async {
    final m = await _methods.invokeMapMethod<String, Object?>('info') ?? const {};
    return DeviceInfo(model: (m['model'] as String?) ?? 'Android phone', appVersion: (m['appVersion'] as String?) ?? '0.0.0');
  }

  @override
  Future<DeviceState> state() async {
    final m = await _methods.invokeMapMethod<String, Object?>('state') ?? const {};
    return DeviceState(screenOn: m['screenOn'] != false, battery: _battery(m['battery']));
  }

  @override
  Future<List<SafeStopSource>> takeQueuedStops() async {
    final l = await _methods.invokeListMethod<Object?>('takeQueuedStops') ?? const [];
    return [for (final s in l) _source(s)];
  }

  @override
  Future<void> setServiceRunning(bool on) => _methods.invokeMethod('setServiceRunning', {'on': on});

  @override
  Future<void> setServiceStatus(String text) => _methods.invokeMethod('setServiceStatus', {'text': text});
}
