/// The phone's presence: app in front, which conversation is on screen, screen on, battery, and
/// the sensors (driving, on a call, headphones).
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../sensors/phone_sensors.dart';

class Presence {
  const Presence({
    this.foreground = false,
    this.chatVisible,
    this.screenOn = true,
    this.battery,
    this.sensors = const SensorState(),
  });
  final bool foreground;

  /// The session on screen, or null. Only meaningful while [foreground].
  final String? chatVisible;
  final bool screenOn;
  final Battery? battery;

  /// Driving, on a call, headphones; null fields are unknown and left out of the frame.
  final SensorState sensors;

  /// What the desktop is told: a chat is only "visible" while the app is in front and the
  /// screen is on.
  String? get visibleSession => foreground && screenOn ? chatVisible : null;

  Presence copyWith({bool? foreground, String? Function()? chatVisible, bool? screenOn, Battery? battery, SensorState? sensors}) => Presence(
        foreground: foreground ?? this.foreground,
        chatVisible: chatVisible != null ? chatVisible() : this.chatVisible,
        screenOn: screenOn ?? this.screenOn,
        battery: battery ?? this.battery,
        sensors: sensors ?? this.sensors,
      );

  DrivingSource? get _drivingSource => sensors.driving == null ? null : sensors.drivingSource;

  PresenceFrame toFrame() => PresenceFrame(
        seq: 0,
        foreground: foreground,
        chatVisible: visibleSession,
        screenOn: screenOn,
        battery: battery,
        driving: sensors.driving,
        drivingSource: _drivingSource,
        onCall: sensors.onCall,
        headphones: sensors.headphones,
        nowPlaying: sensors.nowPlaying,
      );

  PresenceEventData toEvent() => PresenceEventData(
        foreground: foreground,
        chatVisible: visibleSession,
        screenOn: screenOn,
        battery: battery,
        driving: sensors.driving,
        drivingSource: _drivingSource,
        onCall: sensors.onCall,
        headphones: sensors.headphones,
        nowPlaying: sensors.nowPlaying,
      );

  /// Whether going from [old] to this is worth telling the desktop: any change in what is
  /// visible or in the sensors, or a battery change of 5 points or a change in charging.
  bool differsFrom(Presence old) {
    if (visiblyDiffersFrom(old)) return true;
    final a = battery;
    final b = old.battery;
    if ((a == null) != (b == null)) return true;
    if (a == null || b == null) return false;
    return a.charging != b.charging || (a.level - b.level).abs() >= 0.05;
  }

  /// A change other than battery: the kind queued as an event while offline.
  bool visiblyDiffersFrom(Presence old) =>
      foreground != old.foreground || visibleSession != old.visibleSession || screenOn != old.screenOn || sensors != old.sensors;
}
