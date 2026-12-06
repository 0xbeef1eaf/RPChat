/// Steps and workouts from Health Connect (the `health` plugin). Read only.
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

abstract interface class HealthSource {
  /// Health Connect is installed and usable here.
  Future<bool> available();

  /// Steps and workouts may be read.
  Future<bool> permitted();

  /// Opens Health Connect's permission screen. True when both reads were granted.
  Future<bool> requestPermission();

  Future<int> steps(DateTime from, DateTime to);
  Future<List<Workout>> workouts(DateTime from, DateTime to);
}

class HealthConnectSource implements HealthSource {
  HealthConnectSource();

  static const _types = [HealthDataType.STEPS, HealthDataType.WORKOUT];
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
  Future<bool> requestPermission() async {
    await _configure();
    return _health.requestAuthorization(_types);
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
}
