/// `app-block`: keeps the user out of chosen apps for a while (`sdk.phone.blockApps({ packages,
/// durationMs, message })`, `unblockApps`). Companion's accessibility service sees which app comes
/// to the front and sends a blocked one home with the message. It always ends: on Stop (and the
/// safeword), when driving starts, at its time, and never later than the user's own cap
/// (`appBlockMaxMs`, at most 8 hours). Settings, the phone app and Companion are never blocked.
library;

import 'dart:async';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show EventData, HostEventEventData;

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import '../device/phone_extras.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';

const appBlockAbility = 'app-block';
const appBlockMaxPackages = 50;
const appBlockMinMs = 60000;
const appBlockCapMs = 8 * 3600000;
const _doc = 'phone-app-block';

/// Apps that stay reachable whatever a block lists: the way out (settings), calls, Companion.
const neverBlocked = {
  'app.rpchat.companion',
  'com.android.settings',
  'com.android.systemui',
  'com.android.phone',
  'com.android.dialer',
  'com.google.android.dialer',
  'com.samsung.android.dialer',
  'com.android.emergency',
  'com.google.android.apps.safetyhub',
};

class AppBlockAbility with AbilityHooks implements Ability {
  AppBlockAbility({
    required this.extras,
    required this.caps,
    required this.on,
    required this.maxMs,
    required this.drivingGuard,
    required this.docs,
    required this.sendEvent,
    required this.now,
  });

  final PhoneExtras extras;
  final PhoneCaps Function() caps;
  final bool Function() on;

  /// The user's cap on one block, ms.
  final int Function() maxMs;
  final DrivingGuard drivingGuard;
  final DocStore docs;
  final Future<void> Function(EventData data, {String? id}) sendEvent;
  final int Function() now;

  /// The running block: who set it, until when.
  ({String characterRef, int until, List<String> packages})? _block;
  Timer? _end;
  StreamSubscription<Object?>? _blocked;

  ({String characterRef, int until, List<String> packages})? get current => _block;

  @override
  String get name => appBlockAbility;

  @override
  bool get enabled => on() && caps().appBlocker;

  @override
  Future<void> start() async {
    drivingGuard.onDrivingStarts(() => unawaited(end('driving')));
    _blocked ??= extras.appBlocked.listen((b) {
      final block = _block;
      if (block == null) return;
      unawaited(sendEvent(HostEventEventData(eventName: 'phone-app-blocked', data: {'package': b.package, 'app': b.app, 'characterRef': block.characterRef})));
    });
    final j = await docs.read(_doc);
    if (j is Map && j['until'] is int && j['characterRef'] is String) {
      _block = (characterRef: j['characterRef'] as String, until: j['until'] as int, packages: [...(j['packages'] as List? ?? const []).whereType<String>()]);
      if (_block!.until <= now() || !on()) {
        await end('time');
      } else {
        _schedule();
      }
    }
  }

  void _schedule() {
    _end?.cancel();
    final b = _block;
    if (b == null) return;
    _end = Timer(Duration(milliseconds: (b.until - now()).clamp(0, appBlockCapMs)), () => unawaited(end('time')));
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'set':
        if (!on()) switchedOff('App blocking');
        if (!caps().appBlocker) notPermitted('Companion\'s accessibility service is not switched on', 'no-permission');
        drivingGuard.check(name);
        final ref = stringArg(args, 'characterRef', max: 300) ?? '';
        final raw = args['packages'];
        if (raw is! List || raw.isEmpty || raw.length > appBlockMaxPackages || raw.any((p) => p is! String || p.isEmpty || p.length > 200)) {
          invalid('packages must be a list of 1..$appBlockMaxPackages package names');
        }
        final packages = {...raw.cast<String>()}.where((p) => !neverBlocked.contains(p)).toList();
        if (packages.isEmpty) invalid('none of those apps may be blocked');
        final cap = maxMs().clamp(appBlockMinMs, appBlockCapMs);
        final asked = intArg(args, 'durationMs', min: appBlockMinMs) ?? cap;
        final ms = asked.clamp(appBlockMinMs, cap);
        final message = stringArg(args, 'message', max: 200) ?? '';
        final until = now() + ms;
        try {
          await extras.blockApps(packages, until, message);
        } on Object catch (e) {
          throw AbilityError(ErrorCodes.capabilityFailed, 'the apps could not be blocked: $e');
        }
        _block = (characterRef: ref, until: until, packages: packages);
        await docs.write(_doc, {'characterRef': ref, 'until': until, 'packages': packages});
        _schedule();
        return {'packages': packages, 'until': until, 'durationMs': ms, 'clamped': asked > cap};
      case 'stop':
        return {'stopped': await end('stopped')};
      default:
        unknownMethod(name, method);
    }
  }

  /// Ends the block (if any): `phone-apps-unblocked { reason }` for the character that set it.
  Future<bool> end(String reason) async {
    _end?.cancel();
    _end = null;
    final b = _block;
    try {
      await extras.clearAppBlock();
    } on Object {
      // The service checks the time itself too.
    }
    if (b == null) return false;
    _block = null;
    await docs.write(_doc, null);
    await sendEvent(HostEventEventData(eventName: 'phone-apps-unblocked', data: {'characterRef': b.characterRef, 'reason': reason}));
    return true;
  }

  @override
  Future<void> onSafeStop() async {
    await end('safe-stop');
  }
}
