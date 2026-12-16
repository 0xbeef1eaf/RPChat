/// The Kotlin side of the abilities that act on the phone itself (`PhoneChannel.kt`): the
/// vibrator, alarms, Do Not Disturb, the wallpaper and the overlay. Tests use a fake.
library;

import 'package:flutter/services.dart';

/// What the phone can do right now (hardware and permissions the user granted).
class PhoneCaps {
  const PhoneCaps({
    this.hasVibrator = false,
    this.amplitudeControl = false,
    this.policyAccess = false,
    this.canDrawOverlays = false,
    this.exactAlarms = false,
    this.wallpaper = false,
    this.wallpaperFileAccess = false,
  });

  final bool hasVibrator;

  /// The vibrator can play strengths, not only on and off.
  final bool amplitudeControl;

  /// Notification-policy access (Do Not Disturb), granted in the system settings.
  final bool policyAccess;

  /// "Display over other apps", granted in the system settings.
  final bool canDrawOverlays;

  /// Exact alarms may be set (granted by default up to Android 13; `USE_EXACT_ALARM` after).
  final bool exactAlarms;

  /// The wallpaper may be changed (`WallpaperManager.isWallpaperSupported` and `isSetWallpaperAllowed`).
  final bool wallpaper;

  /// The app may read the current wallpaper, to put it back after a change ("All files access"
  /// on Android 11 and later; older versions need nothing).
  final bool wallpaperFileAccess;
}

/// Android interruption filters (`NotificationManager.INTERRUPTION_FILTER_*`).
abstract final class InterruptionFilter {
  static const all = 1;
  static const priority = 2;
  static const none = 3;
  static const alarms = 4;
}

/// Where a wallpaper goes: `home`, `lock` or `both`.
enum WallpaperScreen {
  home,
  lock,
  both;

  static WallpaperScreen? parse(Object? v) => switch (v) {
        null || 'home' => WallpaperScreen.home,
        'lock' => WallpaperScreen.lock,
        'both' => WallpaperScreen.both,
        _ => null,
      };

  bool get hasHome => this != WallpaperScreen.lock;
  bool get hasLock => this != WallpaperScreen.home;
}

abstract interface class PhoneActions {
  Future<PhoneCaps> caps();

  /// Plays a waveform: [timings] in ms, [amplitudes] 0..255 (0 = off), once.
  Future<void> vibrate(List<int> timings, List<int> amplitudes);
  Future<void> cancelVibration();

  /// A one-off alarm (`AlarmManager.setAlarmClock`), rung by the app's own alarm notification.
  Future<void> setAlarm({required int id, required int atMs, required String label});
  Future<void> cancelAlarm(int id);

  /// Silences an alarm that is ringing now.
  Future<void> silenceAlarm();

  Future<int> interruptionFilter();
  Future<void> setInterruptionFilter(int filter);

  /// Opens the system screen where the user grants Do Not Disturb access.
  Future<void> openPolicySettings();

  /// Opens the system screen where the user allows "display over other apps".
  Future<void> openOverlaySettings();

  /// Keeps a copy of the current wallpaper of one screen (`home` or `lock`) so it can be put
  /// back. False when Android does not let the app read it (no "All files access", or a live
  /// wallpaper).
  Future<bool> saveWallpaper(String screen);
  Future<void> setWallpaper(String path, String screen);

  /// Puts one screen's wallpaper back: `saved` (the copy), or `unknown` when there is no copy (the
  /// wallpaper is left as it is, never reset to the phone's stock one).
  Future<String> restoreWallpaper(String screen);

  /// Opens the system screen where the user grants "All files access", which lets the app save
  /// their wallpaper before changing it.
  Future<void> openWallpaperFileAccess();

  /// A phone or VoIP call is going on (the audio mode says so; no phone permission needed).
  Future<bool> inCall();

  /// A short overlay above other apps, never touchable. [imagePath] or [text].
  Future<void> showOverlay({String? imagePath, String? text, required int durationMs, required double opacity});
  Future<void> hideOverlay();
}

class PlatformPhoneActions implements PhoneActions {
  const PlatformPhoneActions();

  static const _ch = MethodChannel('app.rpchat.companion/phone');

  @override
  Future<PhoneCaps> caps() async {
    final m = await _ch.invokeMapMethod<String, Object?>('caps') ?? const {};
    return PhoneCaps(
      hasVibrator: m['hasVibrator'] == true,
      amplitudeControl: m['amplitudeControl'] == true,
      policyAccess: m['policyAccess'] == true,
      canDrawOverlays: m['canDrawOverlays'] == true,
      exactAlarms: m['exactAlarms'] == true,
      wallpaper: m['wallpaper'] == true,
      wallpaperFileAccess: m['wallpaperFileAccess'] == true,
    );
  }

  @override
  Future<void> vibrate(List<int> timings, List<int> amplitudes) =>
      _ch.invokeMethod('vibrate', {'timings': timings, 'amplitudes': amplitudes});

  @override
  Future<void> cancelVibration() => _ch.invokeMethod('cancelVibration');

  @override
  Future<void> setAlarm({required int id, required int atMs, required String label}) =>
      _ch.invokeMethod('setAlarm', {'id': id, 'at': atMs, 'label': label});

  @override
  Future<void> cancelAlarm(int id) => _ch.invokeMethod('cancelAlarm', {'id': id});

  @override
  Future<void> silenceAlarm() => _ch.invokeMethod('silenceAlarm');

  @override
  Future<int> interruptionFilter() async => await _ch.invokeMethod<int>('interruptionFilter') ?? InterruptionFilter.all;

  @override
  Future<void> setInterruptionFilter(int filter) => _ch.invokeMethod('setInterruptionFilter', {'filter': filter});

  @override
  Future<void> openPolicySettings() => _ch.invokeMethod('openPolicySettings');

  @override
  Future<void> openOverlaySettings() => _ch.invokeMethod('openOverlaySettings');

  @override
  Future<bool> saveWallpaper(String screen) async => await _ch.invokeMethod<bool>('saveWallpaper', {'screen': screen}) ?? false;

  @override
  Future<void> setWallpaper(String path, String screen) => _ch.invokeMethod('setWallpaper', {'path': path, 'screen': screen});

  @override
  Future<String> restoreWallpaper(String screen) async =>
      await _ch.invokeMethod<String>('restoreWallpaper', {'screen': screen}) ?? 'unknown';

  @override
  Future<void> openWallpaperFileAccess() => _ch.invokeMethod('openWallpaperFileAccess');

  @override
  Future<bool> inCall() async => await _ch.invokeMethod<bool>('inCall') ?? false;

  @override
  Future<void> showOverlay({String? imagePath, String? text, required int durationMs, required double opacity}) =>
      _ch.invokeMethod('showOverlay', {'imagePath': imagePath, 'text': text, 'durationMs': durationMs, 'opacity': opacity});

  @override
  Future<void> hideOverlay() => _ch.invokeMethod('hideOverlay');
}
