/// `usage`: which apps the user spends time in (`sdk.phone.usage`, `foregroundApp`, `watchApps`).
/// Needs "Usage access", granted in the system settings. Reading only: not refused while driving.
///
/// - `stats { since }`: time in front per app since then (at most 7 days back), most first.
/// - `foreground`: the app in front now.
/// - `watch { packages }`: the calling character's watch list (empty clears it). While any list
///   is set the phone looks every few seconds, and an app from a list coming to the front raises
///   `phone-app-opened { package, app, characterRef }` for each character watching it.
library;

import 'dart:async';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show EventData, HostEventEventData;

import '../device/phone_actions.dart';
import '../device/phone_extras.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';

const usageAbility = 'usage';
const usageMaxDays = 7;
const usageWatchMax = 50;
const usagePoll = Duration(seconds: 5);
const _doc = 'phone-usage-watch';

class UsageAbility with AbilityHooks implements Ability {
  UsageAbility({required this.extras, required this.caps, required this.on, required this.docs, required this.sendEvent, required this.now});

  final PhoneExtras extras;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DocStore docs;
  final Future<void> Function(EventData data, {String? id}) sendEvent;
  final int Function() now;

  /// characterRef -> packages it watches.
  final Map<String, Set<String>> _watch = {};
  Timer? _timer;
  String? _front;

  Map<String, Set<String>> get watching => {for (final e in _watch.entries) e.key: Set.unmodifiable(e.value)};

  @override
  String get name => usageAbility;

  @override
  bool get enabled => on() && caps().usageAccess;

  @override
  Future<void> start() async {
    final j = await docs.read(_doc);
    if (j is Map) {
      for (final e in j.entries) {
        if (e.key is String && e.value is List) _watch[e.key as String] = {...(e.value as List).whereType<String>()};
      }
    }
    _schedule();
  }

  void _schedule() {
    final want = _watch.isNotEmpty && enabled;
    if (want && _timer == null) {
      _timer = Timer.periodic(usagePoll, (_) => unawaited(poll()));
    } else if (!want) {
      _timer?.cancel();
      _timer = null;
      _front = null;
    }
  }

  /// One look at the app in front (the timer's tick; tests call it).
  Future<void> poll() async {
    if (_watch.isEmpty || !enabled) return _schedule();
    final ForegroundApp? app;
    try {
      app = await extras.foregroundApp();
    } on Object {
      return;
    }
    if (app == null || app.package == _front) return;
    _front = app.package;
    for (final e in _watch.entries) {
      if (!e.value.contains(app.package)) continue;
      await sendEvent(HostEventEventData(eventName: 'phone-app-opened', data: {'package': app.package, 'app': app.app, 'characterRef': e.key}));
    }
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (!on()) switchedOff('App usage');
    if (!caps().usageAccess) notPermitted('the phone has not given Companion usage access', 'no-permission');
    switch (method) {
      case 'stats':
        final since = intArg(args, 'since') ?? now() - 86400000;
        final from = since.clamp(now() - usageMaxDays * 86400000, now());
        final apps = await _guard(() => extras.usage(from));
        return {
          'since': from,
          'apps': [for (final a in apps) {'package': a.package, 'app': a.app, 'minutes': (a.ms / 60000).round(), 'lastUsed': a.lastUsed}],
        };
      case 'foreground':
        final app = await _guard(extras.foregroundApp);
        return app == null ? {'package': null} : {'package': app.package, 'app': app.app, 'since': app.since};
      case 'watch':
        final ref = stringArg(args, 'characterRef', max: 300);
        if (ref == null || ref.isEmpty) invalid('characterRef is required');
        final raw = args['packages'];
        if (raw is! List || raw.length > usageWatchMax || raw.any((p) => p is! String || p.isEmpty || p.length > 200)) {
          invalid('packages must be a list of at most $usageWatchMax package names');
        }
        if (raw.isEmpty) {
          _watch.remove(ref);
        } else {
          _watch[ref] = {...raw.cast<String>()};
        }
        await docs.write(_doc, {for (final e in _watch.entries) e.key: [...e.value]});
        _schedule();
        return {'packages': [...?_watch[ref]]};
      default:
        unknownMethod(name, method);
    }
  }

  Future<T> _guard<T>(Future<T> Function() f) async {
    try {
      return await f();
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'app usage could not be read: $e');
    }
  }

  /// The switch went off (or access was taken away): stop looking. The lists stay for later.
  void refresh() => _schedule();
}
