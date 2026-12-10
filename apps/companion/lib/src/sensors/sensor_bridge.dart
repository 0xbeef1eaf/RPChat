/// The Kotlin side of the phone sensors (`SensorsChannel.kt`): activity recognition transitions,
/// the audio mode (on a call), the audio outputs (headphones) and active media playback. Screen
/// on/off comes from the device bridge, which already had it.
library;

import 'package:flutter/services.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show NowPlaying, PhoneNotificationEventData, PhoneNotificationRemovedEventData;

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

/// Another app posted a notification on the phone (when notification forwarding is switched on).
class NotificationReceived extends SensorEvent {
  const NotificationReceived(this.notification);
  final PhoneNotificationEventData notification;
}

/// A notification disappeared from the phone (tapped, dismissed, or cleared by its app).
class NotificationRemoved extends SensorEvent {
  const NotificationRemoved(this.notification);
  final PhoneNotificationRemovedEventData notification;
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

  /// Whether the app has notification access to read notifications from other apps.
  Future<bool> notificationsPermitted();

  /// Opens Android's Notification Access settings so the user can allow reading notifications.
  Future<void> openNotificationSettings();

  /// Starts or stops forwarding notifications from other apps. True when active and permitted.
  Future<bool> setNotificationUpdates(bool on);

  /// Active notifications currently shown on the phone (from other apps).
  Future<List<PhoneNotificationEventData>> activeNotifications();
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

PhoneNotificationEventData? _phoneNotification(Object? raw) {
  if (raw is! Map) return null;
  try {
    return PhoneNotificationEventData.fromJson(raw);
  } on Object {
    return null;
  }
}

NotificationReceived? _notificationEvent(Object? raw) {
  final n = _phoneNotification(raw);
  return n == null ? null : NotificationReceived(n);
}

PhoneNotificationRemovedEventData? _phoneNotificationRemoved(Object? raw) {
  if (raw is! Map) return null;
  try {
    return PhoneNotificationRemovedEventData.fromJson(raw);
  } on Object {
    return null;
  }
}

NotificationRemoved? _notificationRemovedEvent(Object? raw) {
  final n = _phoneNotificationRemoved(raw);
  return n == null ? null : NotificationRemoved(n);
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
      'notification' => _notificationEvent(m['notification']),
      'notification-removed' => _notificationRemovedEvent(m['notification']),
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

  @override
  Future<bool> notificationsPermitted() async => await _methods.invokeMethod<bool>('notificationsPermitted') ?? false;

  @override
  Future<void> openNotificationSettings() async => await _methods.invokeMethod<void>('openNotificationSettings');

  @override
  Future<bool> setNotificationUpdates(bool on) async => await _methods.invokeMethod<bool>('setNotificationUpdates', {'on': on}) ?? false;

  @override
  Future<List<PhoneNotificationEventData>> activeNotifications() async {
    final raw = await _methods.invokeListMethod<Object?>('activeNotifications') ?? const [];
    return [
      for (final item in raw) ?_phoneNotification(item),
    ];
  }
}
