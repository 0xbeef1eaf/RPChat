// The desktop policy's `companion` block on the phone: pinned settings, locked per-character
// switches, no unpairing, and the device-owner switches — through `policy.apply`, kept across a
// restart, and let go of when the desktop revokes the phone.
import 'package:companion/src/core/companion_policy.dart';
import 'package:companion/src/core/settings.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'companion_test.dart' show serveDesktop;
import 'support/fakes.dart';

void main() {
  group('Settings pins', () {
    late Settings s;
    setUp(() async {
      s = Settings(MemoryDocStore());
      await s.load();
    });

    test('a pinned key ignores update and goes back to the user\'s own value when let go', () async {
      await s.update(phoneToys: true, memoryClearMs: 30000);
      final changed = await s.applyPins(s.pinsFrom({'phoneToys': false, 'memoryClearMs': 45000, 'unknown': true, 'phoneLock': 'yes'}), lockOverrides: false);
      expect(changed, {'phoneToys', 'memoryClearMs'});
      expect(s.phoneToys, isFalse);
      expect(s.isPinned('phoneLock'), isFalse, reason: 'a value of the wrong type is not a pin');
      await s.update(phoneToys: true, memoryClearMs: 10000);
      expect(s.phoneToys, isFalse);
      expect(s.memoryClearMs, 45000);
      await s.applyPins(const {}, lockOverrides: false);
      expect(s.phoneToys, isTrue);
      expect(s.memoryClearMs, 30000);
    });

    test('a safety cap is pinned like any other setting: raised or lowered, and the user cannot change it', () async {
      await s.update(toysMaxStrength: 0.4, lockMaxMs: 2 * 86400000);
      final changed = await s.applyPins({'toysMaxStrength': 1.0, 'lockMaxMs': 86400000}, lockOverrides: false);
      expect(changed, {'toysMaxStrength', 'lockMaxMs'});
      expect(s.toysMaxStrength, 1.0);
      expect(s.lockMaxMs, 86400000);
      expect(s.isPinned('lockMaxMs'), isTrue);
      await s.update(toysMaxStrength: 0.1, lockMaxMs: 3600000);
      expect(s.toysMaxStrength, 1.0);
      expect(s.lockMaxMs, 86400000);
      await s.applyPins(const {}, lockOverrides: false);
      expect(s.toysMaxStrength, 0.4);
      expect(s.lockMaxMs, 2 * 86400000);
    });

    test('a pinned ability overrules every character, and locked overrides freeze the switches', () async {
      await s.setCharacterPermission('a/b', 'toys', true);
      expect(s.abilityAllowedFor('a/b', 'toys'), isTrue);
      await s.applyPins({'phoneToys': false}, lockOverrides: false);
      expect(s.abilityAllowedFor('a/b', 'toys'), isFalse);
      expect(s.anyAllowedFor('toys'), isFalse);
      await s.setCharacterPermission('a/b', 'toys', true);
      expect(s.characterPermissions['a/b']?['toys'], isTrue, reason: 'unchanged: the switch is locked, not cleared');

      await s.setCharacterPermission('a/b', 'vibrate', true);
      await s.applyPins(const {}, lockOverrides: true);
      expect(s.abilityAllowedFor('a/b', 'vibrate'), isFalse, reason: 'every character follows the phone\'s own switch');
      await s.setCharacterPermission('a/b', 'audio', false);
      expect(s.characterPermissions['a/b']?.containsKey('audio'), isNot(isTrue));
    });

    test('the own values survive a restart', () async {
      final docs = MemoryDocStore();
      final a = Settings(docs);
      await a.load();
      await a.update(phoneAudio: false);
      await a.applyPins({'phoneAudio': true}, lockOverrides: false);
      final b = Settings(docs);
      await b.load();
      await b.applyPins({'phoneAudio': true}, lockOverrides: false);
      expect(b.phoneAudio, isTrue);
      await b.applyPins(const {}, lockOverrides: false);
      expect(b.phoneAudio, isFalse);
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

    test('hello always offers policy; apply pins, locks and reports the device owner', () async {
      final owner = FakeDeviceOwner();
      h = await Harness.create(deviceOwner: owner);
      serveDesktop(h.desktop);
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      expect((await hello).abilities, contains('policy'));
      await h.online();
      final r = await apply({
        'policy': {
          'settings': {'serviceEnabled': true, 'phoneToys': false},
          'allowUnpair': false,
          'allowCharacterOverrides': false,
          'deviceOwner': {'blockSafeBoot': true},
        },
        'managedBy': 'family PC',
      });
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      expect(r.value, {
        'applied': true,
        'deviceOwner': 'owner',
        'uninstallBlocked': true,
        'forceStopBlocked': true,
        'permissionsLocked': 3,
        'safeBootBlocked': true,
        'factoryResetBlocked': false,
        'debuggingBlocked': false,
      });
      expect(h.core.settings.isPinned('phoneToys'), isTrue);
      expect(h.core.settings.overridesLocked, isTrue);
      expect(h.core.canUnpair, isFalse);
      expect(h.core.policy.byLine, contains('family PC'));
      await expectLater(h.core.unpair(), throwsStateError);
      expect(h.core.paired, isTrue);
      expect((await h.core.pair('anything')).error, contains('disabled'));
    });

    test('a phone that is not the device owner says so, and the policy holds after a restart', () async {
      final docs = MemoryDocStore();
      final secrets = MemorySecretStore();
      h = await Harness.create(deviceOwner: FakeDeviceOwner(owner: false), docs: docs, secrets: secrets);
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final r = await apply({'policy': {'settings': {'phoneAudio': false}, 'deviceOwner': <String, Object?>{}}});
      final v = r.value as Map;
      expect(v['deviceOwner'], 'none');
      expect((v['problems'] as List).single, contains('dpm set-device-owner'));
      final desktop = h.desktop;
      await h.dispose();

      h = await Harness.create(deviceOwner: FakeDeviceOwner(owner: false), docs: docs, secrets: secrets, desktop: desktop);
      await h.core.init();
      expect(h.core.settings.isPinned('phoneAudio'), isTrue, reason: 'held before the desktop is reached');
      await h.core.setPhoneAudio(true);
      expect(h.core.settings.phoneAudio, isFalse);
    });

    test('policy null lets go; a revoke by the desktop releases what the policy held', () async {
      final owner = FakeDeviceOwner();
      h = await Harness.create(deviceOwner: owner);
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.core.settings.update(phoneToys: true);
      await apply({'policy': {'settings': {'phoneToys': false}, 'allowUnpair': false, 'deviceOwner': <String, Object?>{}}});
      expect(h.core.settings.phoneToys, isFalse);

      final released = await apply({'policy': null});
      expect((released.value as Map)['uninstallBlocked'], isFalse);
      expect(h.core.settings.phoneToys, isTrue);
      expect(h.core.canUnpair, isTrue);

      await apply({'policy': {'allowUnpair': false, 'deviceOwner': <String, Object?>{}}});
      await h.desktop.sendLive(const ByeFrame(seq: 0, reason: ByeReason.revoked));
      h.desktop.live!.closeFromDesktop(CloseCodes.normal);
      await h.settle(200);
      expect(h.core.paired, isFalse);
      expect(h.core.policy.active, isFalse);
      expect(owner.applied.last.any, isFalse);
      expect(await h.core.releaseDeviceOwner(), isTrue);
      expect(owner.releases, 1);
    });

    test('a malformed block is refused as INVALID_ARGUMENT', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      final r = await apply({'policy': 'everything'});
      expect(r.ok, isFalse);
      expect(r.error?.code, 'INVALID_ARGUMENT');
    });
  });

  test('CompanionPolicy round-trips through its document', () {
    final p = CompanionPolicy.fromApply({
      'policy': {'settings': {'phoneLock': true}, 'allowCharacterOverrides': false, 'deviceOwner': {'blockUninstall': false}},
      'managedBy': 'X',
    });
    final back = CompanionPolicy.fromJson(p.toJson());
    expect(back.settings, {'phoneLock': true});
    expect(back.allowCharacterOverrides, isFalse);
    expect(back.deviceOwner?.blockUninstall, isFalse);
    expect(back.deviceOwner?.blockForceStop, isTrue);
    expect(back.managedBy, 'X');
    expect(back.allowClearGeofences, isTrue);
  });

  test('allowClearGeofences: false alone is an active policy and survives the round trip', () {
    final p = CompanionPolicy.fromApply({
      'policy': {'allowClearGeofences': false},
    });
    expect(p.active, isTrue);
    expect(p.allowClearGeofences, isFalse);
    expect(p.allowUnpair, isTrue);
    expect(p.toJson()['policy'], {'allowClearGeofences': false});
    expect(CompanionPolicy.fromJson(p.toJson()).allowClearGeofences, isFalse);
  });

  test('allowStop: false is an active policy and survives the round trip', () {
    final p = CompanionPolicy.fromApply({
      'policy': {'allowStop': false},
    });
    expect(p.active, isTrue);
    expect(p.allowStop, isFalse);
    expect(p.toJson()['policy'], {'allowStop': false});
    expect(CompanionPolicy.fromJson(p.toJson()).allowStop, isFalse);
    expect(const CompanionPolicy().allowStop, isTrue);
  });

  test('the server-sent calendar and to-do switches are read, kept and round-tripped', () {
    final p = CompanionPolicy.fromApply({
      'policy': {'allowDeleteCalendarEvents': false, 'allowRemoveTodos': false},
    });
    expect(p.active, isTrue);
    expect(p.allowDeleteCalendarEvents, isFalse);
    expect(p.allowRemoveTodos, isFalse);
    expect(p.allowClearGeofences, isTrue);
    final back = CompanionPolicy.fromJson(p.toJson());
    expect(back.allowDeleteCalendarEvents, isFalse);
    expect(back.allowRemoveTodos, isFalse);
    expect(const CompanionPolicy().allowDeleteCalendarEvents, isTrue);
  });
}
