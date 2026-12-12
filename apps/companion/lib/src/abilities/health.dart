/// `health.read`: steps, workouts and sleep sessions from Health Connect (`sdk.phone.health`). Off by default; the
/// user switches it on in Settings and grants access in Health Connect. Not offered at all when
/// Health Connect is missing or access was not granted.
library;

import '../health/health_source.dart';
import 'ability.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const healthAbility = 'health';

/// Health Connect only gives 30 days without the history permission; the desktop asks for no more.
const healthMaxDays = 30;
const _kinds = {'steps', 'workouts', 'sleep'};

class HealthAbility implements Ability {
  HealthAbility({required this.source, required this.on, required this.ready, DateTime Function()? now})
      : _now = now ?? DateTime.now;

  final HealthSource source;

  /// The user's switch.
  final bool Function() on;

  /// Health Connect is installed and access was granted (checked when the app starts and when the
  /// switch changes).
  final bool Function() ready;
  final DateTime Function() _now;

  @override
  String get name => healthAbility;

  @override
  bool get enabled => on() && ready();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method != 'read') throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
    if (!enabled) throw const AbilityError(ErrorCodes.permissionDenied, 'health data is switched off on the phone');
    final now = _now();
    final since = _since(args['since'], now);
    final kinds = _kindsOf(args['kinds']);
    if (!await source.permitted()) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'Health Connect access was taken back on the phone');
    }
    if (kinds.contains('sleep') && !await source.sleepPermitted()) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'Health Connect has not given the phone access to sleep (Settings → Health)');
    }
    try {
      return {
        'since': since.toUtc().toIso8601String(),
        if (kinds.contains('steps')) 'steps': await _steps(since, now),
        if (kinds.contains('workouts')) 'workouts': await _workouts(since, now),
        if (kinds.contains('sleep')) 'sleep': await _sleep(since, now),
      };
    } on AbilityError {
      rethrow;
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'Health Connect could not be read: $e');
    }
  }

  DateTime _since(Object? v, DateTime now) {
    final t = v is String ? DateTime.tryParse(v) : null;
    if (t == null) throw const AbilityError(ErrorCodes.invalidArgument, 'since must be an ISO time');
    if (t.isAfter(now)) throw const AbilityError(ErrorCodes.invalidArgument, 'since must not be in the future');
    final floor = now.subtract(const Duration(days: healthMaxDays));
    return t.isBefore(floor) ? floor : t;
  }

  Set<String> _kindsOf(Object? v) {
    if (v == null) return _kinds;
    if (v is! List || v.isEmpty || v.any((k) => !_kinds.contains(k))) {
      throw const AbilityError(ErrorCodes.invalidArgument, 'kinds must be a non-empty list of "steps", "workouts" and "sleep"');
    }
    return {for (final k in v) k as String};
  }

  /// One entry per local day, oldest first; the first and last days are partial.
  Future<Map<String, Object?>> _steps(DateTime since, DateTime now) async {
    final days = <Map<String, Object?>>[];
    var total = 0;
    var from = since.toLocal();
    final end = now.toLocal();
    while (from.isBefore(end)) {
      final midnight = DateTime(from.year, from.month, from.day + 1);
      final to = midnight.isBefore(end) ? midnight : end;
      final n = await source.steps(from, to);
      total += n;
      days.add({'date': _date(from), 'steps': n});
      from = to;
    }
    return {'total': total, 'days': days};
  }

  Future<List<Map<String, Object?>>> _workouts(DateTime since, DateTime now) async {
    final list = await source.workouts(since, now)
      ..sort((a, b) => a.start.compareTo(b.start));
    return [
      for (final w in list.take(100))
        {
          'type': w.type,
          'start': w.start.toUtc().toIso8601String(),
          'end': w.end.toUtc().toIso8601String(),
          'durationMin': w.end.difference(w.start).inMinutes,
          if (w.energyKcal != null) 'energyKcal': w.energyKcal!.round(),
          if (w.distanceKm != null) 'distanceKm': (w.distanceKm! * 100).round() / 100,
        },
    ];
  }

  /// Sessions that start in the window, oldest first (at most 100), times rounded to 5 minutes.
  Future<List<Map<String, Object?>>> _sleep(DateTime since, DateTime now) async {
    final list = await source.sleep(since, now)
      ..sort((a, b) => a.start.compareTo(b.start));
    return [
      for (final s in list.where((s) => s.end.isAfter(s.start)).take(100))
        {
          'start': _round5(s.start).toIso8601String(),
          'end': _round5(s.end).toIso8601String(),
          'durationMin': s.end.difference(s.start).inMinutes,
        },
    ];
  }

  /// To the nearest 5 minutes, in UTC.
  static DateTime _round5(DateTime t) {
    const step = 5 * 60 * 1000;
    final ms = t.millisecondsSinceEpoch;
    return DateTime.fromMillisecondsSinceEpoch(((ms + step ~/ 2) ~/ step) * step, isUtc: true);
  }

  static String _date(DateTime d) =>
      '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';
}
