/// `focus.set`: Do Not Disturb (`sdk.phone.focus`), through
/// `NotificationManager.setInterruptionFilter`. Needs the notification-policy access the user
/// grants in the system settings (the app's settings screen opens it).
///
/// It always ends on its own: after `untilMs` (default 1 hour, at most 12), on Stop, or at the
/// next start of the app when that time has passed. It only ever undoes a mode it set itself.
library;

import 'dart:async';

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';

const focusAbility = 'focus';
const _doc = 'phone-focus';

const focusDefaultMs = 60 * 60 * 1000;
const focusMinMs = 60 * 1000;
const focusMaxMs = 12 * 60 * 60 * 1000;

class FocusAbility with AbilityHooks implements Ability {
  FocusAbility({required this.phone, required this.caps, required this.on, required this.drivingGuard, required this.docs, required this.now});

  final PhoneActions phone;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  final DocStore docs;
  final int Function() now;

  /// While a mode this ability set is on: the filter before it, and when it ends.
  ({int previous, int until})? _active;
  Timer? _timer;

  bool get active => _active != null;
  int? get until => _active?.until;

  @override
  String get name => focusAbility;

  @override
  bool get enabled => on() && caps().policyAccess;

  @override
  Future<void> start() async {
    final j = await docs.read(_doc);
    if (j is Map && j['previous'] is int && j['until'] is int) {
      _active = (previous: j['previous'] as int, until: j['until'] as int);
      if (now() >= _active!.until) {
        await _end();
      } else {
        _arm();
      }
    }
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method != 'set') unknownMethod(name, method);
    final v = args['on'];
    if (v is! bool) invalid('on must be true or false');
    if (!v) {
      final was = active;
      await _end();
      return {'on': false, 'was': was};
    }
    if (!on()) switchedOff('Do Not Disturb from the desktop');
    if (!caps().policyAccess) notPermitted('Do Not Disturb access is not granted (Settings → Do Not Disturb on the phone)', 'policy-access');
    drivingGuard.check(name);
    final ms = intArg(args, 'untilMs', min: focusMinMs, max: focusMaxMs) ?? focusDefaultMs;
    final until = now() + ms;
    try {
      final previous = _active?.previous ?? await phone.interruptionFilter();
      await phone.setInterruptionFilter(InterruptionFilter.priority);
      _active = (previous: previous, until: until);
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'Do Not Disturb could not be turned on: $e');
    }
    await docs.write(_doc, {'previous': _active!.previous, 'until': until});
    _arm();
    return {'on': true, 'until': until};
  }

  void _arm() {
    _timer?.cancel();
    final left = _active!.until - now();
    _timer = Timer(Duration(milliseconds: left < 0 ? 0 : left), () => unawaited(_end()));
  }

  Future<void> _end() async {
    _timer?.cancel();
    _timer = null;
    final a = _active;
    if (a == null) return;
    _active = null;
    await docs.delete(_doc);
    try {
      // The user may have changed it by hand meanwhile: only undo our own priority mode.
      if (await phone.interruptionFilter() == InterruptionFilter.priority) await phone.setInterruptionFilter(a.previous);
    } on Object {
      // Access was revoked; nothing more to undo.
    }
  }

  @override
  Future<void> onSafeStop() => _end();
}
