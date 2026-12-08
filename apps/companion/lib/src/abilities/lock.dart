/// `lock`: a character as the keyholder of the wearer's combination lock (`sdk.lock`).
///
/// Offered only while the user's switch (Settings → Lock) is on. The calling character comes in
/// `characterRef` (the desktop adds it); only the session's keyholder may change it, and others
/// see just its state. The phone keeps the combination and the wearer's hard limit to itself.
library;

import 'dart:math';

import '../lock/lock_model.dart';
import 'ability.dart';
import 'args.dart';

class LockAbility extends Ability {
  LockAbility({required this.model, required this.on, this.allowed});

  final LockModel model;
  final bool Function() on;
  final bool Function(String characterRef)? allowed;

  @override
  String get name => 'lock';

  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (!on()) switchedOff('The lock');
    final ref = stringArg(args, 'characterRef');
    if (ref == null || ref.length < 3) invalid('characterRef is required');
    if (allowed != null && !allowed!(ref)) switchedOff('The lock');
    try {
      switch (method) {
        case 'status':
          await model.tick();
          return model.statusFor(ref);
        case 'propose':
          final terms = _terms(args);
          final message = stringArg(args, 'message', max: LockLimits.maxNote);
          final p = await model.propose(ref, terms, message: message == null || message.isEmpty ? null : message);
          return {'proposalId': p.id, 'state': 'pending'};
        case 'addTime':
          final clamped = await model.addTime(ref, _ms(args));
          return {..._session(ref), 'clamped': clamped};
        case 'removeTime':
          await model.removeTime(ref, _ms(args));
          return _session(ref);
        case 'freeze':
          await model.freeze(ref);
          return _session(ref);
        case 'unfreeze':
          await model.unfreeze(ref);
          return _session(ref);
        case 'setHidden':
          final hidden = args['hidden'];
          if (hidden is! bool) invalid('hidden must be true or false');
          await model.setHidden(ref, hidden);
          return _session(ref);
        case 'setSettings':
          final opts = _settings(args);
          final preset = await model.setSettings(
            ref,
            minMs: opts.minMs,
            maxMs: opts.maxMs,
            hidden: opts.hidden,
            requireKeyholder: opts.requireKeyholder,
          );
          final s = model.session;
          return {
            'settings': preset.toJson(),
            'session': s?.wireFor(ref, model.now(), isController: model.hasControlFor(ref)),
          };
        case 'release':
          await model.release(ref);
          return _session(ref);
        case 'allowHygiene':
          final duration = intArg(args, 'durationMs', min: LockLimits.minHygieneMs, max: LockLimits.maxHygieneMs);
          if (duration == null) invalid('durationMs is required');
          final within = intArg(args, 'withinMs', min: LockLimits.minWithinMs, max: LockLimits.maxWithinMs) ?? LockLimits.defaultWithinMs;
          await model.allowHygiene(ref, duration, within);
          return _session(ref);
        case 'linkTask':
          final todoId = stringArg(args, 'todoId', max: 64);
          if (todoId == null || !RegExp(r'^[A-Za-z0-9_.:-]{1,64}$').hasMatch(todoId)) invalid('todoId must be a to-do item id');
          final penalty = intArg(args, 'penaltyMs', min: 0, max: LockLimits.maxStepMs) ?? 0;
          final reward = intArg(args, 'rewardMs', min: 0, max: LockLimits.maxStepMs) ?? 0;
          await model.linkTask(ref, LockTask(todoId: todoId, penaltyMs: penalty, rewardMs: reward));
          return _session(ref);
        default:
          unknownMethod(name, method);
      }
    } on LockRefusal catch (e) {
      throw AbilityError(
        e.reason == 'not-keyholder' ? ErrorCodes.permissionDenied : ErrorCodes.capabilityFailed,
        e.message,
        details: {'reason': e.reason},
      );
    }
  }

  Map<String, Object?> _session(String ref) =>
      model.session!.wireFor(ref, model.now(), isController: model.hasControlFor(ref));

  ({int? minMs, int? maxMs, bool? hidden, bool? requireKeyholder}) _settings(Map<String, Object?> args) {
    final duration = intArg(args, 'durationMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    var lo = intArg(args, 'minMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    var hi = intArg(args, 'maxMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    if (duration != null) {
      if (lo != null || hi != null) invalid('give durationMs, or minMs and maxMs, not both');
      lo = duration;
      hi = duration;
    } else if (lo != null && hi != null && hi < lo) {
      invalid('maxMs must not be less than minMs');
    }
    final hidden = args['hidden'];
    final require = args['requireKeyholder'];
    if (hidden != null && hidden is! bool) invalid('hidden must be true or false');
    if (require != null && require is! bool) invalid('requireKeyholder must be true or false');
    if (lo == null && hi == null && hidden == null && require == null) {
      invalid('setSettings needs at least one of durationMs, minMs, maxMs, hidden, or requireKeyholder');
    }
    return (minMs: lo, maxMs: hi, hidden: hidden as bool?, requireKeyholder: require as bool?);
  }

  int _ms(Map<String, Object?> args) {
    final ms = intArg(args, 'ms', min: 1, max: LockLimits.maxStepMs);
    if (ms == null) invalid('ms is required');
    return ms;
  }

  /// `durationMs`, or `minMs` and `maxMs` for a random length in between (picked here, so the
  /// wearer does not learn it from the desktop).
  LockTerms _terms(Map<String, Object?> args) {
    final duration = intArg(args, 'durationMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final lo = intArg(args, 'minMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final hi = intArg(args, 'maxMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    int length;
    int? minMs;
    int? maxMs;
    if (duration != null) {
      if (lo != null || hi != null) invalid('give durationMs, or minMs and maxMs, not both');
      length = duration;
    } else {
      if (lo == null || hi == null) invalid('durationMs, or minMs and maxMs, is required');
      if (hi < lo) invalid('maxMs must not be less than minMs');
      // nextInt stops at 2^32 ms (about 50 days): pick a fraction instead.
      length = lo + (Random.secure().nextDouble() * (hi - lo)).round();
      minMs = lo;
      maxMs = hi;
    }
    final hidden = args['hidden'];
    final require = args['requireKeyholder'];
    if (hidden != null && hidden is! bool) invalid('hidden must be true or false');
    if (require != null && require is! bool) invalid('requireKeyholder must be true or false');
    return LockTerms(durationMs: length, minMs: minMs, maxMs: maxMs, hidden: hidden == true, requireKeyholder: require == true);
  }
}
