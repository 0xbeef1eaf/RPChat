/// The driving guard (design §6.4): while the phone thinks the user is driving, it refuses toy,
/// vibration, overlay and audio calls itself, whatever the desktop asks.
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
const drivingBlockedAbilities = {'audio', 'overlay', 'toys', 'vibrate'};

class DrivingGuard {
  bool _active = false;

  /// True while the phone says the user is driving. Unknown counts as not driving.
  bool get active => _active;

  /// Set by the sensors (`PhoneSensors`), not by abilities.
  void update(bool? driving) => _active = driving == true;

  /// Throws while driving. Call it at the start of any ability that touches, buzzes, flashes or plays.
  void check(String ability) {
    if (!_active) return;
    throw AbilityError(
      ErrorCodes.permissionDenied,
      'the phone refuses "$ability" while the user is driving',
      details: {'reason': 'driving', 'ability': ability},
    );
  }

  /// [check], for the abilities in [drivingBlockedAbilities] only (the call router uses this).
  void checkListed(String ability) {
    if (drivingBlockedAbilities.contains(ability)) check(ability);
  }
}
