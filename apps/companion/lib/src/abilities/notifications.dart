/// `notifications.show`: a notification the desktop asked for (`sdk.ui.notify(..., { device })`).
library;

import '../notify/notices.dart';
import 'ability.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const notificationsAbility = 'notifications';

class NotificationsAbility implements Ability {
  NotificationsAbility({required this.notifier, required this.on, required this.avatarFor});

  final Notifier notifier;

  /// The user's switch for "the desktop may show notifications here".
  final bool Function() on;

  /// The cached default avatar of a character, for the large icon.
  final Future<String?> Function(String characterRef) avatarFor;

  @override
  String get name => notificationsAbility;

  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method != 'show') throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
    if (!on()) throw const AbilityError(ErrorCodes.permissionDenied, 'notifications from the desktop are switched off on the phone');
    final DesktopNotice notice;
    try {
      notice = parseShowArgs(args);
    } on InvalidArgs catch (e) {
      throw AbilityError(ErrorCodes.invalidArgument, e.message);
    }
    if (!await notifier.permitted()) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'Android notifications are not allowed for this app');
    }
    try {
      final ref = notice.characterRef;
      final avatar = ref == null ? null : await avatarFor(ref);
      await notifier.showDesktop(notice.withAvatar(avatar));
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'could not show the notification: $e');
    }
    return const {'shown': true};
  }
}
