// Acting on the phone itself: vibrate, alarm, focus, wallpaper, overlay. Each ability against a
// fake Kotlin side, then the core: hello, switches, driving and Stop.
import 'dart:io';

import 'package:companion/src/abilities/alarm.dart';
import 'package:companion/src/abilities/focus.dart';
import 'package:companion/src/abilities/overlay.dart';
import 'package:companion/src/abilities/vibrate.dart';
import 'package:companion/src/abilities/wallpaper.dart';
import 'package:companion/src/core/calls.dart';
import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/device/device_bridge.dart';
import 'package:companion/src/device/phone_actions.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'companion_test.dart' show serveDesktop;
import 'support/fakes.dart';

Future<AbilityError> refused(Future<Object?> f) async {
  try {
    await f;
  } on AbilityError catch (e) {
    return e;
  }
  fail('expected an AbilityError');
}

void main() {
  late FakePhone phone;
  late DrivingGuard driving;
  late MemoryDocStore docs;
  var now = 1000000;
  setUp(() {
    phone = FakePhone();
    driving = DrivingGuard();
    docs = MemoryDocStore();
    now = 1000000;
  });

  group('vibrate', () {
    late bool on;
    late int cap;
    VibrateAbility make() => VibrateAbility(phone: phone, caps: () => phone.capsNow, on: () => on, maxMs: () => cap, drivingGuard: driving);
    setUp(() {
      on = true;
      cap = 60000;
    });

    test('plays the steps with amplitudes, repeated', () async {
      final r = await make().call('play', {
        'steps': [
          {'strength': 1, 'durationMs': 200},
          {'strength': 0, 'durationMs': 100},
        ],
        'repeat': 2,
      });
      expect(r, {'durationMs': 600, 'clamped': false, 'amplitude': true, 'maxMs': 60000});
      expect(phone.vibrations.single.$1, [200, 100, 200, 100]);
      expect(phone.vibrations.single.$2, [255, 0, 255, 0]);
    });

    test('the phone cap cuts a run; a loop runs until the cap without being "clamped"', () async {
      cap = 1000;
      final a = make();
      final r = await a.call('play', {
        'steps': [{'strength': 0.5, 'durationMs': 400}],
        'repeat': 5,
      }) as Map;
      expect(r['durationMs'], 1000);
      expect(r['clamped'], isTrue);
      expect(phone.vibrations.last.$1.fold<int>(0, (s, x) => s + x), 1000);
      final loop = await a.call('play', {
        'steps': [
          {'strength': 0.5, 'durationMs': 300},
          {'strength': 0, 'durationMs': 300},
        ],
        'repeat': true,
      }) as Map;
      expect(loop['durationMs'], 1000);
      expect(loop['clamped'], isFalse);
    });

    test('without amplitude control strengths become on and off; short steps are lengthened', () {
      final w = buildWaveform(const [VibrateStep(0.2, 50), VibrateStep(0.9, 50), VibrateStep(0, 50)], 1, 60000, amplitude: false);
      expect(w.timings, [100, 50], reason: 'two "on" steps merge');
      expect(w.amplitudes, [255, 0]);
    });

    test('bad steps: INVALID_ARGUMENT', () async {
      expect((await refused(make().call('play', {'steps': []}))).code, ErrorCodes.invalidArgument);
      expect(
          (await refused(make().call('play', {
            'steps': [{'strength': 2, 'durationMs': 100}]
          })))
              .code,
          ErrorCodes.invalidArgument);
      expect(
          (await refused(make().call('play', {
            'steps': [{'strength': 1, 'durationMs': 100}],
            'repeat': 0
          })))
              .code,
          ErrorCodes.invalidArgument);
    });

    test('switched off, no vibrator, or driving: refused and not offered', () async {
      final a = make();
      on = false;
      expect(a.enabled, isFalse);
      expect((await refused(a.call('play', {'steps': [{'strength': 1, 'durationMs': 100}]}))).code, ErrorCodes.permissionDenied);
      on = true;
      driving.update(true);
      final e = await refused(a.call('play', {'steps': [{'strength': 1, 'durationMs': 100}]}));
      expect(e.code, ErrorCodes.permissionDenied);
      expect(e.details, {'reason': 'driving', 'ability': isA<String>()});
      expect(phone.vibrations, isEmpty);
      phone.capsNow = const PhoneCaps();
      expect(a.enabled, isFalse);
    });

    test('stop and Stop cancel it', () async {
      final a = make();
      await a.call('play', {'steps': [{'strength': 1, 'durationMs': 5000}]});
      expect(a.playing, isTrue);
      expect(await a.call('stop', {}), {'stopped': true});
      await a.onSafeStop();
      expect(phone.cancelledVibrations, 2);
      expect(a.playing, isFalse);
    });
  });

  group('alarm', () {
    late bool on;
    AlarmAbility make() => AlarmAbility(phone: phone, caps: () => phone.capsNow, on: () => on, drivingGuard: driving, docs: docs, now: () => now);
    setUp(() => on = true);

    test('sets a one-off alarm with its label, kept across a restart, and cancels it', () async {
      final a = make();
      final r = await a.call('set', {'at': now + 3600000, 'label': 'Wake up'}) as Map;
      final id = r['id'] as int;
      expect(r['at'], now + 3600000);
      expect(phone.alarms[id], (now + 3600000, 'Wake up'));
      final b = make();
      await b.start();
      expect(b.alarms.keys, [id]);
      expect(await b.call('cancel', {'id': id}), {'cancelled': true});
      expect(phone.alarms, isEmpty);
    });

    test('past, too far ahead, too many: refused', () async {
      final a = make();
      expect((await refused(a.call('set', {'at': now - 1}))).code, ErrorCodes.invalidArgument);
      expect((await refused(a.call('set', {'at': now + alarmMaxAheadMs + 1}))).code, ErrorCodes.invalidArgument);
      for (var i = 0; i < alarmMaxActive; i++) {
        await a.call('set', {'at': now + 60000 + i * 1000});
      }
      expect((await refused(a.call('set', {'at': now + 999999}))).code, ErrorCodes.capabilityFailed);
    });

    test('opt-in, needs exact alarms, refused while driving', () async {
      on = false;
      expect(make().enabled, isFalse);
      expect((await refused(make().call('set', {'at': now + 60000}))).code, ErrorCodes.permissionDenied);
      on = true;
      driving.update(true);
      expect((await refused(make().call('set', {'at': now + 60000}))).details, {'reason': 'driving', 'ability': isA<String>()});
      driving.update(false);
      phone.capsNow = const PhoneCaps(hasVibrator: true);
      expect(make().enabled, isFalse);
      expect((await refused(make().call('set', {'at': now + 60000}))).details, {'reason': 'exact-alarms'});
    });

    test('Stop silences a ringing alarm', () async {
      await make().onSafeStop();
      expect(phone.silenced, 1);
    });
  });

  group('focus', () {
    late bool on;
    FocusAbility make() => FocusAbility(phone: phone, caps: () => phone.capsNow, on: () => on, drivingGuard: driving, docs: docs, now: () => now);
    setUp(() => on = true);

    test('turns priority-only on and puts the old filter back after untilMs', () async {
      final a = make();
      final r = await a.call('set', {'on': true, 'untilMs': 60000});
      expect(r, {'on': true, 'until': now + 60000});
      expect(phone.filter, InterruptionFilter.priority);
      expect(a.active, isTrue);
    });

    test('reverts on its own when the time is up', () async {
      final a = FocusAbility(phone: phone, caps: () => phone.capsNow, on: () => on, drivingGuard: driving, docs: docs, now: () => now);
      await a.call('set', {'on': true, 'untilMs': focusMinMs});
      // Pretend the minute passed and the app restarted.
      now += focusMinMs + 1;
      final b = make();
      await b.start();
      expect(phone.filter, InterruptionFilter.all);
      expect(b.active, isFalse);
      expect(await docs.read('phone-focus'), isNull);
    });

    test('a restart before the time keeps it and its timer', () async {
      await make().call('set', {'on': true, 'untilMs': 3600000});
      final b = make();
      await b.start();
      expect(b.active, isTrue);
      expect(b.until, now + 3600000);
      await b.call('set', {'on': false});
      expect(phone.filter, InterruptionFilter.all);
    });

    test('Stop ends it; a mode the user changed by hand is left alone', () async {
      final a = make();
      await a.call('set', {'on': true});
      await a.onSafeStop();
      expect(phone.filter, InterruptionFilter.all);
      await a.call('set', {'on': true});
      phone.filter = InterruptionFilter.none; // the user picked "total silence" meanwhile
      await a.onSafeStop();
      expect(phone.filter, InterruptionFilter.none);
    });

    test('needs Do Not Disturb access; refused while driving; untilMs bounded', () async {
      driving.update(true);
      expect((await refused(make().call('set', {'on': true}))).details, {'reason': 'driving', 'ability': isA<String>()});
      driving.update(false);
      expect((await refused(make().call('set', {'on': true, 'untilMs': focusMaxMs + 1}))).code, ErrorCodes.invalidArgument);
      phone.capsNow = const PhoneCaps();
      expect(make().enabled, isFalse);
      expect((await refused(make().call('set', {'on': true}))).details, {'reason': 'policy-access'});
    });
  });

  group('wallpaper', () {
    late bool on;
    late bool lock;
    late Directory tmp;
    final fetched = <String>[];
    WallpaperAbility make() => WallpaperAbility(
        phone: phone,
        caps: () => phone.capsNow,
        on: () => on,
        lockScreen: () => lock,
        drivingGuard: driving,
        docs: docs,
        fetchBlob: (id, _) async {
          fetched.add(id);
          if (id == 'asset:missing') return null;
          final f = File('${tmp.path}/$id'.replaceAll(':', '_'));
          await f.writeAsBytes([1, 2, 3]);
          return f;
        });
    setUp(() async {
      on = true;
      lock = false;
      fetched.clear();
      tmp = await Directory.systemTemp.createTemp('wallpaper-test');
    });
    tearDown(() => tmp.delete(recursive: true));

    test('saves the old wallpaper once, sets the blob, restores the saved one', () async {
      final a = make();
      final r = await a.call('set', {'blob': 'asset:t1', 'screen': 'home'});
      expect(r, {
        'screen': 'home',
        'saved': {'home': true}
      });
      expect(fetched, ['asset:t1']);
      expect(phone.wallpapers.single.$2, 'home');
      expect(File(phone.wallpapers.single.$1).existsSync(), isFalse, reason: 'the fetched file is deleted');
      await a.call('set', {'blob': 'asset:t2'});
      expect(phone.saved, {'home': 'original-home'}, reason: 'only the first change saves');
      expect(await a.call('restore', {}), {
        'restored': {'home': 'saved'}
      });
      expect(phone.wallpaperOf['home'], 'original-home');
      expect(a.changed, isEmpty);
    });

    test('when Android will not hand over the old one, the wallpaper is not changed', () async {
      phone.canSaveWallpaper = false;
      final a = make();
      final e = await refused(a.call('set', {'blob': 'asset:t1'}));
      expect(e.code, ErrorCodes.capabilityFailed);
      expect(e.details, {'reason': 'cannot-save-wallpaper', 'screen': 'home'});
      expect(phone.wallpapers, isEmpty);
      expect(phone.wallpaperOf['home'], 'original-home');
      expect(a.changed, isEmpty);
      expect(await a.call('restore', {}), {'restored': <String, String>{}});
    });

    test('a restore with no saved copy leaves the wallpaper alone', () async {
      final a = make();
      await a.call('set', {'blob': 'asset:t1'});
      phone.saved.clear();
      expect(await a.call('restore', {}), {
        'restored': {'home': 'unknown'}
      });
      expect(phone.wallpaperOf['home'], isNot('default'));
      expect(a.changed, isEmpty);
    });

    test('the lock screen needs its own switch', () async {
      final e = await refused(make().call('set', {'blob': 'asset:t1', 'screen': 'both'}));
      expect(e.details, {'reason': 'lock-screen-off'});
      expect(fetched, isEmpty);
      lock = true;
      await make().call('set', {'blob': 'asset:t1', 'screen': 'both'});
      expect(phone.wallpapers.single.$2, 'both');
    });

    test('Stop puts back every screen it changed, even after a restart', () async {
      lock = true;
      await make().call('set', {'blob': 'asset:t1', 'screen': 'both'});
      final b = make();
      await b.start();
      await b.onSafeStop();
      expect(phone.restored..sort(), ['home', 'lock']);
      expect(phone.wallpaperOf, {'home': 'original-home', 'lock': 'original-lock'});
    });

    test('refused while driving, when switched off, or when the image does not arrive', () async {
      driving.update(true);
      expect((await refused(make().call('set', {'blob': 'asset:t1'}))).details, {'reason': 'driving', 'ability': isA<String>()});
      driving.update(false);
      expect((await refused(make().call('set', {'blob': 'asset:missing'}))).code, ErrorCodes.capabilityFailed);
      expect((await refused(make().call('set', {'blob': 'asset:t1', 'screen': 'car'}))).code, ErrorCodes.invalidArgument);
      on = false;
      expect((await refused(make().call('set', {'blob': 'asset:t1'}))).code, ErrorCodes.permissionDenied);
      expect(phone.wallpapers, isEmpty);
    });
  });

  group('overlay', () {
    late bool on;
    OverlayAbility make() => OverlayAbility(phone: phone, caps: () => phone.capsNow, on: () => on, drivingGuard: driving, fetchBlob: (id, _) async => null);
    setUp(() => on = true);

    test('shows text for a capped time, at most 0.8 opacity', () async {
      final r = await make().call('show', {'text': 'Good girl', 'durationMs': 20000, 'opacity': 1});
      expect(r, {'id': 'w1', 'durationMs': overlayMaxMs, 'clamped': true, 'opacity': overlayMaxOpacity});
      expect(phone.overlays.single, {'imagePath': null, 'text': 'Good girl', 'durationMs': overlayMaxMs, 'opacity': overlayMaxOpacity, 'id': 'w1'});
    });

    test('off by default, needs the overlay permission, refused while driving or on a call', () async {
      on = false;
      expect(make().enabled, isFalse);
      expect((await refused(make().call('show', {'text': 'x'}))).code, ErrorCodes.permissionDenied);
      on = true;
      driving.update(true);
      expect((await refused(make().call('show', {'text': 'x'}))).details, {'reason': 'driving', 'ability': isA<String>()});
      driving.update(false);
      phone.calling = true;
      expect((await refused(make().call('show', {'text': 'x'}))).details, {'reason': 'on-call'});
      phone.calling = false;
      phone.capsNow = const PhoneCaps();
      expect((await refused(make().call('show', {'text': 'x'}))).details, {'reason': 'overlay-permission'});
      expect(phone.overlays, isEmpty);
    });

    test('text or an image, not both or neither', () async {
      expect((await refused(make().call('show', {}))).code, ErrorCodes.invalidArgument);
      expect((await refused(make().call('show', {'text': 'x', 'blob': 'asset:a'}))).code, ErrorCodes.invalidArgument);
    });

    test('Stop takes it down', () async {
      await make().onSafeStop();
      expect(phone.hidden, 1);
    });

    group('flood windows and PiP', () {
      late Directory tmp;
      final events = <EventData>[];
      var soundOk = true;
      setUp(() async {
        tmp = await Directory.systemTemp.createTemp('overlay-test');
        events.clear();
        soundOk = true;
      });
      tearDown(() => tmp.delete(recursive: true));

      Future<File?> fetch(String id, Duration _) async => File('${tmp.path}/${id.replaceAll(':', '_')}')..writeAsBytesSync([1, 2, 3]);
      OverlayAbility flood() => OverlayAbility(
          phone: phone, caps: () => phone.capsNow, on: () => on, drivingGuard: driving, fetchBlob: fetch, sendEvent: (e) async => events.add(e));
      PipAbility pip(OverlayAbility o) => PipAbility(
          overlay: o,
          soundCheck: () async {
            if (!soundOk) throw const AbilityError(ErrorCodes.capabilityFailed, 'no headphones', details: {'reason': 'headphones'});
          });

      test('a placed picture and a muted video stack, each by its id, up to a minute', () async {
        final o = flood();
        final a = await o.call('show', {'blob': 'asset:a', 'id': 'one', 'placement': {'position': 'top-left', 'width': 0.3}, 'durationMs': 90000});
        expect(a, {'id': 'one', 'durationMs': overlayWindowMaxMs, 'clamped': true, 'opacity': overlayMaxOpacity});
        final b = await o.call('show', {'blob': 'asset:b', 'id': 'two', 'video': true, 'placement': {'x': 0.5, 'y': 0.25}, 'tapToClose': true, 'opacity': 1});
        expect(b, {'id': 'two', 'durationMs': overlayWindowDefaultMs, 'clamped': false, 'opacity': 1.0});
        expect(phone.overlays[0]['placement'], {'position': 'top-left', 'width': 0.3});
        expect(phone.overlays[1]['videoPath'], endsWith('asset_b'));
        expect(phone.overlays[1]['tapToClose'], true);
        expect(File(phone.overlays[1]['videoPath']! as String).existsSync(), isTrue, reason: 'a playing clip keeps its file');
        await o.call('hide', {'id': 'two'});
        expect(phone.hides.last, (id: 'two', characterRef: null));
        // The clip's file goes in the background: give the delete a moment.
        final clip = File(phone.overlays[1]['videoPath']! as String);
        for (var i = 0; i < 50 && clip.existsSync(); i++) {
          await Future<void>.delayed(const Duration(milliseconds: 20));
        }
        expect(clip.existsSync(), isFalse);
      });

      test('a bad placement is refused, and text has none', () async {
        expect((await refused(flood().call('show', {'blob': 'asset:a', 'placement': {'position': 'middle'}}))).code, ErrorCodes.invalidArgument);
        expect((await refused(flood().call('show', {'text': 'x', 'placement': {'position': 'center'}}))).code, ErrorCodes.invalidArgument);
      });

      test('the oldest windows past ten come back as evicted', () async {
        phone.evict = ['old'];
        final r = await flood().call('show', {'blob': 'asset:a', 'id': 'new', 'placement': {'position': 'random'}});
        expect((r! as Map)['evicted'], ['old']);
      });

      test('a window that closes by itself is reported as media-closed', () async {
        final o = flood();
        await o.start();
        await o.call('show', {'blob': 'asset:v', 'id': 'v1', 'video': true});
        phone.overlayClosedController.add((id: 'v1', reason: 'click'));
        await Future<void>.delayed(Duration.zero);
        final e = events.single as HostEventEventData;
        expect(e.eventName, 'media-closed');
        expect(e.data, {'phoneMedia': 'v1', 'reason': 'click'});
      });

      test('PiP: a clip, muted by default; with sound it follows the audio rules', () async {
        final o = flood();
        final p = pip(o);
        expect(await p.call('show', {'id': 'p1', 'blob': 'asset:clip', 'placement': {'position': 'bottom-right', 'width': 0.4}}), {'id': 'p1', 'muted': true});
        expect(phone.pips.single, {'id': 'p1', 'path': endsWith('asset_clip'), 'muted': true, 'loop': true, 'placement': {'position': 'bottom-right', 'width': 0.4}});
        soundOk = false;
        final e = await refused(p.call('show', {'id': 'p2', 'blob': 'asset:clip', 'muted': false}));
        expect(e.details, {'reason': 'headphones'});
        expect((await refused(p.call('show', {'blob': 'asset:clip'}))).code, ErrorCodes.invalidArgument);
        on = false;
        expect(p.enabled, isFalse);
        expect((await refused(p.call('show', {'id': 'p3', 'blob': 'asset:clip'}))).code, ErrorCodes.permissionDenied);
      });
    });
  });

  group('the core', () {
    late Harness h;
    tearDown(() => h.dispose());

    CallFrame call(String ability, String method, Map<String, Object?> args) =>
        CallFrame(seq: 0, id: 'call-${ability}_$method', ability: ability, method: method, args: args);

    Future<ResultFrame> roundTrip(CallFrame c) async {
      final r = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(c);
      return r;
    }

    test('hello offers an ability only when switched on and permitted; a switch re-offers at once', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      final first = (await hello).abilities;
      for (final a in [vibrateAbility, focusAbility, alarmAbility, overlayAbility, wallpaperAbility]) {
        expect(first, isNot(contains(a)), reason: 'all off by default');
      }
      await h.online();
      final again = h.desktop.next<HelloFrame>();
      await h.core.setPhoneAbilities(vibrate: true, focus: true);
      expect((await again).abilities, containsAll([focusAbility, notificationsAbility, vibrateAbility]));
    });

    test('a permission the phone lacks is not offered', () async {
      h = await Harness.create();
      h.phone.capsNow = const PhoneCaps(hasVibrator: true);
      await h.core.settings.load();
      await h.core.settings.update(phoneFocus: true, phoneVibrate: true);
      serveDesktop(h.desktop);
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      final offered = (await hello).abilities;
      expect(offered, contains(vibrateAbility));
      expect(offered, isNot(contains(focusAbility)), reason: 'no Do Not Disturb access');
    });

    test('a call while driving is refused with reason driving', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.core.setPhoneAbilities(vibrate: true);
      await h.online();
      h.core.drivingGuard.update(true);
      final r = await roundTrip(call('vibrate', 'play', {
        'steps': [{'strength': 1, 'durationMs': 100}]
      }));
      expect(r.ok, isFalse);
      expect(r.error?.code, ErrorCodes.permissionDenied);
      expect(r.error?.details, {'reason': 'driving', 'ability': isA<String>()});
    });

    test('a wallpaper call fetches the blob from the desktop', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.core.setPhoneAbilities(wallpaper: true);
      await h.online();
      final r = await roundTrip(call('wallpaper', 'set', {'blob': 'asset:abc', 'screen': 'home'}));
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      expect(h.phone.wallpapers.single.$2, 'home');
    });

    test('Stop (app, notification or tile) stops vibration, hides overlays, ends focus and restores the wallpaper', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.online();
      await h.core.setPhoneAbilities(vibrate: true, focus: true, overlay: true, wallpaper: true);
      await h.online();
      for (final c in [
        call('vibrate', 'play', {'steps': [{'strength': 1, 'durationMs': 30000}]}),
        call('focus', 'set', {'on': true}),
        call('overlay', 'show', {'text': 'hi'}),
        call('wallpaper', 'set', {'blob': 'asset:abc'}),
      ]) {
        expect((await roundTrip(c)).ok, isTrue);
      }
      expect(h.phone.filter, InterruptionFilter.priority);
      final ev = h.desktop.next<EventFrame>();
      h.device.events$.add(const StopPressed(SafeStopSource.tile));
      expect((await ev).toJson()['name'], 'safe-stop');
      await h.settle();
      expect(h.phone.cancelledVibrations, greaterThan(0));
      expect(h.phone.hidden, greaterThan(0));
      expect(h.phone.filter, InterruptionFilter.all);
      expect(h.phone.wallpaperOf['home'], 'original-home');
    });

    test('panic hide clears the same things without sending Stop', () async {
      h = await Harness.create();
      serveDesktop(h.desktop);
      await h.core.init();
      await h.core.settings.update(phoneFocus: true);
      await h.core.calls.find<FocusAbility>()!.call('set', {'on': true});
      await h.core.panicHide();
      expect(h.phone.filter, InterruptionFilter.all);
      expect(h.core.queuedCount, 0);
    });
  });
}
