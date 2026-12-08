/// `policy`: the desktop's system policy for this phone (the policy file's `companion` block,
/// docs/system-integration.md "Companion guard"). Always offered: it is not the user's to switch
/// off, and a phone that is not offering it is how the desktop tells an app too old to obey.
///
/// - `apply { policy, managedBy? }`: take this block (`policy: null` lets go of everything) and
///   answer with what is engaged — `{ applied, deviceOwner, uninstallBlocked, …, problems? }`.
library;

import 'ability.dart';

class PolicyAbility extends Ability {
  PolicyAbility({required this.apply});

  /// Takes the arguments of `apply` and returns the report.
  final Future<Map<String, Object?>> Function(Map<String, Object?> args) apply;

  @override
  String get name => 'policy';

  @override
  bool get enabled => true;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'apply':
        try {
          return await apply(args);
        } on FormatException catch (e) {
          throw AbilityError(ErrorCodes.invalidArgument, e.message);
        }
      default:
        throw AbilityError(ErrorCodes.capabilityUnknown, 'policy has no method "$method"');
    }
  }
}
