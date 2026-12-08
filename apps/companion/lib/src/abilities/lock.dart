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
        case 'setInitialTime':
          final unlockAt = _unlockAtArg(args);
          final ms = unlockAt == null ? intArg(args, 'ms', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs) : null;
          if (unlockAt != null && args['ms'] != null) invalid('give ms or unlockAt, not both');
          if (unlockAt == null && ms == null) invalid('ms or unlockAt is required');
          final res = await model.setInitialTime(ref, ms: ms, unlockAt: unlockAt);
          final s = model.session;
          return {
            'settings': res.settings.toJson(),
            'clamped': res.clamped,
            'session': s?.wireFor(ref, model.now(), isController: model.hasControlFor(ref)),
          };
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
            initialMs: opts.initialMs,
            unlockAt: opts.unlockAt,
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

  int? _unlockAtArg(Map<String, Object?> args) {
    final raw = args['unlockAt'];
    if (raw == null) return null;
    int ms;
    if (raw is int) {
      ms = raw;
    } else if (raw is double && raw.isFinite) {
      ms = raw.round();
    } else if (raw is String && raw.trim().isNotEmpty) {
      final dt = DateTime.tryParse(raw.trim());
      if (dt == null) invalid('unlockAt must be an ISO date-time string or epoch ms');
      ms = dt.millisecondsSinceEpoch;
    } else {
      invalid('unlockAt must be an ISO date-time string or epoch ms');
    }
    final now = model.now();
    if (ms <= now) invalid('unlockAt must be in the future');
    if (ms - now > LockLimits.maxStepMs) invalid('unlockAt must be within 365 days');
    return ms;
  }

  ({int? initialMs, int? unlockAt, int? minMs, int? maxMs, bool? hidden, bool? requireKeyholder}) _settings(Map<String, Object?> args) {
    var initial = intArg(args, 'initialMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final duration = intArg(args, 'durationMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final unlockAt = _unlockAtArg(args);
    var lo = intArg(args, 'minMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    var hi = intArg(args, 'maxMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final explicitCount = (initial != null ? 1 : 0) + (duration != null ? 1 : 0) + (unlockAt != null ? 1 : 0);
    if (explicitCount > 1) invalid('give only one of initialMs, durationMs, or unlockAt');
    if (unlockAt != null) {
      if (lo != null || hi != null) invalid('give unlockAt, or minMs and maxMs, not both');
    } else if (duration != null) {
      if (lo != null || hi != null) invalid('give durationMs, or minMs and maxMs, not both');
      initial = duration;
      lo = duration;
      hi = duration;
    } else {
      if (lo != null && hi != null && hi < lo) invalid('maxMs must not be less than minMs');
      if (initial != null && lo != null && initial < lo) invalid('initialMs must not be less than minMs');
      if (initial != null && hi != null && initial > hi) invalid('initialMs must not be more than maxMs');
    }
    final hidden = args['hidden'];
    final require = args['requireKeyholder'];
    if (hidden != null && hidden is! bool) invalid('hidden must be true or false');
    if (require != null && require is! bool) invalid('requireKeyholder must be true or false');
    if (initial == null && unlockAt == null && lo == null && hi == null && hidden == null && require == null) {
      invalid('setSettings needs at least one of initialMs, durationMs, unlockAt, minMs, maxMs, hidden, or requireKeyholder');
    }
    return (initialMs: initial, unlockAt: unlockAt, minMs: lo, maxMs: hi, hidden: hidden as bool?, requireKeyholder: require as bool?);
  }

  int _ms(Map<String, Object?> args) {
    final ms = intArg(args, 'ms', min: 1, max: LockLimits.maxStepMs);
    if (ms == null) invalid('ms is required');
    return ms;
  }

  /// `initialMs`/`durationMs`, `unlockAt` (calculated at lock start), or `minMs` and `maxMs` for a
  /// random length in between (picked here, so the wearer does not learn it from the desktop).
  LockTerms _terms(Map<String, Object?> args) {
    final initial = intArg(args, 'initialMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final duration = intArg(args, 'durationMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final unlockAt = _unlockAtArg(args);
    final lo = intArg(args, 'minMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final hi = intArg(args, 'maxMs', min: LockLimits.minSessionMs, max: LockLimits.maxStepMs);
    final explicitCount = (initial != null ? 1 : 0) + (duration != null ? 1 : 0) + (unlockAt != null ? 1 : 0);
    if (explicitCount > 1) invalid('give only one of initialMs, durationMs, or unlockAt');
    int length;
    int? minMs;
    int? maxMs;
    if (unlockAt != null) {
      if (lo != null || hi != null) invalid('give unlockAt, or minMs and maxMs, not both');
      length = max(LockLimits.minSessionMs, unlockAt - model.now());
    } else if (duration != null) {
      if (lo != null || hi != null) invalid('give durationMs, or minMs and maxMs, not both');
      length = duration;
    } else if (initial != null) {
      if (lo != null && hi != null && hi < lo) invalid('maxMs must not be less than minMs');
      if (lo != null && initial < lo) invalid('initialMs must not be less than minMs');
      if (hi != null && initial > hi) invalid('initialMs must not be more than maxMs');
      length = initial;
      minMs = lo;
      maxMs = hi;
    } else {
      if (lo == null || hi == null) invalid('initialMs, durationMs, unlockAt, or minMs and maxMs is required');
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
    return LockTerms(
      durationMs: length,
      unlockAt: unlockAt,
      minMs: minMs,
      maxMs: maxMs,
      hidden: hidden == true,
      requireKeyholder: require == true,
    );
  }
}
