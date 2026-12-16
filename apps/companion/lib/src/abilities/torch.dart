/// `torch`: the camera's light in on/off steps (`sdk.phone.torch({ pattern, repeat })`,
/// `stopTorch`). Refused while driving; Stop turns it off. A run never lasts more than ten minutes.
library;

import 'dart:async';

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import '../device/phone_extras.dart';
import 'ability.dart';
import 'args.dart';

const torchAbility = 'torch';
const torchMaxSteps = 100;
const torchStepMinMs = 50;
const torchStepMaxMs = 10000;
const torchMaxRunMs = 600000;

class TorchAbility with AbilityHooks implements Ability {
  TorchAbility({required this.extras, required this.caps, required this.on, required this.drivingGuard});

  final PhoneExtras extras;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  Timer? _end;

  @override
  String get name => torchAbility;

  @override
  bool get enabled => on() && caps().torch;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'play':
        if (!on()) switchedOff('The torch');
        if (!caps().torch) notPermitted('this phone has no torch', 'unsupported');
        drivingGuard.check(name);
        final raw = args['pattern'];
        if (raw is! List || raw.isEmpty || raw.length > torchMaxSteps) invalid('pattern must be a list of 1..$torchMaxSteps { on, ms }');
        final steps = <TorchStep>[];
        for (final (i, s) in raw.indexed) {
          if (s is! Map || s['on'] is! bool || s['ms'] is! num) invalid('pattern[$i] must be { on: boolean, ms: number }');
          steps.add((on: s['on'] as bool, ms: (s['ms'] as num).round().clamp(torchStepMinMs, torchStepMaxMs)));
        }
        final repeat = intArg(args, 'repeat', min: 0, max: 10000) ?? 1;
        final once = steps.fold<int>(0, (t, s) => t + s.ms);
        final total = repeat == 0 ? torchMaxRunMs : (once * repeat).clamp(0, torchMaxRunMs);
        try {
          await extras.torchPlay(steps, repeat);
        } on Object catch (e) {
          throw AbilityError(ErrorCodes.capabilityFailed, 'the torch could not be used (the camera may be busy): $e');
        }
        _end?.cancel();
        _end = Timer(Duration(milliseconds: total), () => unawaited(extras.torchStop().catchError((_) {})));
        return {'durationMs': total, 'clamped': repeat == 0 || once * repeat > torchMaxRunMs};
      case 'stop':
        await safeStop();
        return {'stopped': true};
      default:
        unknownMethod(name, method);
    }
  }

  Future<void> safeStop() async {
    _end?.cancel();
    _end = null;
    await extras.torchStop();
  }

  @override
  Future<void> onSafeStop() => safeStop();
}
