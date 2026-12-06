/// `vibrate.play` / `vibrate.stop`: patterns on the phone's own vibrator (`sdk.phone.vibrate`),
/// the same `{ strength, durationMs }` steps as `sdk.toys.pattern`.
///
/// The phone enforces its own cap on the total running time (Settings → Vibration), so a
/// desktop asking for more still cannot exceed it.
library;

import 'dart:async';

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import 'ability.dart';
import 'args.dart';

const vibrateAbility = 'vibrate';

/// Shortest step, ms: below this a vibrator motor cannot follow.
const vibrateStepMinMs = 50;
const vibrateMaxSteps = 100;

/// The choices for the cap in the settings, ms.
const vibrateCapChoices = [10000, 30000, 60000, 120000];

class VibrateStep {
  const VibrateStep(this.strength, this.durationMs);
  final double strength;
  final int durationMs;
  Map<String, Object?> toJson() => {'strength': strength, 'durationMs': durationMs};
}

/// The waveform that really plays after the cap: Android timings and amplitudes.
class Waveform {
  const Waveform(this.timings, this.amplitudes, this.durationMs, this.clamped);
  final List<int> timings;
  final List<int> amplitudes;
  final int durationMs;
  final bool clamped;
}

/// Pure: steps × plays (null = loop until the cap), cut at [maxMs]. Strengths become 0..255, or
/// on/off (255/0) without amplitude control. A loop that reaches the cap is not "clamped"
/// (looping until the cap is what it asked for), the same rule as the desktop's toys.
Waveform buildWaveform(List<VibrateStep> steps, int? plays, int maxMs, {required bool amplitude}) {
  final timings = <int>[];
  final amps = <int>[];
  var total = 0;
  var play = 0;
  final cycle = steps.fold<int>(0, (s, x) => s + x.durationMs);
  final requested = plays == null ? null : cycle * plays;
  outer:
  while (plays == null || play < plays) {
    for (final s in steps) {
      final left = maxMs - total;
      if (left <= 0) break outer;
      final d = s.durationMs < left ? s.durationMs : left;
      final a = amplitude ? (s.strength * 255).round().clamp(0, 255) : (s.strength > 0 ? 255 : 0);
      if (amps.isNotEmpty && amps.last == a) {
        timings[timings.length - 1] += d;
      } else {
        timings.add(d);
        amps.add(a);
      }
      total += d;
    }
    play++;
  }
  return Waveform(timings, amps, total, requested != null && requested > total);
}

class VibrateAbility with AbilityHooks implements Ability {
  VibrateAbility({required this.phone, required this.caps, required this.on, required this.maxMs, required this.drivingGuard});

  final PhoneActions phone;
  final PhoneCaps Function() caps;

  /// The user's switch.
  final bool Function() on;

  /// The user's cap on one run, ms.
  final int Function() maxMs;
  final DrivingGuard drivingGuard;

  Timer? _end;
  bool _playing = false;

  bool get playing => _playing;

  @override
  String get name => vibrateAbility;

  @override
  bool get enabled => on() && caps().hasVibrator;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'play':
        return _play(args);
      case 'stop':
        final was = _playing;
        await _stop();
        return {'stopped': was};
      default:
        unknownMethod(name, method);
    }
  }

  Future<Object?> _play(Map<String, Object?> args) async {
    if (!on()) switchedOff('Vibration from the desktop');
    if (!caps().hasVibrator) throw const AbilityError(ErrorCodes.capabilityFailed, 'this phone has no vibrator', details: {'reason': 'no-vibrator'});
    drivingGuard.check(name);
    final steps = _steps(args['steps']);
    final repeat = args['repeat'];
    final int? plays = switch (repeat) {
      null || false => 1,
      true => null,
      num n when n == n.roundToDouble() && n >= 1 && n <= 10000 => n.toInt(),
      _ => invalid('repeat must be true, false or a whole number of plays from 1'),
    };
    final cap = maxMs().clamp(1000, 600000);
    final amplitude = caps().amplitudeControl;
    final w = buildWaveform(steps, plays, cap, amplitude: amplitude);
    try {
      await phone.vibrate(w.timings, w.amplitudes);
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the vibration could not start: $e');
    }
    _playing = true;
    _end?.cancel();
    _end = Timer(Duration(milliseconds: w.durationMs), () => _playing = false);
    return {'durationMs': w.durationMs, 'clamped': w.clamped, 'amplitude': amplitude, 'maxMs': cap};
  }

  List<VibrateStep> _steps(Object? raw) {
    if (raw is! List || raw.isEmpty || raw.length > vibrateMaxSteps) {
      invalid('steps must be a list of 1..$vibrateMaxSteps { strength, durationMs }');
    }
    return [
      for (final (i, s) in raw.indexed)
        if (s is Map)
          VibrateStep(
            switch (s['strength']) {
              num v when v.isFinite && v >= 0 && v <= 1 => v.toDouble(),
              _ => invalid('steps[$i].strength must be a number from 0 to 1'),
            },
            switch (s['durationMs']) {
              num v when v.isFinite && v > 0 => v.round() < vibrateStepMinMs ? vibrateStepMinMs : v.round(),
              _ => invalid('steps[$i].durationMs must be a positive number of milliseconds'),
            },
          )
        else
          invalid('steps[$i] must be { strength, durationMs }'),
    ];
  }

  Future<void> _stop() async {
    _end?.cancel();
    _end = null;
    _playing = false;
    await phone.cancelVibration();
  }

  @override
  Future<void> onSafeStop() => _stop();
}
