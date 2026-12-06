/// The set timer for workout items: a tap per set, then a rest countdown, step by step.
///
/// Pure logic over a clock: the screen calls [tap] and [tick] (once a second), tests drive the
/// clock by hand. A beat track (`media.playPlaylist` with `bpm`, request 28) is out of scope
/// here; [SetTimerHooks] is where it plugs in.
library;

import 'package:flutter/foundation.dart';

import 'todo_model.dart';

enum SetPhase {
  /// Doing a set: tap when it is done.
  working,

  /// Resting between sets; [SetTimer.restLeft] counts down.
  resting,

  /// Every set of every step is done.
  finished,
}

/// Where the beat track would start and stop (out of scope for now: nothing is wired).
class SetTimerHooks {
  const SetTimerHooks({this.onWork, this.onRest, this.onFinished});

  /// A set starts (a beat track would play here, at the step's tempo).
  final void Function(TodoStep step, int set)? onWork;

  /// A rest starts (the beat would pause).
  final void Function(TodoStep step, Duration rest)? onRest;
  final VoidCallback? onFinished;
}

class SetTimer extends ChangeNotifier {
  SetTimer(this.steps, {DateTime Function()? now, this.hooks = const SetTimerHooks(), this.defaultRest = Duration.zero})
      : _now = now ?? DateTime.now {
    if (steps.isEmpty) {
      _phase = SetPhase.finished;
    } else {
      hooks.onWork?.call(steps.first, 1);
    }
  }

  final List<TodoStep> steps;
  final SetTimerHooks hooks;

  /// Rest for steps that do not say (0: none, go straight to the next set).
  final Duration defaultRest;
  final DateTime Function() _now;

  int _step = 0;
  int _set = 1;
  SetPhase _phase = SetPhase.working;
  DateTime? _restEnds;

  SetPhase get phase => _phase;
  int get stepIndex => _step;
  TodoStep? get step => _phase == SetPhase.finished ? null : steps[_step];

  /// The set being done or rested after, from 1.
  int get set => _set;

  /// Sets in this step (a step without sets counts as one).
  int get setsInStep => step?.sets ?? 1;

  /// Time left of the rest, rounded up to whole seconds; zero when not resting.
  Duration get restLeft {
    final end = _restEnds;
    if (_phase != SetPhase.resting || end == null) return Duration.zero;
    final left = end.difference(_now());
    if (left.isNegative) return Duration.zero;
    return Duration(seconds: (left.inMilliseconds / 1000).ceil());
  }

  /// Sets done so far over every step, and the total.
  int get doneSets {
    var n = 0;
    for (var i = 0; i < _step && i < steps.length; i++) {
      n += steps[i].sets ?? 1;
    }
    if (_phase == SetPhase.finished) return totalSets;
    return n + (_phase == SetPhase.resting ? _set : _set - 1);
  }

  int get totalSets => steps.fold(0, (n, s) => n + (s.sets ?? 1));

  /// The set is done (working), or skip the rest (resting).
  void tap() {
    switch (_phase) {
      case SetPhase.working:
        final rest = Duration(seconds: step!.restSec ?? defaultRest.inSeconds);
        final lastOfStep = _set >= setsInStep;
        final lastOfAll = lastOfStep && _step == steps.length - 1;
        if (lastOfAll) {
          _finish();
        } else if (rest > Duration.zero) {
          _phase = SetPhase.resting;
          _restEnds = _now().add(rest);
          hooks.onRest?.call(step!, rest);
        } else {
          _advance();
        }
      case SetPhase.resting:
        _advance();
      case SetPhase.finished:
        return;
    }
    notifyListeners();
  }

  /// Call once a second: ends a rest whose time is up.
  void tick() {
    if (_phase == SetPhase.resting && restLeft == Duration.zero) {
      _advance();
      notifyListeners();
    } else if (_phase == SetPhase.resting) {
      notifyListeners(); // the countdown moved
    }
  }

  /// Back to the start of the current step (a mistap).
  void restartStep() {
    if (_phase == SetPhase.finished) return;
    _set = 1;
    _phase = SetPhase.working;
    _restEnds = null;
    hooks.onWork?.call(step!, 1);
    notifyListeners();
  }

  void _advance() {
    _restEnds = null;
    if (_set < setsInStep) {
      _set++;
    } else if (_step < steps.length - 1) {
      _step++;
      _set = 1;
    } else {
      _finish();
      return;
    }
    _phase = SetPhase.working;
    hooks.onWork?.call(steps[_step], _set);
  }

  void _finish() {
    _phase = SetPhase.finished;
    _restEnds = null;
    hooks.onFinished?.call();
  }
}
