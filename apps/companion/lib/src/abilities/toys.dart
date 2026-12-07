/// `toys.*`: the toys paired with this phone over Bluetooth, driven by the desktop
/// (`sdk.toys.*({ device: "phone" })`). The toys themselves are `ToyManager`'s; this is the rules
/// and the playback:
///
/// - **Off by default.** Offered in `hello` only while the user lets the desktop use the toys
///   (Toys screen). Switching it off stops everything.
/// - **Caps.** Every call carries the desktop's caps (Settings → Toys); the phone applies the
///   strictest of those, its own global caps and each toy's own caps (Toys screen), so a desktop
///   that sends none or higher ones still cannot exceed the phone's. Toys with different caps in
///   one call each run under their own: a pattern stops on a toy at that toy's length cap.
/// - **Patterns run here**, on timers, and stop at once when the desktop link drops (the
///   dead-man stop: [ToysAbility.linkChanged]). While anything plays, the core checks the link
///   every few seconds, so a silent drop is noticed quickly.
/// - **Driving** refuses `vibrate` and `pattern`; `list`, `status` and `stop` stay allowed.
/// - **Stop** (the app's button, its notification and tile) stops every toy at once.
library;

import 'dart:async';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/driving_guard.dart';
import '../toys/toy_manager.dart';
import 'ability.dart';
import 'args.dart';

const toysAbility = 'toys';

/// Shortest step, ms (the same as the desktop's): a Bluetooth toy cannot follow faster.
const toyStepMinMs = 50;
const toyMaxSteps = 100;

/// The phone's own duration cap choices, ms (Toys screen).
const toyCapChoicesMs = [30000, 60000, 300000, 600000, 1800000, 3600000];

/// The bounds the desktop's caps are held to, whatever it sends.
const _desktopMaxDurationMs = 3600000;
const _desktopMinDurationMs = 1000;

class ToyCaps {
  const ToyCaps(this.maxStrength, this.maxDurationMs);
  final double maxStrength;
  final int maxDurationMs;

  /// The stricter of two caps.
  ToyCaps min(ToyCaps? other) => other == null
      ? this
      : ToyCaps(other.maxStrength < maxStrength ? other.maxStrength : maxStrength, other.maxDurationMs < maxDurationMs ? other.maxDurationMs : maxDurationMs);

  /// These caps lowered by a remembered toy's own (either may be unset).
  ToyCaps forToy(RememberedToy t) => ToyCaps(
        t.maxStrength != null && t.maxStrength! < maxStrength ? t.maxStrength! : maxStrength,
        t.maxDurationMs != null && t.maxDurationMs! < maxDurationMs ? t.maxDurationMs! : maxDurationMs,
      );

  /// True when [other] is stricter than these in either cap.
  bool looserThan(ToyCaps other) => other.maxStrength < maxStrength || other.maxDurationMs < maxDurationMs;

  Map<String, Object?> toJson() => {'maxStrength': maxStrength, 'maxDurationMs': maxDurationMs};

  @override
  bool operator ==(Object other) => other is ToyCaps && other.maxStrength == maxStrength && other.maxDurationMs == maxDurationMs;

  @override
  int get hashCode => Object.hash(maxStrength, maxDurationMs);
}

class ToyStep {
  const ToyStep(this.strength, this.durationMs);
  final double strength;
  final int durationMs;
  Map<String, Object?> toJson() => {'strength': strength, 'durationMs': durationMs};
}

class ClampedRun {
  const ClampedRun(this.steps, this.durationMs, this.clamped);
  final List<ToyStep> steps;
  final int durationMs;
  final bool clamped;
}

/// Pure: the caps applied to a run (the desktop's `clampRun`). Each strength is lowered to the
/// cap; each step and the whole run (repeats included) are cut at the duration cap. A loop
/// ([plays] null) runs to the cap by design and is not "clamped".
ClampedRun clampToyRun(List<ToyStep> steps, int? plays, ToyCaps caps) {
  var clamped = false;
  final out = [
    for (final s in steps)
      () {
        final strength = s.strength < caps.maxStrength ? s.strength : caps.maxStrength;
        final d = s.durationMs < caps.maxDurationMs ? s.durationMs : caps.maxDurationMs;
        if (strength < s.strength || d < s.durationMs) clamped = true;
        return ToyStep(strength, d);
      }(),
  ];
  final cycle = out.fold<int>(0, (n, s) => n + s.durationMs);
  final requested = plays == null ? null : cycle * plays;
  final total = requested == null || requested > caps.maxDurationMs ? caps.maxDurationMs : requested;
  if (requested != null && total < requested) clamped = true;
  return ClampedRun(out, total, clamped);
}

class _Run {
  _Run(this.id, this.callId, this.toys, this.steps, this.plays);
  final String id;

  /// The desktop's call: one call makes a run per set of caps among its toys.
  final String callId;
  final Set<String> toys;
  final List<ToyStep> steps;
  final int? plays;
  int step = 0;
  int play = 0;
  Timer? stepTimer;
  Timer? endTimer;
}

class ToysAbility with AbilityHooks implements Ability {
  ToysAbility({required this.toys, required this.on, required this.caps, required this.drivingGuard, required this.sendEvent, this.onPlayingChanged, int Function()? now})
      : _now = now ?? (() => DateTime.now().millisecondsSinceEpoch) {
    toys.onConnected = _toyConnected;
    toys.onLost = _toyLost;
  }

  final ToyManager toys;

  /// The user lets the desktop use the toys.
  final bool Function() on;

  /// The phone's own caps.
  final ToyCaps Function() caps;
  final DrivingGuard drivingGuard;
  final Future<void> Function(EventData data) sendEvent;

  /// Something started (true) or everything ended (false): the core checks the link faster meanwhile.
  final void Function(bool playing)? onPlayingChanged;
  final int Function() _now;

  final Map<String, _Run> _runs = {};
  bool _online = false;
  int _seq = 0;

  bool get playing => _runs.isNotEmpty;

  @override
  String get name => toysAbility;

  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'list':
        return {'toys': _views()};
      case 'status':
        final c = caps();
        return {'on': on(), 'toys': _views(), 'playing': _playingCalls, 'maxStrength': c.maxStrength, 'maxDurationMs': c.maxDurationMs};
      case 'vibrate':
        return _vibrate(args);
      case 'pattern':
        return _pattern(args);
      case 'stop':
        return _stop(args);
      default:
        unknownMethod(name, method);
    }
  }

  /// Each connected toy, with `caps`: the stricter of the phone's global caps and the toy's own
  /// (the desktop lowers them further by its own).
  List<Map<String, Object?>> _views() {
    final phone = caps();
    return [
      for (final t in toys.connected)
        {'id': t.id, 'name': t.name, 'features': toys.features(t), if (toys.battery(t.id) != null) 'battery': toys.battery(t.id), 'caps': phone.forToy(t).toJson()},
    ];
  }

  /// Calls with something still playing (one call may have a run per set of caps).
  int get _playingCalls => {for (final r in _runs.values) r.callId}.length;

  // ---- checks ----

  void _mayPlay() {
    if (!on()) switchedOff('Toys from the desktop');
    drivingGuard.check(name);
  }

  /// The desktop's caps from the call, held to sane bounds, combined with the phone's own.
  ToyCaps _caps(Object? raw) {
    final phone = caps();
    if (raw is! Map) return phone;
    final s = raw['maxStrength'];
    final d = raw['maxDurationMs'];
    final strength = s is num && s.isFinite ? s.toDouble().clamp(0.0, 1.0) : 1.0;
    final duration = d is num && d.isFinite ? d.round().clamp(_desktopMinDurationMs, _desktopMaxDurationMs) : _desktopMaxDurationMs;
    return phone.min(ToyCaps(strength, duration));
  }

  double _strength(Object? v, String what) => switch (v) {
        num n when n.isFinite && n >= 0 && n <= 1 => n.toDouble(),
        _ => invalid('$what must be a number from 0 to 1'),
      };

  int _duration(Object? v, String what) => switch (v) {
        num n when n.isFinite && n > 0 => n.round() < toyStepMinMs ? toyStepMinMs : n.round(),
        _ => invalid('$what must be a positive number of milliseconds'),
      };

  /// The connected toys a `toy` argument names: its id, or part of its name; all of them without one.
  List<RememberedToy> _targets(Object? toy) {
    final all = toys.connected;
    if (all.isEmpty) {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'no toy is connected to the phone: switch one on, near the phone', details: {'reason': 'no-toy'});
    }
    if (toy == null) return all;
    if (toy is! String || toy.trim().isEmpty) invalid('toy must be a toy id or part of its name');
    final exact = all.where((t) => t.id == toy).toList();
    if (exact.isNotEmpty) return exact;
    final needle = toy.toLowerCase();
    final named = all.where((t) => t.name.toLowerCase().contains(needle)).toList();
    if (named.isEmpty) throw AbilityError(ErrorCodes.notFound, 'no toy on the phone matches "$toy"', details: {'toys': [for (final t in all) t.name]});
    return named;
  }

  // ---- methods ----

  Future<Object?> _vibrate(Map<String, Object?> args) async {
    _mayPlay();
    final strength = _strength(args['strength'], 'strength');
    final durationMs = _duration(args['durationMs'], 'durationMs');
    final r = await _play(args['toy'], [ToyStep(strength, durationMs)], 1, _caps(args['caps']));
    return {'id': r.id, 'toys': r.toys, 'strength': r.strength, 'durationMs': r.durationMs, 'clamped': r.clamped};
  }

  Future<Object?> _pattern(Map<String, Object?> args) async {
    _mayPlay();
    final raw = args['steps'];
    if (raw is! List || raw.isEmpty || raw.length > toyMaxSteps) invalid('steps must be a list of 1..$toyMaxSteps { strength, durationMs }');
    final steps = [
      for (final (i, s) in raw.indexed)
        if (s is Map) ToyStep(_strength(s['strength'], 'steps[$i].strength'), _duration(s['durationMs'], 'steps[$i].durationMs')) else invalid('steps[$i] must be { strength, durationMs }'),
    ];
    final int? plays = switch (args['repeat']) {
      null || false => 1,
      true => null,
      num n when n == n.roundToDouble() && n >= 1 && n <= 10000 => n.toInt(),
      _ => invalid('repeat must be true, false or a whole number of plays from 1'),
    };
    final r = await _play(args['toy'], steps, plays, _caps(args['caps']));
    return {'id': r.id, 'toys': r.toys, 'steps': [for (final s in r.steps) s.toJson()], 'plays': plays, 'durationMs': r.durationMs, 'clamped': r.clamped};
  }

  /// Starts a run on the toys [toy] names, each under [caps] lowered by its own caps. Toys with
  /// different caps get a run each, under one call id; the answer reports the strongest strength,
  /// the longest duration and the steps of the least capped run, `clamped` if any run was, and each
  /// toy with the caps it runs under.
  Future<_Played> _play(Object? toy, List<ToyStep> steps, int? plays, ToyCaps caps) async {
    final targets = _targets(toy);
    final groups = <ToyCaps, List<RememberedToy>>{};
    for (final t in targets) {
      groups.putIfAbsent(caps.forToy(t), () => []).add(t);
    }
    for (final t in targets) {
      _release(t.id);
    }
    final callId = '${_now()}-${_seq++}';
    final started = <({_Run run, ClampedRun clamped})>[];
    for (final MapEntry(key: c, value: ts) in groups.entries) {
      final clamped = clampToyRun(steps, plays, c);
      final id = started.isEmpty ? callId : '$callId.${started.length}';
      started.add((run: _Run(id, callId, {for (final t in ts) t.id}, clamped.steps, plays), clamped: clamped));
    }
    for (final s in started) {
      _runs[s.run.id] = s.run;
    }
    _playingChanged();
    // The first step goes out before the call answers, so a toy that cannot take it fails the call.
    final sent = await Future.wait([
      for (final s in started)
        for (final id in s.run.toys) toys.setStrength(id, s.clamped.steps.first.strength),
    ]);
    if (!sent.contains(true)) {
      for (final s in started) {
        _cancel(s.run);
      }
      await Future.wait([for (final t in targets) toys.stop(t.id)]);
      throw const AbilityError(ErrorCodes.capabilityFailed, 'the toy did not take the command', details: {'reason': 'write-failed'});
    }
    if (!started.any((s) => _runs.containsKey(s.run.id))) throw const AbilityError(ErrorCodes.capabilityFailed, 'the toys were stopped before the command started', details: {'reason': 'stopped'});
    for (final s in started) {
      if (!_runs.containsKey(s.run.id)) continue;
      final p = s.run;
      p.endTimer = Timer(Duration(milliseconds: s.clamped.durationMs), () => unawaited(_finish(p)));
      p.stepTimer = Timer(Duration(milliseconds: s.clamped.steps.first.durationMs), () => _next(p));
    }
    final widest = started.map((s) => s.clamped).reduce((a, b) {
      final sa = a.steps.first.strength, sb = b.steps.first.strength;
      return sb > sa || (sb == sa && b.durationMs > a.durationMs) ? b : a;
    });
    return _Played(
      id: callId,
      toys: [for (final t in targets) {'id': t.id, 'name': t.name, 'caps': caps.forToy(t).toJson()}],
      steps: widest.steps,
      strength: started.map((s) => s.clamped.steps.first.strength).reduce((a, b) => a > b ? a : b),
      durationMs: started.map((s) => s.clamped.durationMs).reduce((a, b) => a > b ? a : b),
      clamped: started.any((s) => s.clamped.clamped),
    );
  }

  void _next(_Run p) {
    if (!_runs.containsKey(p.id)) return;
    p.step++;
    if (p.step >= p.steps.length) {
      p.step = 0;
      p.play++;
      final plays = p.plays;
      if (plays != null && p.play >= plays) {
        unawaited(_finish(p));
        return;
      }
    }
    final s = p.steps[p.step];
    for (final id in p.toys) {
      unawaited(toys.setStrength(id, s.strength));
    }
    p.stepTimer = Timer(Duration(milliseconds: s.durationMs), () => _next(p));
  }

  Future<void> _finish(_Run p) async {
    if (!_runs.containsKey(p.id)) return;
    _cancel(p);
    await Future.wait([for (final id in p.toys) toys.stop(id)]);
  }

  void _cancel(_Run p) {
    p.stepTimer?.cancel();
    p.endTimer?.cancel();
    if (_runs.remove(p.id) != null) _playingChanged();
  }

  /// Takes a toy out of whatever plays on it; a run with no toy left ends.
  void _release(String id) {
    for (final p in [..._runs.values]) {
      if (!p.toys.remove(id)) continue;
      if (p.toys.isEmpty) _cancel(p);
    }
  }

  void _playingChanged() => onPlayingChanged?.call(_runs.isNotEmpty);

  Future<Object?> _stop(Map<String, Object?> args) async {
    final toy = args['toy'];
    if (toy == null) {
      final all = toys.connected;
      await stopAll();
      return {'stopped': [for (final t in all) {'id': t.id, 'name': t.name}]};
    }
    final targets = _targets(toy);
    for (final t in targets) {
      _release(t.id);
    }
    await Future.wait([for (final t in targets) toys.stop(t.id)]);
    return {'stopped': [for (final t in targets) {'id': t.id, 'name': t.name}]};
  }

  /// A toy's own cap was lowered on the Toys screen: what it plays was started under the old one,
  /// so it stops (the other toys play on). Never throws.
  Future<void> stopToy(String id) async {
    _release(id);
    await toys.stop(id);
  }

  /// Cancels every run and stops every toy. Never throws.
  Future<void> stopAll() async {
    for (final p in [..._runs.values]) {
      _cancel(p);
    }
    await toys.stopAll();
  }

  @override
  Future<void> onSafeStop() => stopAll();

  // ---- the link and the toys coming and going ----

  /// The desktop link came up or went down. Down: everything stops (the dead-man stop). Up: the
  /// desktop hears about the toys connected now.
  Future<void> linkChanged(bool online) async {
    if (_online == online) return;
    _online = online;
    if (!online) {
      await stopAll();
      return;
    }
    if (!on()) return;
    for (final t in toys.connected) {
      _toyConnected(t);
    }
  }

  void _toyConnected(RememberedToy t) {
    if (!on() || !_online) return;
    final features = [for (final f in toys.features(t)) ...ToyFeature.values.where((v) => v.wire == f)];
    unawaited(sendEvent(ToyConnectedEventData(id: t.id, label: _label(t.name), features: features, battery: toys.battery(t.id))).catchError((Object _) {}));
  }

  void _toyLost(RememberedToy t, String reason) {
    _release(t.id);
    if (!on() || !_online) return;
    final r = ToyLostReason.values.firstWhere((v) => v.wire == reason, orElse: () => ToyLostReason.lost);
    unawaited(sendEvent(ToyDisconnectedEventData(id: t.id, label: _label(t.name), reason: r)).catchError((Object _) {}));
  }

  static String _label(String name) => name.isEmpty ? 'Toy' : (name.length > 64 ? name.substring(0, 64) : name);
}

class _Played {
  const _Played({required this.id, required this.toys, required this.steps, required this.strength, required this.durationMs, required this.clamped});
  final String id;
  final List<Map<String, Object?>> toys;
  final List<ToyStep> steps;
  final double strength;
  final int durationMs;
  final bool clamped;
}
