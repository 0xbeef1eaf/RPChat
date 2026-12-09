/// The Kotlin side of the phone sensors (`SensorsChannel.kt`): activity recognition transitions,
/// the audio mode (on a call), the audio outputs (headphones) and active media playback. Screen
/// on/off comes from the device bridge, which already had it.
library;

import 'package:flutter/services.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show NowPlaying;

/// What activity recognition reports. Only [vehicle] and [bicycle] count as driving.
enum Activity { vehicle, bicycle, other }

sealed class SensorEvent {
  const SensorEvent();
}

/// An Activity Recognition transition: entering or leaving [activity].
class ActivityTransition extends SensorEvent {
  const ActivityTransition(this.activity, {required this.entering});
  final Activity activity;
  final bool entering;
}

/// The audio mode moved into or out of a call (phone or VoIP).
class CallChanged extends SensorEvent {
  const CallChanged(this.onCall);
  final bool onCall;
}

/// Headphones (wired, USB or Bluetooth) were plugged in or taken off.
class HeadphonesChanged extends SensorEvent {
  const HeadphonesChanged(this.connected);
  final bool connected;
}

/// What another app on the phone is playing changed (null when stopped or nothing plays).
class MediaChanged extends SensorEvent {
  const MediaChanged(this.nowPlaying);
  final NowPlaying? nowPlaying;
}

class SensorSnapshot {
  const SensorSnapshot({this.onCall, this.headphones, this.activity, this.nowPlaying});
  final bool? onCall;
  final bool? headphones;

  /// The last activity transition seen since the process started, if any.
  final Activity? activity;

  /// What another app on the phone is playing right now, if media reporting is active.
  final NowPlaying? nowPlaying;
}

abstract interface class SensorBridge {
  Stream<SensorEvent> get events;
  Future<SensorSnapshot> snapshot();

  /// Whether the app may use activity recognition (`ACTIVITY_RECOGNITION`).
  Future<bool> activityPermitted();

  /// Asks for `ACTIVITY_RECOGNITION`. True when granted.
  Future<bool> requestActivityPermission();

  /// Starts or stops the transition updates. True when they are running.
  Future<bool> setActivityUpdates(bool on);

  /// Whether the app has notification access to read active media sessions.
  Future<bool> mediaPermitted();

  /// Opens Android's Notification Access settings so the user can allow reading media playback.
  Future<void> openMediaSettings();

  /// Starts or stops watching active media sessions. True when they are running.
  Future<bool> setMediaUpdates(bool on);
}

Activity _activity(Object? s) => switch (s) {
      'vehicle' => Activity.vehicle,
      'bicycle' => Activity.bicycle,
      _ => Activity.other,
    };

NowPlaying? _nowPlaying(Object? raw) {
  if (raw is! Map) return null;
  try {
    return NowPlaying.fromJson(raw);
  } on Object {
    return null;
  }
}

class PlatformSensorBridge implements SensorBridge {
  static const _methods = MethodChannel('app.rpchat.companion/sensors');
  static const _events = EventChannel('app.rpchat.companion/sensor-events');

  @override
  late final Stream<SensorEvent> events = _events.receiveBroadcastStream().map((e) {
    final m = e as Map;
    return switch (m['type']) {
      'activity' => ActivityTransition(_activity(m['activity']), entering: m['entering'] == true),
      'call' => CallChanged(m['on'] == true),
      'headphones' => HeadphonesChanged(m['on'] == true),
      'media' => MediaChanged(_nowPlaying(m['nowPlaying'])),
      _ => null,
    };
  }).where((e) => e != null).cast<SensorEvent>();

  @override
  Future<SensorSnapshot> snapshot() async {
    final m = await _methods.invokeMapMethod<String, Object?>('state') ?? const {};
    final a = m['activity'];
    return SensorSnapshot(
      onCall: m['onCall'] as bool?,
      headphones: m['headphones'] as bool?,
      activity: a == null ? null : _activity(a),
      nowPlaying: _nowPlaying(m['nowPlaying']),
    );
  }

  @override
  Future<bool> activityPermitted() async => await _methods.invokeMethod<bool>('activityPermitted') ?? false;

  @override
  Future<bool> requestActivityPermission() async => await _methods.invokeMethod<bool>('requestActivityPermission') ?? false;

  @override
  Future<bool> setActivityUpdates(bool on) async => await _methods.invokeMethod<bool>('setActivityUpdates', {'on': on}) ?? false;

  @override
  Future<bool> mediaPermitted() async => await _methods.invokeMethod<bool>('mediaPermitted') ?? false;

  @override
  Future<void> openMediaSettings() async => await _methods.invokeMethod<void>('openMediaSettings');

  @override
  Future<bool> setMediaUpdates(bool on) async => await _methods.invokeMethod<bool>('setMediaUpdates', {'on': on}) ?? false;
}
