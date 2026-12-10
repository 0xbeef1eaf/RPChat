/// The phone's sensors for presence: driving, on a call, headphones, and media playback. Changes
/// go out debounced, and only when something changed. The driving guard follows driving at once,
/// without the debounce.
library;

import 'dart:async';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show DrivingSource, NowPlaying, PhoneNotificationEventData, PhoneNotificationRemovedEventData;

import '../core/driving_guard.dart';
import 'driving_detector.dart';
import 'sensor_bridge.dart';
import 'speed_source.dart';

bool _sameNowPlaying(NowPlaying? a, NowPlaying? b) =>
    a?.title == b?.title &&
    a?.artist == b?.artist &&
    a?.album == b?.album &&
    a?.app == b?.app &&
    a?.status == b?.status &&
    a?.positionMs == b?.positionMs &&
    a?.durationMs == b?.durationMs;

class SensorState {
  const SensorState({this.driving, this.drivingSource, this.onCall, this.headphones, this.nowPlaying});
  final bool? driving;
  final DrivingSource? drivingSource;
  final bool? onCall;
  final bool? headphones;
  final NowPlaying? nowPlaying;

  SensorState copyWith({
    DrivingReading? driving,
    bool? onCall,
    bool? headphones,
    NowPlaying? Function()? nowPlaying,
  }) =>
      SensorState(
        driving: driving != null ? driving.driving : this.driving,
        drivingSource: driving != null ? driving.source : drivingSource,
        onCall: onCall ?? this.onCall,
        headphones: headphones ?? this.headphones,
        nowPlaying: nowPlaying != null ? nowPlaying() : this.nowPlaying,
      );

  @override
  bool operator ==(Object other) =>
      other is SensorState &&
      other.driving == driving &&
      other.drivingSource == drivingSource &&
      other.onCall == onCall &&
      other.headphones == headphones &&
      _sameNowPlaying(other.nowPlaying, nowPlaying);

  @override
  int get hashCode => Object.hash(
        driving,
        drivingSource,
        onCall,
        headphones,
        nowPlaying?.title,
        nowPlaying?.artist,
        nowPlaying?.album,
        nowPlaying?.app,
        nowPlaying?.status,
        nowPlaying?.positionMs,
        nowPlaying?.durationMs,
      );

  @override
  String toString() =>
      'SensorState(driving: $driving ${drivingSource?.wire}, onCall: $onCall, headphones: $headphones, nowPlaying: ${nowPlaying?.title} ${nowPlaying?.status.wire})';
}

/// How driving is detected right now, for the settings screen.
enum DrivingMode {
  off,

  /// Activity recognition (the permission is granted and updates run).
  activity,

  /// Speed from location: activity recognition was refused.
  speed,

  /// Switched on, but neither permission was granted.
  noPermission,
}

/// How media playback reporting is working right now, for the settings screen.
enum MediaMode {
  off,

  /// Notification access is granted and media sessions are being watched.
  active,

  /// Switched on, but notification access is not granted yet.
  noPermission,
}

/// How phone notification forwarding is working right now, for the settings screen.
enum NotificationForwardMode {
  off,

  /// Notification access is granted and notifications from other apps are forwarded.
  active,

  /// Switched on, but notification access is not granted yet.
  noPermission,
}

class PhoneSensors {
  PhoneSensors({
    required this.bridge,
    required this.speed,
    DrivingDetector? detector,
    int Function()? now,
    this.debounce = const Duration(seconds: 2),
    this.tick = const Duration(seconds: 15),
  })  : detector = detector ?? DrivingDetector(),
        _now = now ?? (() => DateTime.now().millisecondsSinceEpoch);

  final SensorBridge bridge;
  final SpeedSource speed;
  final DrivingDetector detector;
  final Duration debounce;

  /// How often the speed fallback is looked at again without a new reading (stale, end of a drive).
  final Duration tick;
  final int Function() _now;

  /// Abilities consult it (`AbilityContext.drivingGuard`).
  final DrivingGuard guard = DrivingGuard();

  final _changes = StreamController<SensorState>.broadcast();
  final _notifications = StreamController<PhoneNotificationEventData>.broadcast();
  final _notificationsRemoved = StreamController<PhoneNotificationRemovedEventData>.broadcast();
  SensorState _raw = const SensorState();
  SensorState _sent = const SensorState();
  DrivingMode _mode = DrivingMode.off;
  MediaMode _mediaMode = MediaMode.off;
  NotificationForwardMode _notificationMode = NotificationForwardMode.off;
  bool _speedAllowed = false;
  bool _started = false;
  Timer? _debounce;
  Timer? _ticker;
  StreamSubscription<SensorEvent>? _events;
  StreamSubscription<SpeedSample>? _speedSub;

  /// The debounced state: what the desktop was last told.
  SensorState get state => _sent;

  /// The state right now, before the debounce.
  SensorState get current => _raw;
  DrivingMode get mode => _mode;
  MediaMode get mediaMode => _mediaMode;
  NotificationForwardMode get notificationMode => _notificationMode;

  /// Debounced changes.
  Stream<SensorState> get changes => _changes.stream;

  /// Incoming phone notifications from other apps (not debounced).
  Stream<PhoneNotificationEventData> get notifications => _notifications.stream;

  /// Disappeared phone notifications (tapped, dismissed, or cleared by their app).
  Stream<PhoneNotificationRemovedEventData> get notificationsRemoved => _notificationsRemoved.stream;

  Future<void> start({required bool drivingDetection, bool mediaPlayback = false, bool phoneNotifications = false}) async {
    if (_started) return;
    _started = true;
    _events = bridge.events.listen(_onEvent, onError: (Object _) {});
    try {
      final s = await bridge.snapshot();
      _raw = _raw.copyWith(onCall: s.onCall, headphones: s.headphones);
      detector.seedActivity(s.activity);
    } on Object {
      // Unknown stays unknown.
    }
    _sent = _raw;
    await setDrivingDetection(drivingDetection);
    if (mediaPlayback) {
      await setMediaPlayback(true);
      _debounce?.cancel();
      _sent = _raw;
    }
    if (phoneNotifications) {
      await setPhoneNotifications(true);
    }
  }

  /// Switches media playback reporting on or off.
  Future<MediaMode> setMediaPlayback(bool on) async {
    if (!on) {
      await _safe(() => bridge.setMediaUpdates(false), false);
      _mediaMode = MediaMode.off;
      _set(_raw.copyWith(nowPlaying: () => null));
      return _mediaMode;
    }
    final active = await _safe(() => bridge.setMediaUpdates(true), false);
    _mediaMode = active ? MediaMode.active : MediaMode.noPermission;
    if (active) {
      try {
        final s = await bridge.snapshot();
        _set(_raw.copyWith(nowPlaying: () => s.nowPlaying));
      } on Object {
        // Wait for the next media event.
      }
    } else {
      _set(_raw.copyWith(nowPlaying: () => null));
    }
    return _mediaMode;
  }

  /// Re-checks notification access (e.g. after returning from Android settings).
  Future<MediaMode> refreshMediaAccess(bool wantOn) async {
    if (!wantOn) return _mediaMode;
    return setMediaPlayback(true);
  }

  Future<void> openMediaSettings() => _safe(bridge.openMediaSettings, null);

  /// Switches forwarding of notifications from other apps on or off.
  Future<NotificationForwardMode> setPhoneNotifications(bool on) async {
    if (!on) {
      await _safe(() => bridge.setNotificationUpdates(false), false);
      _notificationMode = NotificationForwardMode.off;
      return _notificationMode;
    }
    final active = await _safe(() => bridge.setNotificationUpdates(true), false);
    _notificationMode = active ? NotificationForwardMode.active : NotificationForwardMode.noPermission;
    return _notificationMode;
  }

  /// Re-checks notification access (e.g. after returning from Android settings).
  Future<NotificationForwardMode> refreshNotificationAccess(bool wantOn) async {
    if (!wantOn) return _notificationMode;
    return setPhoneNotifications(true);
  }

  Future<void> openNotificationSettings() => _safe(bridge.openNotificationSettings, null);

  /// Active notifications currently shown on the phone (empty while off or without access).
  Future<List<PhoneNotificationEventData>> activeNotifications() async {
    if (_notificationMode != NotificationForwardMode.active) return const [];
    return _safe(bridge.activeNotifications, const <PhoneNotificationEventData>[]);
  }

  /// Switches driving detection on or off. With [ask], asks for the permissions it needs:
  /// activity recognition first, location only when that is refused.
  Future<DrivingMode> setDrivingDetection(bool on, {bool ask = false}) async {
    detector.reset();
    await _stopSpeed();
    if (!on) {
      await _safe(() => bridge.setActivityUpdates(false), false);
      _setMode(DrivingMode.off);
      return _mode;
    }
    var activity = await _safe(bridge.activityPermitted, false);
    if (!activity && ask) activity = await _safe(bridge.requestActivityPermission, false);
    if (activity && await _safe(() => bridge.setActivityUpdates(true), false)) {
      _setMode(DrivingMode.activity);
      return _mode;
    }
    final location = await speed.permitted(ask: ask);
    _setMode(location ? DrivingMode.speed : DrivingMode.noPermission);
    _applySpeed();
    return _mode;
  }

  /// Whether speed readings may run: the app is in front or the background service runs.
  void setSpeedAllowed(bool allowed) {
    if (_speedAllowed == allowed) return;
    _speedAllowed = allowed;
    _applySpeed();
  }

  void _setMode(DrivingMode m) {
    _mode = m;
    detector.mode = switch (m) {
      DrivingMode.activity => DrivingSource.activity,
      DrivingMode.speed => DrivingSource.speed,
      _ => null,
    };
    _evaluate();
  }

  void _applySpeed() {
    final want = _mode == DrivingMode.speed && _speedAllowed;
    if (want && _speedSub == null) {
      _speedSub = speed.samples().listen((s) {
        detector.onSpeed(s);
        _evaluate();
      }, onError: (Object _) {});
      _ticker = Timer.periodic(tick, (_) => _evaluate());
    } else if (!want && _speedSub != null) {
      unawaited(_stopSpeed());
    }
  }

  Future<void> _stopSpeed() async {
    _ticker?.cancel();
    _ticker = null;
    final s = _speedSub;
    _speedSub = null;
    await s?.cancel();
  }

  void _onEvent(SensorEvent e) {
    switch (e) {
      case ActivityTransition():
        detector.onActivity(e);
        _evaluate();
      case CallChanged(:final onCall):
        _set(_raw.copyWith(onCall: onCall));
      case HeadphonesChanged(:final connected):
        _set(_raw.copyWith(headphones: connected));
      case MediaChanged(:final nowPlaying):
        if (_mediaMode == MediaMode.active) _set(_raw.copyWith(nowPlaying: () => nowPlaying));
      case NotificationReceived(:final notification):
        if (_notificationMode == NotificationForwardMode.active) _notifications.add(notification);
      case NotificationRemoved(:final notification):
        if (_notificationMode == NotificationForwardMode.active) _notificationsRemoved.add(notification);
    }
  }

  /// Looks at driving again (a new reading, a tick, a mode change).
  void _evaluate() => _set(_raw.copyWith(driving: detector.read(_now())));

  void _set(SensorState next) {
    if (next == _raw) return;
    _raw = next;
    guard.update(next.driving);
    _debounce?.cancel();
    _debounce = Timer(debounce, () {
      if (_raw == _sent) return;
      _sent = _raw;
      _changes.add(_sent);
    });
  }

  Future<T> _safe<T>(Future<T> Function() f, T fallback) async {
    try {
      return await f();
    } on Object {
      return fallback;
    }
  }

  Future<void> dispose() async {
    _debounce?.cancel();
    await _stopSpeed();
    await _events?.cancel();
    await _changes.close();
    await _notifications.close();
    await _notificationsRemoved.close();
  }
}
