// App usage, full-screen alerts, system settings, torch, screenshots and app blocking: each
// ability against a fake Kotlin side (switch, permission, driving, Stop).
import 'dart:io';

import 'package:companion/src/abilities/ability.dart';
import 'package:companion/src/abilities/alert.dart';
import 'package:companion/src/abilities/app_block.dart';
import 'package:companion/src/abilities/screenshot.dart';
import 'package:companion/src/abilities/system_settings.dart';
import 'package:companion/src/abilities/torch.dart';
import 'package:companion/src/abilities/usage.dart';
import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/core/permission_gaps.dart';
import 'package:companion/src/core/settings.dart';
import 'package:companion/src/device/phone_actions.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

Future<AbilityError> refused(Future<Object?> f) async {
  try {
    await f;
  } on AbilityError catch (e) {
    return e;
  }
  fail('expected an AbilityError');
}

const allCaps = PhoneCaps(usageAccess: true, fullScreenIntent: true, writeSettings: true, torch: true, appBlocker: true);

void main() {
  late FakeExtras extras;
  late DrivingGuard driving;
  late MemoryDocStore docs;
  late List<EventData> events;
  var caps = allCaps;
  var on = true;
  var now = 1000000;
  Future<void> send(EventData e, {String? id}) async => events.add(e);

  setUp(() {
    extras = FakeExtras();
    driving = DrivingGuard();
    docs = MemoryDocStore();
    events = [];
    caps = allCaps;
    on = true;
    now = 1000000;
  });

  test('usage: stats in minutes, the switch and the permission, watch lists raise phone-app-opened', () async {
    final u = UsageAbility(extras: extras, caps: () => caps, on: () => on, docs: docs, sendEvent: send, now: () => now);
    now = 30 * 86400000;
    extras.uses = [(package: 'com.a', app: 'A', ms: 600000, lastUsed: 5)];
    final stats = await u.call('stats', {'since': 0}) as Map;
    expect(stats['apps'], [
      {'package': 'com.a', 'app': 'A', 'minutes': 10, 'lastUsed': 5},
    ]);
    expect(stats['since'], now - usageMaxDays * 86400000);

    await u.call('watch', {'characterRef': 'p/c', 'packages': ['com.game']});
    extras.front = (package: 'com.other', app: 'Other', since: 1);
    await u.poll();
    extras.front = (package: 'com.game', app: 'Game', since: 2);
    await u.poll();
    await u.poll(); // still in front: once
    expect(events, hasLength(1));
    final e = events.single as HostEventEventData;
    expect(e.eventName, 'phone-app-opened');
    expect(e.data, {'package': 'com.game', 'app': 'Game', 'characterRef': 'p/c'});
    // Kept across a restart.
    final again = UsageAbility(extras: extras, caps: () => caps, on: () => on, docs: docs, sendEvent: send, now: () => now);
    await again.start();
    expect(again.watching, {'p/c': {'com.game'}});
    again.refresh();
    on = false;
    u.refresh();
    again.refresh();

    expect((await refused(u.call('foreground', {}))).details?['reason'], 'ability-off');
    on = true;
    caps = const PhoneCaps();
    expect((await refused(u.call('foreground', {}))).details?['reason'], 'no-permission');
  });

  test('alert: shows with buttons, taps go back as notify-action, refused while driving, Stop hides', () async {
    final a = AlertAbility(extras: extras, caps: () => caps, on: () => on, drivingGuard: driving, fetchBlob: (_, _) async => null, sendEvent: send);
    await a.start();
    final r = await a.call('show', {
      'id': 'al-1',
      'title': 'Wake up',
      'text': 'Now',
      'buttons': [
        {'id': 'ok', 'label': 'OK'},
        {'id': 'snooze'},
      ],
    }) as Map;
    expect(r, {'id': 'al-1', 'timeoutMs': alertDefaultMs});
    expect(extras.alerts.single['buttons'], [(id: 'ok', label: 'OK'), (id: 'snooze', label: 'snooze')]);
    extras.actions.add((id: 'al-1', actionId: 'ok'));
    await Future<void>.delayed(Duration.zero);
    final tap = events.single as NotifyActionEventData;
    expect((tap.notificationId, tap.actionId), ('al-1', 'ok'));

    expect((await refused(a.call('show', {'id': 'x', 'title': 't', 'buttons': List.filled(4, {'id': 'b'})}))).code, ErrorCodes.invalidArgument);
    driving.update(true);
    expect((await refused(a.call('show', {'id': 'x', 'title': 't'}))).details?['reason'], 'driving');
    await a.onSafeStop();
    expect(extras.dismissed, [null]);
    caps = const PhoneCaps();
    driving.update(false);
    expect((await refused(a.call('show', {'id': 'x', 'title': 't'}))).details?['reason'], 'no-permission');
  });

  test('system settings: brightness and timeout come back on time, sounds and everything on Stop', () async {
    final dir = await Directory.systemTemp.createTemp('rpchat-sound');
    addTearDown(() => dir.delete(recursive: true));
    final s = SystemSettingsAbility(
      extras: extras,
      caps: () => caps,
      on: () => on,
      drivingGuard: driving,
      docs: docs,
      fetchBlob: (id, _) async => File('${dir.path}/$id')..writeAsStringSync('x'),
      now: () => now,
    );
    await s.call('brightness', {'level': 1.0, 'durationMs': 1000});
    expect(extras.brightnessNow, (value: 255, auto: false));
    await Future<void>.delayed(const Duration(milliseconds: 1100));
    expect(extras.brightnessNow, (value: 100, auto: true));
    expect(s.saved, isEmpty);

    await s.call('keepScreenOn', {'durationMs': 3600000});
    expect(extras.timeoutNow, 3600000);
    await s.call('sound', {'kind': 'ringtone', 'blob': 'b1', 'mime': 'audio/mpeg'});
    await s.call('sound', {'kind': 'ringtone', 'blob': 'b2', 'mime': 'audio/mpeg'});
    expect(extras.soundOf['ringtone'], 'content://ours-1');
    expect(extras.deletedSounds, ['content://ours-0']);
    expect((await docs.read('phone-system-settings') as Map).keys, containsAll(['screen', 'ringtone']));

    driving.update(true);
    expect((await refused(s.call('brightness', {'level': 0.5}))).details?['reason'], 'driving');
    await s.onSafeStop();
    expect(extras.timeoutNow, 30000);
    expect(extras.soundOf['ringtone'], 'content://user-ring');
    expect(s.saved, isEmpty);
  });

  test('torch: plays a checked pattern, capped at ten minutes, stops on Stop', () async {
    final t = TorchAbility(extras: extras, caps: () => caps, on: () => on, drivingGuard: driving);
    final r = await t.call('play', {
      'pattern': [
        {'on': true, 'ms': 10},
        {'on': false, 'ms': 200},
      ],
      'repeat': 3,
    }) as Map;
    expect(extras.torches.single.$1, [(on: true, ms: torchStepMinMs), (on: false, ms: 200)]);
    expect(r, {'durationMs': 750, 'clamped': false});
    expect((await t.call('play', {'pattern': [{'on': true, 'ms': 100}], 'repeat': 0}) as Map)['durationMs'], torchMaxRunMs);
    await t.onSafeStop();
    expect(extras.torchStops, 1);
    on = false;
    expect((await refused(t.call('play', {'pattern': [{'on': true, 'ms': 100}]}))).details?['reason'], 'ability-off');
  });

  test('screenshot: uploads the PNG and deletes it; a decline is reason declined', () async {
    final dir = await Directory.systemTemp.createTemp('rpchat-shot');
    addTearDown(() => dir.delete(recursive: true));
    final uploads = <(String, String)>[];
    final s = ScreenshotAbility(extras: extras, on: () => on, drivingGuard: driving, upload: (p, m) async {
      uploads.add((p, m));
      return 'up-1';
    });
    final file = File('${dir.path}/s.png')..writeAsStringSync('png');
    extras.screenshotPath = file.path;
    expect(await s.call('take', {}), {'upload': 'up-1', 'mime': 'image/png'});
    expect(uploads, [(file.path, 'image/png')]);
    expect(file.existsSync(), isFalse);
    extras.screenshotError = 'declined';
    final e = await refused(s.call('take', {}));
    expect((e.code, e.details?['reason']), (ErrorCodes.capabilityFailed, 'declined'));
  });

  test('app block: capped by the user, never blocks settings, ends on Stop, driving and time', () async {
    var cap = 3600000;
    final b = AppBlockAbility(extras: extras, caps: () => caps, on: () => on, maxMs: () => cap, drivingGuard: driving, docs: docs, sendEvent: send, now: () => now);
    await b.start();
    final r = await b.call('set', {'characterRef': 'p/c', 'packages': ['com.game', 'com.android.settings'], 'durationMs': 99 * 3600000, 'message': 'No'}) as Map;
    expect(r, {'packages': ['com.game'], 'until': now + cap, 'durationMs': cap, 'clamped': true});
    expect(extras.block!.$1, ['com.game']);
    expect((extras.block!.$2, extras.block!.$3), (now + cap, 'No'));
    extras.blocked.add((package: 'com.game', app: 'Game'));
    await Future<void>.delayed(Duration.zero);
    expect((events.single as HostEventEventData).eventName, 'phone-app-blocked');

    await b.onSafeStop();
    expect(extras.block, isNull);
    final ended = events.last as HostEventEventData;
    expect((ended.eventName, ended.data?['reason']), ('phone-apps-unblocked', 'safe-stop'));

    await b.call('set', {'characterRef': 'p/c', 'packages': ['com.game']});
    driving.update(true);
    await Future<void>.delayed(Duration.zero);
    expect(extras.block, isNull);
    expect((events.last as HostEventEventData).data?['reason'], 'driving');
    expect((await refused(b.call('set', {'packages': ['com.game']}))).details?['reason'], 'driving');
    driving.update(false);

    // A block saved before a restart whose time is up ends at start.
    await docs.write('phone-app-block', {'characterRef': 'p/c', 'until': now - 1, 'packages': ['com.game']});
    final again = AppBlockAbility(extras: extras, caps: () => caps, on: () => on, maxMs: () => cap, drivingGuard: DrivingGuard(), docs: docs, sendEvent: send, now: () => now);
    await again.start();
    expect(again.current, isNull);
    expect((events.last as HostEventEventData).data?['reason'], 'time');
    caps = const PhoneCaps();
    expect((await refused(again.call('set', {'packages': ['com.game']}))).details?['reason'], 'no-permission');
  });

  test('permission gaps list the new switches the policy pins', () async {
    final settings = Settings(MemoryDocStore());
    await settings.applyPins({'phoneUsage': true, 'phoneAlerts': true, 'phoneSystemSettings': true, 'phoneAppBlock': true}, lockOverrides: false);
    final gaps = policyPermissionGaps(settings, const PermissionState(caps: PhoneCaps()));
    expect(gaps.map((g) => g.fix), [PermissionFix.usageAccess, PermissionFix.fullScreenAlerts, PermissionFix.writeSettings, PermissionFix.accessibility]);
    expect(settings.abilityAllowedFor('p/c', 'app-block'), isTrue);
  });
}
