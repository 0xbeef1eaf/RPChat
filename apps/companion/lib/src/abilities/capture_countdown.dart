/// `capture-countdown`: no calls, only a marker in `hello`. It tells the server this app's camera
/// screen takes `countdownSeconds` in `capture.take` (a countdown the pack suggests, which the user
/// can still change), so the server sends it only to phones that offer this.
library;

import 'ability.dart';
import 'args.dart';

const captureCountdownAbility = 'capture-countdown';

class CaptureCountdownMarker with AbilityHooks implements Ability {
  @override
  String get name => captureCountdownAbility;

  @override
  bool get enabled => true;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async => unknownMethod(name, method);
}
