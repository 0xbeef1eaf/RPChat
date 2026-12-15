/// The small native side. On Android (`MainApplication.kt`, `CompanionService.kt`,
/// `StopTileService.kt`): device info, screen and battery state, the foreground service, and Stop
/// presses that happened in the notification or the Quick Settings tile. On iOS
/// (`ios/Runner/AppDelegate.swift`): device info, battery, the APNs token and push wakes; the
/// service and tile methods do nothing there.
library;

import 'dart:async';
import 'dart:io' as io;

import 'package:flutter/services.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class DeviceInfo {
  const DeviceInfo({required this.model, required this.appVersion, this.platform = Platform.android});
  final String model;
  final String appVersion;
  final Platform platform;

  /// Before the native side has answered.
  static DeviceInfo get fallback => io.Platform.isIOS
      ? const DeviceInfo(model: 'iPhone', appVersion: '0.0.0', platform: Platform.ios)
      : const DeviceInfo(model: 'Android phone', appVersion: '0.0.0');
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

/// The desktop's push arrived (or iOS gave a background refresh): connect, sync, then
/// [DeviceBridge.pushDone]. iOS allows about 30 seconds.
class PushWake extends DeviceEvent {
  const PushWake(this.reason);

  /// `push` or `refresh`.
  final String reason;
}

/// The OS issued a new push token; the desktop learns it from the next `hello`.
class PushTokenChanged extends DeviceEvent {
  const PushTokenChanged(this.token);
  final PushToken token;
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

  /// Whether the service notification has its Stop action and the Quick Settings tile works.
  Future<void> setStopAllowed(bool allowed);

  /// This phone's push token (APNs on iOS), or null when it has none: Android with the
  /// foreground service, notifications refused, or no network.
  Future<PushToken?> pushToken();

  /// The work for a [PushWake] is over. [synced]: the sync finished. [shown]: real notifications
  /// were shown, so the desktop's "New message" placeholders can go.
  Future<void> pushDone({required bool synced, required bool shown});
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
      'push' => PushWake((m['reason'] as String?) ?? 'push'),
      'pushToken' => _pushToken(m) == null ? null : PushTokenChanged(_pushToken(m)!),
      _ => null,
    };
  }).where((e) => e != null).cast<DeviceEvent>();

  @override
  Future<DeviceInfo> info() async {
    final m = await _methods.invokeMapMethod<String, Object?>('info') ?? const {};
    final fallback = DeviceInfo.fallback;
    return DeviceInfo(
      model: (m['model'] as String?) ?? fallback.model,
      appVersion: (m['appVersion'] as String?) ?? '0.0.0',
      platform: m['platform'] == 'ios' ? Platform.ios : (m['platform'] == 'android' ? Platform.android : fallback.platform),
    );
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

  @override
  Future<void> setStopAllowed(bool allowed) => _methods.invokeMethod('setStopAllowed', {'allowed': allowed});

  @override
  Future<PushToken?> pushToken() async {
    // Android keeps a foreground connection instead (no Firebase in this build).
    if (!io.Platform.isIOS) return null;
    return _pushToken(await _methods.invokeMapMethod<String, Object?>('pushToken'));
  }

  @override
  Future<void> pushDone({required bool synced, required bool shown}) async {
    if (!io.Platform.isIOS) return;
    await _methods.invokeMethod('pushDone', {'synced': synced, 'shown': shown});
  }
}

/// `{ token, sandbox }` from the iOS side as an APNs [PushToken].
PushToken? _pushToken(Object? m) {
  if (m is! Map) return null;
  final token = m['token'];
  if (token is! String || token.isEmpty || token.length > 4096) return null;
  return PushToken(kind: PushKind.apns, token: token, sandbox: m['sandbox'] == true);
}
