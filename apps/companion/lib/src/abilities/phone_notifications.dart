/// `phone-notifications.list`: active notifications currently shown on the phone
/// (`sdk.phone.notifications()`).
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show PhoneNotificationEventData;

import 'ability.dart';

const phoneNotificationsAbility = 'phone-notifications';

class PhoneNotificationsAbility implements Ability {
  PhoneNotificationsAbility({required this.on, required this.ready, required this.list});

  /// The user's switch for "forward phone notifications".
  final bool Function() on;

  /// True when Android notification access is granted and active.
  final bool Function() ready;

  /// Reads the active notifications currently shown on the phone.
  final Future<List<PhoneNotificationEventData>> Function() list;

  @override
  String get name => phoneNotificationsAbility;

  @override
  bool get enabled => on() && ready();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method != 'list') throw AbilityError(ErrorCodes.capabilityUnknown, 'phone-notifications.$method does not exist');
    if (!on()) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'phone notification forwarding is switched off on the phone');
    }
    if (!ready()) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'Android notification access is not granted for this app');
    }
    final items = await list();
    return {
      'notifications': [for (final n in items) n.toJson()],
    };
  }
}
