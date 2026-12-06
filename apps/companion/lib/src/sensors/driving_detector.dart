/// Decides "driving" from activity recognition transitions, or from speed readings when activity
/// recognition is off. Pure logic with an explicit clock, so tests drive it directly.
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show DrivingSource;

import 'sensor_bridge.dart';
import 'speed_source.dart';

class DrivingReading {
  const DrivingReading(this.driving, this.source);
  static const unknown = DrivingReading(null, null);

  /// null: unknown.
  final bool? driving;
  final DrivingSource? source;

  @override
  bool operator ==(Object other) => other is DrivingReading && other.driving == driving && other.source == source;

  @override
  int get hashCode => Object.hash(driving, source);

  @override
  String toString() => 'DrivingReading($driving, ${source?.wire})';
}

class DrivingDetector {
  DrivingDetector({
    this.fastMetersPerSecond = 25 / 3.6,
    this.startAfterMs = 60 * 1000,
    this.endAfterMs = 3 * 60 * 1000,
    this.staleAfterMs = 5 * 60 * 1000,
  });

  /// About 25 km/h: faster than running, slower than any drive outside a traffic jam.
  final double fastMetersPerSecond;

  /// Fast for this long (every reading in between fast) before it counts as driving.
  final int startAfterMs;

  /// No fast reading for this long ends the drive (traffic lights and jams stay inside it).
  final int endAfterMs;

  /// No reading at all for this long: unknown again.
  final int staleAfterMs;

  /// Which input counts: activity recognition, speed, or nothing (driving detection off).
  DrivingSource? mode;

  bool? _activity;
  int? _fastSince;
  int? _lastFastAt;
  int? _lastSampleAt;
  bool _speedDriving = false;

  /// Forgets everything (switched off, or the mode changed).
  void reset() {
    _activity = null;
    _fastSince = null;
    _lastFastAt = null;
    _lastSampleAt = null;
    _speedDriving = false;
  }

  void onActivity(ActivityTransition t) {
    final moving = t.activity == Activity.vehicle || t.activity == Activity.bicycle;
    if (moving) {
      _activity = t.entering;
    } else if (t.entering) {
      // Walking, running or still: not in a vehicle.
      _activity = false;
    }
  }

  /// Seeds the state from the last transition the phone saw (after a restart of the Dart side).
  void seedActivity(Activity? a) {
    if (a == null || _activity != null) return;
    _activity = a == Activity.vehicle || a == Activity.bicycle;
  }

  void onSpeed(SpeedSample s) {
    _lastSampleAt = s.at;
    if (s.metersPerSecond >= fastMetersPerSecond) {
      _fastSince ??= s.at;
      _lastFastAt = s.at;
    } else {
      _fastSince = null;
    }
  }

  DrivingReading read(int now) {
    switch (mode) {
      case null:
        return DrivingReading.unknown;
      case DrivingSource.activity:
        final a = _activity;
        return a == null ? DrivingReading.unknown : DrivingReading(a, DrivingSource.activity);
      case DrivingSource.speed:
        final last = _lastSampleAt;
        if (last == null || now - last > staleAfterMs) {
          _speedDriving = false;
          return DrivingReading.unknown;
        }
        final fastSince = _fastSince;
        final lastFast = _lastFastAt;
        if (!_speedDriving && fastSince != null && lastFast != null && lastFast - fastSince >= startAfterMs) {
          _speedDriving = true;
        } else if (_speedDriving && (lastFast == null || now - lastFast >= endAfterMs)) {
          _speedDriving = false;
        }
        return DrivingReading(_speedDriving, DrivingSource.speed);
    }
  }
}
