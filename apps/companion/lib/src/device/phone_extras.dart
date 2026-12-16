/// The Kotlin side of app usage, full-screen alerts, system settings, the torch, screenshots and
/// app blocking (`ExtrasChannel.kt`). Each needs its own permission; whether it is granted comes
/// with [PhoneCaps] (`usageAccess`, `fullScreenIntent`, `writeSettings`, `torch`, `appBlocker`).
/// Tests use a fake.
library;

import 'dart:async';

import 'package:flutter/services.dart';

/// The system screens where those permissions are granted.
enum ExtrasScreen {
  usage('usage'),
  fullScreen('full-screen'),
  writeSettings('write-settings'),
  accessibility('accessibility'),
  appInfo('app-info');

  const ExtrasScreen(this.wire);
  final String wire;
}

typedef AppUse = ({String package, String app, int ms, int lastUsed});
typedef ForegroundApp = ({String package, String app, int since});
typedef TorchStep = ({bool on, int ms});
typedef AlertButton = ({String id, String label});
typedef SavedSound = ({String? previous, String ours});

abstract interface class PhoneExtras {
  Future<void> open(ExtrasScreen screen);

  /// The app in front (the last one opened), or null when none is known.
  Future<ForegroundApp?> foregroundApp();

  /// Time in front per app since [sinceMs], most first.
  Future<List<AppUse>> usage(int sinceMs);

  /// [repeat] ≤ 0 plays until [torchStop].
  Future<void> torchPlay(List<TorchStep> steps, int repeat);
  Future<void> torchStop();

  /// The screen brightness, 1..255, and whether it follows the light.
  Future<({int value, bool auto})> brightness();
  Future<void> setBrightness({int? value, required bool auto});

  /// The screen timeout, ms.
  Future<int> screenTimeout();
  Future<void> setScreenTimeout(int ms);

  /// Makes the sound at [path] the phone's ringtone or notification sound ([kind]).
  Future<SavedSound> setSound(String kind, String path, String title);

  /// Puts [previous] back while [ours] is still the default, and removes ours.
  Future<void> restoreSound(String kind, String? previous, String? ours);

  Future<void> showAlert({
    required String id,
    required String title,
    String? text,
    String? imagePath,
    required List<AlertButton> buttons,
    required int timeoutMs,
    required bool ring,
  });

  /// [id] null: every alert.
  Future<void> dismissAlert(String? id);

  /// Android asks the user each time; the PNG's path, or a [PlatformException] on a no.
  Future<String> screenshot();

  Future<void> blockApps(List<String> packages, int untilMs, String message);
  Future<void> clearAppBlock();

  /// A button on an alert (`timeout` / `dismissed` when it went away by itself).
  Stream<({String id, String actionId})> get alertActions;

  /// A blocked app was opened and sent home.
  Stream<({String package, String app})> get appBlocked;
}

class PlatformPhoneExtras implements PhoneExtras {
  PlatformPhoneExtras() {
    _ch.setMethodCallHandler((call) async {
      final m = (call.arguments as Map?)?.cast<String, Object?>() ?? const {};
      switch (call.method) {
        case 'alertAction':
          if (m['id'] case final String id) _actions.add((id: id, actionId: m['actionId'] as String? ?? 'dismissed'));
        case 'appBlocked':
          if (m['package'] case final String pkg) _blocked.add((package: pkg, app: m['app'] as String? ?? pkg));
      }
      return null;
    });
  }

  static const _ch = MethodChannel('app.rpchat.companion/extras');
  final _actions = StreamController<({String id, String actionId})>.broadcast();
  final _blocked = StreamController<({String package, String app})>.broadcast();

  @override
  Stream<({String id, String actionId})> get alertActions => _actions.stream;
  @override
  Stream<({String package, String app})> get appBlocked => _blocked.stream;

  @override
  Future<void> open(ExtrasScreen screen) => _ch.invokeMethod('open', {'which': screen.wire});

  @override
  Future<ForegroundApp?> foregroundApp() async {
    final m = await _ch.invokeMapMethod<String, Object?>('usageForeground');
    if (m == null || m['package'] is! String) return null;
    return (package: m['package'] as String, app: m['app'] as String? ?? m['package'] as String, since: (m['since'] as num?)?.toInt() ?? 0);
  }

  @override
  Future<List<AppUse>> usage(int sinceMs) async {
    final list = await _ch.invokeListMethod<Object?>('usageStats', {'since': sinceMs}) ?? const [];
    return [
      for (final e in list)
        if (e is Map && e['package'] is String)
          (package: e['package'] as String, app: e['app'] as String? ?? e['package'] as String, ms: (e['ms'] as num?)?.toInt() ?? 0, lastUsed: (e['lastUsed'] as num?)?.toInt() ?? 0),
    ];
  }

  @override
  Future<void> torchPlay(List<TorchStep> steps, int repeat) =>
      _ch.invokeMethod('torchPlay', {'steps': [for (final s in steps) {'on': s.on, 'ms': s.ms}], 'repeat': repeat});
  @override
  Future<void> torchStop() => _ch.invokeMethod('torchStop');

  @override
  Future<({int value, bool auto})> brightness() async {
    final m = await _ch.invokeMapMethod<String, Object?>('brightnessGet') ?? const {};
    return (value: (m['value'] as num?)?.toInt() ?? 128, auto: m['auto'] == true);
  }

  @override
  Future<void> setBrightness({int? value, required bool auto}) => _ch.invokeMethod('brightnessSet', {'value': value, 'auto': auto});

  @override
  Future<int> screenTimeout() async => (await _ch.invokeMethod<num>('screenTimeoutGet'))?.toInt() ?? 60000;
  @override
  Future<void> setScreenTimeout(int ms) => _ch.invokeMethod('screenTimeoutSet', {'ms': ms});

  @override
  Future<SavedSound> setSound(String kind, String path, String title) async {
    final m = await _ch.invokeMapMethod<String, Object?>('soundSet', {'kind': kind, 'path': path, 'title': title}) ?? const {};
    return (previous: m['previous'] as String?, ours: m['ours'] as String? ?? '');
  }

  @override
  Future<void> restoreSound(String kind, String? previous, String? ours) =>
      _ch.invokeMethod('soundRestore', {'kind': kind, 'previous': previous, 'ours': ours});

  @override
  Future<void> showAlert({
    required String id,
    required String title,
    String? text,
    String? imagePath,
    required List<AlertButton> buttons,
    required int timeoutMs,
    required bool ring,
  }) =>
      _ch.invokeMethod('alertShow', {
        'id': id,
        'title': title,
        'text': text,
        'imagePath': imagePath,
        'buttons': [for (final b in buttons) {'id': b.id, 'label': b.label}],
        'timeoutMs': timeoutMs,
        'ring': ring,
      });

  @override
  Future<void> dismissAlert(String? id) => _ch.invokeMethod('alertDismiss', {'id': id});

  @override
  Future<String> screenshot() async => (await _ch.invokeMethod<String>('screenshot'))!;

  @override
  Future<void> blockApps(List<String> packages, int untilMs, String message) =>
      _ch.invokeMethod('appBlockSet', {'packages': packages, 'until': untilMs, 'message': message});
  @override
  Future<void> clearAppBlock() => _ch.invokeMethod('appBlockClear');
}
