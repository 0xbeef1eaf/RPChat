/// The driving guard (design §6.4): while the phone thinks the user is driving, it refuses toy,
/// vibration, overlay, audio, photo and voice-request calls itself, whatever the desktop asks.
///
/// Abilities that touch, buzz, flash or play call [DrivingGuard.check] first:
///
/// ```dart
/// ctx.drivingGuard.check(name); // throws AbilityError(PERMISSION_DENIED, details: {reason: 'driving'})
/// ```
///
/// The call router also checks every ability in [drivingBlockedAbilities] before it runs, so an
/// ability that forgets is still covered. The desktop keeps the same list
/// (`DRIVING_BLOCKED_ABILITIES` in `@rp/companion-protocol`) and refuses those calls without
/// sending them.
library;

import '../abilities/ability.dart';

/// The abilities refused while driving. Keep in sync with `packages/companion-protocol/src/abilities.ts`.
const drivingBlockedAbilities = {'alert', 'app-block', 'audio', 'capture', 'overlay', 'pip', 'record', 'screenshot', 'system-settings', 'torch', 'toys', 'vibrate'};

/// Methods that stop something or only read it: always allowed, so a buzz, overlay, sound or toy can
/// be turned off (and the toys listed) while driving. Keep in sync with `DRIVING_ALLOWED_METHODS`.
const drivingAllowedMethods = {'cancel', 'hide', 'list', 'restore', 'status', 'stop'};

class DrivingGuard {
  bool _active = false;

  /// True while the phone says the user is driving. Unknown counts as not driving.
  bool get active => _active;

  /// Set by the sensors (`PhoneSensors`), not by abilities.
  void update(bool? driving) {
    final was = _active;
    _active = driving == true;
    if (_active && !was) {
      for (final l in [..._onStart]) {
        l();
      }
    }
  }

  final List<void Function()> _onStart = [];

  /// [listener] runs each time driving starts (an app block ends then).
  void onDrivingStarts(void Function() listener) => _onStart.add(listener);

  /// Throws while driving. Call it at the start of any ability that touches, buzzes, flashes or plays.
  void check(String ability) {
    if (!_active) return;
    throw AbilityError(
      ErrorCodes.permissionDenied,
      'the phone refuses "$ability" while the user is driving',
      details: {'reason': 'driving', 'ability': ability},
    );
  }

  /// [check], for the abilities in [drivingBlockedAbilities] only, and never for a method in
  /// [drivingAllowedMethods] (the call router uses this).
  void checkListed(String ability, [String? method]) {
    if (method != null && drivingAllowedMethods.contains(method)) return;
    if (drivingBlockedAbilities.contains(ability)) check(ability);
  }
}
