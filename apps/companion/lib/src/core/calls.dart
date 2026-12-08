/// Answers `call` frames from the desktop by handing them to the matching ability
/// (`lib/src/abilities/`).
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../abilities/ability.dart';
import 'driving_guard.dart';

export '../abilities/ability.dart' show AbilityError, ErrorCodes;
export '../abilities/audio.dart' show audioAbility;
export '../abilities/notifications.dart' show notificationsAbility;
export '../abilities/todo.dart' show todoAbility;

class CallRouter {
  CallRouter(this._abilities, {DrivingGuard? guard, this.allowCharacter}) : _guard = guard ?? DrivingGuard();

  final List<Ability> _abilities;
  final DrivingGuard _guard;
  final bool Function(String characterRef, String ability, String method)? allowCharacter;

  /// The abilities to offer in hello.
  List<String> abilities() => [for (final a in _abilities) if (a.enabled) a.name];

  /// The ability of type [T], if this phone has it (settings screen, tests).
  T? find<T extends Ability>() => _abilities.whereType<T>().firstOrNull;

  /// App start: abilities pick up state saved before a restart.
  Future<void> start() async {
    for (final a in _abilities.whereType<AbilityHooks>()) {
      try {
        await a.start();
      } on Object {
        // One ability's bad state must not stop the others.
      }
    }
  }

  /// Stop and panic hide: every ability undoes what it left on the phone, all at once.
  Future<void> safeStop() => Future.wait([
        for (final a in _abilities.whereType<AbilityHooks>())
          a.onSafeStop().catchError((Object _) {}),
      ]);

  ResultFrame _error(String id, String code, String message, [Map<String, Object?>? details]) =>
      ResultFrame(seq: 0, id: id, ok: false, error: ErrorInfo(code: code, message: message, details: details));

  Future<ResultFrame> handle(CallFrame c) async {
    Ability? ability;
    for (final a in _abilities) {
      if (a.name == c.ability) ability = a;
    }
    if (ability == null) return _error(c.id, ErrorCodes.capabilityUnknown, 'no ability "${c.ability}" on this phone');
    try {
      final ref = c.args['characterRef'];
      if (allowCharacter != null && ref is String && ref.isNotEmpty && !allowCharacter!(ref, c.ability, c.method)) {
        return _error(c.id, ErrorCodes.permissionDenied, '${c.ability} is switched off for this character', const {'reason': 'ability-off'});
      }
      // Toys, vibration, overlays and audio are refused while driving, even if the ability forgot to ask.
      _guard.checkListed(c.ability, c.method);
      final value = await ability.call(c.method, c.args);
      return ResultFrame(seq: 0, id: c.id, ok: true, value: value);
    } on AbilityError catch (e) {
      return _error(c.id, e.code, e.message, e.details);
    } on Object catch (e) {
      return _error(c.id, ErrorCodes.internal, '${c.ability}.${c.method} failed: $e');
    }
  }
}
