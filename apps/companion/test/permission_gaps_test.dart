// Where the server policy turns a feature on and the app lacks the permission for it: the gaps,
// what the policy report says about them, and the fix buttons.
import 'package:companion/src/core/permission_gaps.dart';
import 'package:companion/src/core/settings.dart';
import 'package:companion/src/device/phone_actions.dart';
import 'package:companion/src/location/location_platform.dart';
import 'package:companion/src/sensors/phone_sensors.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'companion_test.dart' show serveDesktop;
import 'support/fakes.dart';

const _noOverlay = PhoneCaps(hasVibrator: true, policyAccess: true, canDrawOverlays: false, exactAlarms: true, wallpaper: true);

void main() {
  group('policyPermissionGaps', () {
    late Settings s;
    setUp(() async {
      s = Settings(MemoryDocStore());
      await s.load();
    });

    test('nothing pinned, nothing granted: no gaps (the user decides)', () async {
      await s.update(location: true, phoneOverlay: true);
      expect(policyPermissionGaps(s, const PermissionState(location: LocationAccess.denied, caps: PhoneCaps())), isEmpty);
    });

    test('unknown permissions are never gaps', () async {
      await s.applyPins({'location': true, 'phoneOverlay': true, 'cameraCaptures': true, 'health': true}, lockOverrides: false);
      expect(policyPermissionGaps(s, PermissionState.unknown), isEmpty);
    });

    test('a switch pinned off needs nothing', () async {
      await s.applyPins({'location': false, 'phoneOverlay': false}, lockOverrides: false);
      expect(policyPermissionGaps(s, const PermissionState(location: LocationAccess.denied, caps: _noOverlay)), isEmpty);
    });

    test('each pinned-on switch without its permission is a gap with its fix', () async {
      await s.applyPins({
        'desktopNotifications': true,
        'todoReminders': true,
        'location': true,
        'drivingDetection': true,
        'mediaPlayback': true,
        'phoneNotifications': true,
        'health': true,
        'phoneFocus': true,
        'phoneOverlay': true,
        'phoneAlarms': true,
        'phoneWallpaper': true,
        'cameraCaptures': true,
        'voiceRequests': true,
        'phoneToys': true,
      }, lockOverrides: false);
      final gaps = policyPermissionGaps(
        s,
        const PermissionState(
          notifications: false,
          location: LocationAccess.whileInUse,
          driving: DrivingMode.noPermission,
          media: MediaMode.noPermission,
          notificationAccess: NotificationForwardMode.noPermission,
          healthInstalled: true,
          health: false,
          caps: PhoneCaps(),
          camera: false,
          microphone: false,
          bluetooth: false,
        ),
      );
      expect({for (final g in gaps) g.setting: g.fix}, {
        'desktopNotifications': PermissionFix.notifications,
        'location': PermissionFix.backgroundLocation,
        'drivingDetection': PermissionFix.activityRecognition,
        'mediaPlayback': PermissionFix.notificationAccess,
        'phoneNotifications': PermissionFix.notificationAccess,
        'health': PermissionFix.health,
        'phoneFocus': PermissionFix.doNotDisturb,
        'phoneOverlay': PermissionFix.overlay,
        'phoneAlarms': PermissionFix.exactAlarms,
        'phoneWallpaper': null, // the phone cannot: shown, no button
        'cameraCaptures': PermissionFix.camera,
        'voiceRequests': PermissionFix.microphone,
        'phoneToys': PermissionFix.bluetooth,
      });
      expect(gaps.first.title, 'Notifications from the server, To-do reminders', reason: 'one notification gap names every switch that needs it');
    });

    test('health access given before sleep was added asks again for sleep', () async {
      await s.applyPins({'health': true}, lockOverrides: false);
      final gaps = policyPermissionGaps(s, const PermissionState(healthInstalled: true, health: true, healthSleep: false));
      expect(gaps.map((g) => (g.setting, g.fix, g.problem)), [('health', PermissionFix.health, 'Health Connect has not given Companion access to sleep.')]);
      expect(policyPermissionGaps(s, const PermissionState(healthInstalled: true, health: true, healthSleep: true)), isEmpty);
    });

    test('location: no access at all asks for it; Health Connect missing has no button', () async {
      await s.applyPins({'location': true, 'health': true}, lockOverrides: false);
      final gaps = policyPermissionGaps(s, const PermissionState(location: LocationAccess.denied, healthInstalled: false));
      expect(gaps.map((g) => (g.setting, g.fix)), [('location', PermissionFix.location), ('health', null)]);
    });

    test('iOS has no background service to need notifications for', () async {
      await s.applyPins({'serviceEnabled': true}, lockOverrides: false);
      expect(policyPermissionGaps(s, const PermissionState(notifications: false), ios: true), isEmpty);
      expect(policyPermissionGaps(s, const PermissionState(notifications: false)), hasLength(1));
    });
  });

  group('the core', () {
    late Harness h;
    tearDown(() => h.dispose());

    Future<ResultFrame> apply(Map<String, Object?> args) async {
      final r = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(CallFrame(seq: 0, id: 'p-${DateTime.now().microsecondsSinceEpoch}', ability: 'policy', method: 'apply', args: args));
      return r;
    }

    test('a pinned switch without its permission is listed, reported to the server, and fixed by its button', () async {
      h = await Harness.create();
      h.phone.capsNow = _noOverlay;
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      expect(h.core.permissionGaps, isEmpty);

      final r = await apply({
        'policy': {
          'settings': {'phoneOverlay': true},
        },
      });
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      expect(h.core.permissionGaps.map((g) => g.setting), ['phoneOverlay']);
      expect((r.value as Map)['problems'], [contains('Overlays: Companion may not display over other apps.')]);

      h.phone.grantOnOpen = true;
      await h.core.fixPermission(PermissionFix.overlay);
      expect(h.phone.overlaySettingsOpened, 1);
      expect(h.core.permissionGaps, isEmpty);
    });

    test('voice requests pinned on without the microphone: a gap whose button asks for it', () async {
      final perms = FakeRuntimePermissions()..microphoneGranted = false;
      h = await Harness.create(runtimePermissions: perms);
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final r = await apply({
        'policy': {
          'settings': {'voiceRequests': true},
        },
      });
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      final gap = h.core.permissionGaps.single;
      expect((gap.setting, gap.title, gap.problem, gap.fix), ('voiceRequests', 'Voice requests', 'Companion has no microphone access.', PermissionFix.microphone));
      expect((r.value as Map)['problems'], [contains('Voice requests: Companion has no microphone access.')]);

      await h.core.fixPermission(PermissionFix.microphone);
      expect(perms.microphoneRequests, 1);
      expect(perms.appSettingsOpened, 0);
      expect(h.core.permissionGaps, isEmpty);
    });

    test('a microphone refused for good opens the app settings', () async {
      final perms = FakeRuntimePermissions()
        ..microphoneGranted = false
        ..grant = false;
      h = await Harness.create(runtimePermissions: perms);
      await h.core.init();
      await h.core.fixPermission(PermissionFix.microphone);
      expect(perms.microphoneRequests, 1);
      expect(perms.appSettingsOpened, 1);
    });

    test('letting go of the pin clears the gap', () async {
      h = await Harness.create();
      h.phone.capsNow = _noOverlay;
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await apply({
        'policy': {
          'settings': {'phoneOverlay': true},
        },
      });
      expect(h.core.permissionGaps, hasLength(1));
      await apply({'policy': null});
      expect(h.core.permissionGaps, isEmpty);
    });
  });
}
