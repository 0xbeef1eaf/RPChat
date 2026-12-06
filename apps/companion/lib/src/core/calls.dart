/// Answers `call` frames from the desktop. M1 has one ability: notifications.
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../notify/notices.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const notificationsAbility = 'notifications';

abstract final class ErrorCodes {
  static const permissionDenied = 'PERMISSION_DENIED';
  static const capabilityUnknown = 'CAPABILITY_UNKNOWN';
  static const capabilityFailed = 'CAPABILITY_FAILED';
  static const invalidArgument = 'INVALID_ARGUMENT';
  static const internal = 'INTERNAL';
}

class CallRouter {
  CallRouter({required this.notifier, required this.notificationsOn, required this.avatarFor});

  final Notifier notifier;

  /// The user's switch for "the desktop may show notifications here".
  final bool Function() notificationsOn;

  /// The cached default avatar of a character, for the large icon.
  final Future<String?> Function(String characterRef) avatarFor;

  /// The abilities to offer in hello.
  List<String> abilities() => notificationsOn() ? const [notificationsAbility] : const [];

  ResultFrame _error(String id, String code, String message) =>
      ResultFrame(seq: 0, id: id, ok: false, error: ErrorInfo(code: code, message: message));

  Future<ResultFrame> handle(CallFrame c) async {
    if (c.ability != notificationsAbility) {
      return _error(c.id, ErrorCodes.capabilityUnknown, 'no ability "${c.ability}" on this phone');
    }
    if (c.method != 'show') {
      return _error(c.id, ErrorCodes.capabilityUnknown, 'no method "${c.method}" in ${c.ability}');
    }
    if (!notificationsOn()) {
      return _error(c.id, ErrorCodes.permissionDenied, 'notifications from the desktop are switched off on the phone');
    }
    final DesktopNotice notice;
    try {
      notice = parseShowArgs(c.args);
    } on InvalidArgs catch (e) {
      return _error(c.id, ErrorCodes.invalidArgument, e.message);
    }
    if (!await notifier.permitted()) {
      return _error(c.id, ErrorCodes.permissionDenied, 'Android notifications are not allowed for this app');
    }
    try {
      final ref = notice.characterRef;
      final avatar = ref == null ? null : await avatarFor(ref);
      await notifier.showDesktop(notice.withAvatar(avatar));
    } on Object catch (e) {
      return _error(c.id, ErrorCodes.capabilityFailed, 'could not show the notification: $e');
    }
    return ResultFrame(seq: 0, id: c.id, ok: true, value: const {'shown': true});
  }
}
