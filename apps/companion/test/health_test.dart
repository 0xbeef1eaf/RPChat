// The health ability (Health Connect steps and workouts) and its switch.
import 'package:companion/src/abilities/health.dart';
import 'package:companion/src/core/calls.dart';
import 'package:companion/src/health/health_source.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

void main() {
  // Local time, so the day split is the phone's own days.
  final now = DateTime(2026, 12, 6, 12);

  HealthAbility ability(FakeHealthSource src, {bool on = true, bool ready = true}) =>
      HealthAbility(source: src, on: () => on, ready: () => ready, now: () => now);

  group('health.read', () {
    test('splits steps by local day, oldest first, with the total', () async {
      final src = FakeHealthSource();
      final since = DateTime(2026, 12, 5, 6);
      final r = await ability(src).call('read', {'since': since.toUtc().toIso8601String(), 'kinds': ['steps']}) as Map;
      expect(r['since'], since.toUtc().toIso8601String());
      expect(r.containsKey('workouts'), isFalse);
      // 6:00 → midnight is 18 h, midnight → noon is 12 h, at 100 steps an hour.
      expect(r['steps'], {
        'total': 3000,
        'days': [
          {'date': '2026-12-05', 'steps': 1800},
          {'date': '2026-12-06', 'steps': 1200},
        ],
      });
      expect(src.stepCalls.map((c) => c.$2), [DateTime(2026, 12, 6), now]);
    });

    test('workouts come oldest first, rounded, both kinds by default', () async {
      final src = FakeHealthSource()
        ..workoutList = [
          Workout(type: 'walking', start: DateTime.utc(2026, 12, 6, 8), end: DateTime.utc(2026, 12, 6, 8, 45), distanceKm: 3.14159),
          Workout(type: 'running', start: DateTime.utc(2026, 12, 5, 7), end: DateTime.utc(2026, 12, 5, 7, 30, 40), energyKcal: 301.6),
        ];
      final r = await ability(src).call('read', {'since': now.subtract(const Duration(days: 2)).toIso8601String()}) as Map;
      expect(r.containsKey('steps'), isTrue);
      expect(r['workouts'], [
        {'type': 'running', 'start': '2026-12-05T07:00:00.000Z', 'end': '2026-12-05T07:30:40.000Z', 'durationMin': 30, 'energyKcal': 302},
        {'type': 'walking', 'start': '2026-12-06T08:00:00.000Z', 'end': '2026-12-06T08:45:00.000Z', 'durationMin': 45, 'distanceKm': 3.14},
      ]);
    });

    test('sleep sessions come oldest first, rounded to 5 minutes, without stages', () async {
      final src = FakeHealthSource()
        ..sleepList = [
          SleepSession(start: DateTime.utc(2026, 12, 6, 0, 3, 10), end: DateTime.utc(2026, 12, 6, 7, 2)),
          SleepSession(start: DateTime.utc(2026, 12, 4, 22, 57), end: DateTime.utc(2026, 12, 5, 6, 33)),
          SleepSession(start: DateTime.utc(2026, 12, 5, 13), end: DateTime.utc(2026, 12, 5, 13)),
        ];
      final r = await ability(src).call('read', {'since': now.subtract(const Duration(days: 2)).toIso8601String(), 'kinds': ['sleep']}) as Map;
      expect(r.keys, unorderedEquals(['since', 'sleep']));
      expect(r['sleep'], [
        {'start': '2026-12-04T22:55:00.000Z', 'end': '2026-12-05T06:35:00.000Z', 'durationMin': 456},
        {'start': '2026-12-06T00:05:00.000Z', 'end': '2026-12-06T07:00:00.000Z', 'durationMin': 418},
      ]);
    });

    test('sleep without sleep access (given before sleep was added) is refused; steps still read', () async {
      final src = FakeHealthSource()..sleepGranted = false;
      final since = now.subtract(const Duration(hours: 1)).toIso8601String();
      expect(ability(src).call('read', {'since': since, 'kinds': ['steps', 'sleep']}),
          throwsA(isA<AbilityError>().having((e) => e.code, 'code', ErrorCodes.permissionDenied)));
      expect(await ability(src).call('read', {'since': since, 'kinds': ['steps']}), isA<Map>());
      expect(ability(src).enabled, isTrue);
    });

    test('since is moved up to 30 days back', () async {
      final src = FakeHealthSource();
      final r = await ability(src).call('read', {'since': '2020-01-01T00:00:00Z', 'kinds': ['workouts']}) as Map;
      expect(DateTime.parse(r['since'] as String), now.subtract(const Duration(days: 30)).toUtc());
    });

    test('refuses bad arguments, unknown methods, and reads while off or without access', () async {
      final src = FakeHealthSource();
      Future<Object?> read(Map<String, Object?> args, {bool on = true}) => ability(src, on: on).call('read', args);
      Matcher code(String c) => throwsA(isA<AbilityError>().having((e) => e.code, 'code', c));
      expect(read({}), code(ErrorCodes.invalidArgument));
      expect(read({'since': 'yesterday'}), code(ErrorCodes.invalidArgument));
      expect(read({'since': now.add(const Duration(hours: 1)).toIso8601String()}), code(ErrorCodes.invalidArgument));
      expect(read({'since': now.toIso8601String(), 'kinds': ['heart']}), code(ErrorCodes.invalidArgument));
      expect(read({'since': now.toIso8601String(), 'kinds': []}), code(ErrorCodes.invalidArgument));
      expect(ability(src).call('write', {}), code(ErrorCodes.capabilityUnknown));
      expect(read({'since': now.toIso8601String()}, on: false), code(ErrorCodes.permissionDenied));
      src.granted = false;
      expect(read({'since': now.toIso8601String()}), code(ErrorCodes.permissionDenied));
    });

    test('is offered only when switched on and ready', () {
      final src = FakeHealthSource();
      expect(ability(src).enabled, isTrue);
      expect(ability(src, on: false).enabled, isFalse);
      expect(ability(src, ready: false).enabled, isFalse);
    });
  });

  group('the health switch', () {
    late Harness h;
    tearDown(() => h.dispose());

    test('off by default; switching on asks Health Connect and offers health in a new hello', () async {
      final src = FakeHealthSource()..granted = false;
      h = await Harness.create(health: src);
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      expect((await hello).abilities, isNot(contains(healthAbility)));
      expect(h.core.healthAvailable, isTrue);
      await h.online();
      await h.settle();
      final again = h.desktop.next<HelloFrame>();
      expect(await h.core.setHealth(true), isTrue);
      expect(src.requests, 1);
      expect((await again).abilities, containsAll([healthAbility, notificationsAbility]));
    });

    test('access refused: stays off', () async {
      final src = FakeHealthSource()
        ..granted = false
        ..grantOnRequest = false;
      h = await Harness.create(health: src);
      await h.core.init();
      expect(await h.core.setHealth(true), isFalse);
      expect(h.core.settings.health, isFalse);
      expect(h.core.calls.abilities(), isNot(contains(healthAbility)));
    });

    test('no Health Connect: not offered, and the switch is hidden', () async {
      final src = FakeHealthSource()..installed = false;
      h = await Harness.create(health: src);
      await h.core.settings.load();
      await h.core.settings.update(health: true);
      await h.core.init();
      expect(h.core.healthAvailable, isFalse);
      expect(h.core.calls.abilities(), isNot(contains(healthAbility)));
    });
  });
}
