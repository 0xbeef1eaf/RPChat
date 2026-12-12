/// Steps, workouts and sleep sessions from Health Connect (the `health` plugin). Read only.
library;

import 'package:health/health.dart';

class Workout {
  const Workout({required this.type, required this.start, required this.end, this.energyKcal, this.distanceKm});

  /// Lower case, e.g. "running", "walking", "biking", "other".
  final String type;
  final DateTime start;
  final DateTime end;
  final double? energyKcal;
  final double? distanceKm;
}

/// One Health Connect sleep session (no stages).
class SleepSession {
  const SleepSession({required this.start, required this.end});
  final DateTime start;
  final DateTime end;
}

abstract interface class HealthSource {
  /// Health Connect is installed and usable here.
  Future<bool> available();

  /// Steps and workouts may be read: the access the health switch needs.
  Future<bool> permitted();

  /// Sleep sessions may be read too. Asked for with the rest but checked on its own, so access
  /// given before sleep was added still reads steps and workouts.
  Future<bool> sleepPermitted();

  /// Opens Health Connect's permission screen for steps, workouts and sleep. True when steps and
  /// workouts were granted (the user may leave sleep out).
  Future<bool> requestPermission();

  Future<int> steps(DateTime from, DateTime to);
  Future<List<Workout>> workouts(DateTime from, DateTime to);

  /// The sessions that start in [from]..[to].
  Future<List<SleepSession>> sleep(DateTime from, DateTime to);
}

class HealthConnectSource implements HealthSource {
  HealthConnectSource();

  static const _types = [HealthDataType.STEPS, HealthDataType.WORKOUT];
  static const _sleep = [HealthDataType.SLEEP_SESSION];
  final Health _health = Health();
  bool _configured = false;

  Future<void> _configure() async {
    if (_configured) return;
    await _health.configure();
    _configured = true;
  }

  @override
  Future<bool> available() async {
    try {
      await _configure();
      return await _health.getHealthConnectSdkStatus() == HealthConnectSdkStatus.sdkAvailable;
    } on Object {
      return false;
    }
  }

  @override
  Future<bool> permitted() async {
    try {
      await _configure();
      return await _health.hasPermissions(_types) == true;
    } on Object {
      return false;
    }
  }

  @override
  Future<bool> sleepPermitted() async {
    try {
      await _configure();
      return await _health.hasPermissions(_sleep) == true;
    } on Object {
      return false;
    }
  }

  @override
  Future<bool> requestPermission() async {
    await _configure();
    // One screen for all three. requestAuthorization is true only when every one was granted, so
    // check the two the switch needs on their own.
    await _health.requestAuthorization([..._types, ..._sleep]);
    return permitted();
  }

  @override
  Future<int> steps(DateTime from, DateTime to) async {
    await _configure();
    return _health.getTotalStepsInInterval(from, to);
  }

  @override
  Future<List<Workout>> workouts(DateTime from, DateTime to) async {
    await _configure();
    final points = await _health.getHealthDataFromTypes(types: const [HealthDataType.WORKOUT], startTime: from, endTime: to);
    return [
      for (final p in points)
        if (p.value case final WorkoutHealthValue w)
          Workout(
            type: w.workoutActivityType.name.toLowerCase(),
            start: p.dateFrom,
            end: p.dateTo,
            energyKcal: w.totalEnergyBurned?.toDouble(),
            distanceKm: w.totalDistance == null ? null : w.totalDistance! / 1000,
          ),
    ];
  }

  @override
  Future<List<SleepSession>> sleep(DateTime from, DateTime to) async {
    await _configure();
    final points = await _health.getHealthDataFromTypes(types: _sleep, startTime: from, endTime: to);
    return [for (final p in points) SleepSession(start: p.dateFrom, end: p.dateTo)];
  }
}
