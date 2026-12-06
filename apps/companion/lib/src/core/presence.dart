/// The phone's presence: app in front, which conversation is on screen, screen on, battery.
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class Presence {
  const Presence({this.foreground = false, this.chatVisible, this.screenOn = true, this.battery});
  final bool foreground;

  /// The session on screen, or null. Only meaningful while [foreground].
  final String? chatVisible;
  final bool screenOn;
  final Battery? battery;

  /// What the desktop is told: a chat is only "visible" while the app is in front and the
  /// screen is on.
  String? get visibleSession => foreground && screenOn ? chatVisible : null;

  Presence copyWith({bool? foreground, String? Function()? chatVisible, bool? screenOn, Battery? battery}) => Presence(
        foreground: foreground ?? this.foreground,
        chatVisible: chatVisible != null ? chatVisible() : this.chatVisible,
        screenOn: screenOn ?? this.screenOn,
        battery: battery ?? this.battery,
      );

  PresenceFrame toFrame() =>
      PresenceFrame(seq: 0, foreground: foreground, chatVisible: visibleSession, screenOn: screenOn, battery: battery);

  PresenceEventData toEvent() =>
      PresenceEventData(foreground: foreground, chatVisible: visibleSession, screenOn: screenOn, battery: battery);

  /// Whether going from [old] to this is worth telling the desktop: any change in what is
  /// visible, or a battery change of 5 points or a change in charging.
  bool differsFrom(Presence old) {
    if (foreground != old.foreground || visibleSession != old.visibleSession || screenOn != old.screenOn) return true;
    final a = battery;
    final b = old.battery;
    if ((a == null) != (b == null)) return true;
    if (a == null || b == null) return false;
    return a.charging != b.charging || (a.level - b.level).abs() >= 0.05;
  }

  /// A change other than battery: the kind queued as an event while offline.
  bool visiblyDiffersFrom(Presence old) =>
      foreground != old.foreground || visibleSession != old.visibleSession || screenOn != old.screenOn;
}
