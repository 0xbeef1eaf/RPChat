// The combination lock: the session model, the `lock` ability, "clear memory", and the screen.
import 'dart:math';

import 'package:companion/src/abilities/ability.dart';
import 'package:companion/src/abilities/lock.dart';
import 'package:companion/src/lock/lock_model.dart';
import 'package:companion/src/lock/memory_clear.dart';
import 'package:companion/src/store/store.dart';
import 'package:companion/src/ui/lock_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

const hour = 3600000;
const day = 24 * hour;
const kh = 'p/luna';

class Rig {
  Rig() {
    model = LockModel(docs, now: () => t, random: Random(7), newId: () => 'id${ids++}')
      ..sendEvent = ((e) async => events.add(e))
      ..hardLimitMs = (() => hard)
      ..onUnlockable = ((s, r) => unlockable.add(r));
    ability = LockAbility(model: model, on: () => on);
  }

  final docs = MemoryDocStore();
  late final LockModel model;
  late final LockAbility ability;
  final events = <EventData>[];
  final unlockable = <LockChangeReason>[];
  int t = 1000000;
  int hard = 7 * day;
  int ids = 1;
  bool on = true;

  List<LockChangedEventData> get changes => events.whereType<LockChangedEventData>().toList();

  Future<Object?> call(String method, [Map<String, Object?> args = const {}]) => ability.call(method, {'characterRef': kh, ...args});

  /// A session with [kh] as keyholder, [ms] long, already set and confirmed.
  Future<LockSession> start({int ms = 2 * hour, bool hidden = false, bool requireKeyholder = false, String? keyholder = kh}) async {
    await model.configure(const LockConfig(name: 'Box', digits: 4));
    await model.begin(LockTerms(keyholder: keyholder, durationMs: ms, hidden: hidden, requireKeyholder: requireKeyholder));
    await model.confirmSet();
    return model.session!;
  }
}

Future<AbilityError> refused(Future<Object?> f) async {
  try {
    await f;
  } on AbilityError catch (e) {
    return e;
  }
  fail('expected an AbilityError');
}

void main() {
  group('combinations', () {
    test('have the configured length, digits only, leading zeros kept', () {
      final r = Random(1);
      for (var d = LockLimits.minDigits; d <= LockLimits.maxDigits; d++) {
        final c = randomCombination(d, r);
        expect(c, matches(RegExp('^[0-9]{$d}\$')));
      }
    });
  });

  group('session', () {
    test('setting a combination starts the session; nothing counts before it is confirmed', () async {
      final r = Rig();
      await r.model.configure(const LockConfig(name: 'Box', digits: 4));
      final st = await r.model.begin(const LockTerms(keyholder: kh, durationMs: 2 * hour));
      expect(st.code, hasLength(4));
      expect(r.model.session, isNull);
      expect(r.events, isEmpty);
      // A restart in the middle shows the same code.
      final again = LockModel(r.docs, now: () => r.t);
      await again.load();
      expect(again.setup!.code, st.code);

      await r.model.confirmSet();
      final s = r.model.session!;
      expect(s.code, st.code);
      expect(s.endsAt, r.t + 2 * hour);
      expect(s.maxEndsAt, r.t + 7 * day);
      expect(s.state(r.t), LockPhase.locked);
      expect(r.changes.single.change, LockChange.started);
      expect(r.changes.single.endsAt, s.endsAt);
    });

    test('the length is capped by the hard limit', () async {
      final r = Rig()..hard = day;
      final s = await r.start(ms: 30 * day);
      expect(s.endsAt, r.t + day);
      expect(s.maxEndsAt, r.t + day);
    });

    test('the wearer\'s own timer sends nothing and opens at the end', () async {
      final r = Rig();
      final s = await r.start(keyholder: null);
      expect(r.events, isEmpty);
      r.t = s.endsAt;
      await r.model.tick();
      expect(s.state(r.t), LockPhase.unlockable);
      expect(r.unlockable, [LockChangeReason.timeUp]);
      final code = s.code;
      expect(await r.model.openAndEnd(), code);
      expect(r.model.session, isNull);
      expect(r.model.reveal!.code, code);
    });

    test('time up: unlockable once, then opened; the code is shown until dismissed', () async {
      final r = Rig();
      final s = await r.start();
      r.t = s.endsAt - 1;
      await r.model.tick();
      expect(r.unlockable, isEmpty);
      await expectLater(r.model.openAndEnd(), throwsStateError);
      r.t = s.endsAt;
      await r.model.tick();
      await r.model.tick();
      expect(r.unlockable, [LockChangeReason.timeUp]);
      expect(r.changes.where((c) => c.change == LockChange.unlockable), hasLength(1));
      final code = await r.model.openAndEnd();
      expect(code, s.code);
      expect(r.changes.last.change, LockChange.ended);
      expect(r.changes.last.reason, LockChangeReason.timeUp);
      // Survives a restart.
      final again = LockModel(r.docs, now: () => r.t);
      await again.load();
      expect(again.reveal!.code, code);
      await again.dismissReveal();
      expect(again.reveal, isNull);
    });

    test('require keyholder: waits at the end, opens on release or at the hard limit', () async {
      final r = Rig();
      final s = await r.start(requireKeyholder: true);
      r.t = s.endsAt + 1;
      await r.model.tick();
      expect(s.state(r.t), LockPhase.waiting);
      expect(r.unlockable, isEmpty);
      r.t = s.maxEndsAt;
      await r.model.tick();
      expect(r.unlockable, [LockChangeReason.maxReached]);

      final r2 = Rig();
      final s2 = await r2.start(requireKeyholder: true);
      r2.t = s2.endsAt + 1;
      await r2.call('release');
      expect(r2.unlockable, [LockChangeReason.keyholder]);
      expect(await r2.model.openAndEnd(), s2.code);
      expect(r2.changes.last.reason, LockChangeReason.keyholder);
    });

    test('the emergency release works at any time and tells the keyholder', () async {
      final r = Rig();
      final s = await r.start(ms: 5 * day, requireKeyholder: true);
      await r.call('freeze');
      r.t += hour;
      expect(await r.model.emergencyRelease(), s.code);
      expect(r.model.session, isNull);
      expect(r.model.reveal!.reason, LockChangeReason.emergency);
      expect(r.changes.last.change, LockChange.ended);
      expect(r.changes.last.reason, LockChangeReason.emergency);
    });

    test('emergency during a re-lock shows both codes (either may be on the lock)', () async {
      final r = Rig();
      final s = await r.start();
      await r.call('allowHygiene', {'durationMs': 15 * 60000});
      await r.model.openForHygiene();
      final relock = await r.model.beginRelock();
      expect(relock.code, isNot(s.code));
      final shown = await r.model.emergencyRelease();
      expect(shown, '${s.code} or ${relock.code}');
    });

    test('unpairing keeps the session and its code, as the wearer\'s own timer', () async {
      final r = Rig();
      final s = await r.start(requireKeyholder: true);
      await r.model.unpaired();
      expect(r.model.session!.code, s.code);
      expect(r.model.session!.keyholder, isNull);
      r.t = s.endsAt;
      expect(r.model.session!.state(r.t), LockPhase.unlockable);
    });
  });

  group('the lock ability (keyholder)', () {
    test('switched off: refused, and not offered', () async {
      final r = Rig()..on = false;
      expect(r.ability.enabled, isFalse);
      final e = await refused(r.call('status'));
      expect(e.code, ErrorCodes.permissionDenied);
      expect(e.details!['reason'], 'ability-off');
    });

    test('status: not set up, then the lock; others see only the state', () async {
      final r = Rig();
      expect(await r.call('status'), {'ready': false, 'session': null});
      final s = await r.start(hidden: true);
      final mine = await r.call('status') as Map;
      expect(mine['ready'], true);
      expect(mine['lock'], {'name': 'Box', 'digits': 4});
      final session = mine['session'] as Map;
      expect(session['mine'], true);
      expect(session['endsAt'], s.endsAt);
      expect(session['hidden'], true);
      expect(session.containsKey('code'), isFalse);
      final other = await r.ability.call('status', {'characterRef': 'p/other'}) as Map;
      expect(other['session'], {'id': s.id, 'mine': false, 'state': 'locked'});
    });

    test('only the keyholder may change the session', () async {
      final r = Rig();
      await r.start();
      final e = await refused(r.ability.call('addTime', {'characterRef': 'p/other', 'ms': 1000}));
      expect(e.code, ErrorCodes.permissionDenied);
      expect(e.details!['reason'], 'not-keyholder');
    });

    test('no lock / no session / busy', () async {
      final r = Rig();
      expect((await refused(r.call('propose', {'durationMs': hour}))).details!['reason'], 'no-lock');
      await r.model.configure(const LockConfig(name: 'Box', digits: 4));
      expect((await refused(r.call('addTime', {'ms': 1000}))).details!['reason'], 'no-session');
      await r.call('propose', {'durationMs': hour});
      expect((await refused(r.call('propose', {'durationMs': hour}))).details!['reason'], 'busy');
    });

    test('add time is capped by the hard limit; remove time stops at now', () async {
      final r = Rig();
      final s = await r.start();
      final added = await r.call('addTime', {'ms': hour}) as Map;
      expect(added['endsAt'], r.t + 3 * hour);
      expect(added['clamped'], false);
      expect(r.changes.last.change, LockChange.time);
      expect(r.changes.last.deltaMs, hour);
      final capped = await r.call('addTime', {'ms': 30 * day}) as Map;
      expect(capped['clamped'], true);
      expect(capped['endsAt'], s.maxEndsAt);
      await r.call('removeTime', {'ms': 365 * day});
      expect(s.effectiveEndsAt(r.t), r.t);
      final moved = r.changes.lastWhere((c) => c.change == LockChange.time);
      expect(moved.deltaMs, -(s.maxEndsAt - r.t));
      // Nothing left: it can be opened at once.
      expect(r.changes.last.change, LockChange.unlockable);
      expect(r.unlockable, [LockChangeReason.timeUp]);
    });

    test('a frozen timer does not run, and unfreezing moves the end', () async {
      final r = Rig();
      final s = await r.start();
      await r.call('freeze');
      r.t += 3 * hour;
      await r.model.tick();
      expect(s.state(r.t), LockPhase.locked);
      final st = await r.call('status') as Map;
      expect((st['session'] as Map)['frozen'], true);
      await r.call('unfreeze');
      expect(s.endsAt, r.t + 2 * hour);
      expect(r.changes.map((c) => c.change), containsAllInOrder([LockChange.frozen, LockChange.unfrozen]));
    });

    test('hidden from the wearer, shown again', () async {
      final r = Rig();
      final s = await r.start();
      await r.call('setHidden', {'hidden': true});
      expect(s.hidden, true);
      await r.call('setHidden', {'hidden': false});
      expect(r.changes.map((c) => c.change).toList(), [LockChange.started, LockChange.hidden, LockChange.shown]);
      await refused(r.call('setHidden', {'hidden': 'yes'}));
    });

    test('propose: the wearer accepts, sets the code, and the session starts with those terms', () async {
      final r = Rig()..hard = day;
      await r.model.configure(const LockConfig(name: 'Box', digits: 5));
      final p = await r.call('propose', {'durationMs': 3 * day, 'hidden': true, 'requireKeyholder': true, 'message': 'Be good'}) as Map;
      expect(p['state'], 'pending');
      expect(r.model.proposal!.message, 'Be good');
      expect(((await r.call('status')) as Map)['proposal'], {'id': p['proposalId'], 'characterRef': kh, 'mine': true});
      final st = await r.model.answerProposal(true);
      expect(st!.code, hasLength(5));
      expect(r.events.whereType<LockProposalEventData>().single.answer, LockProposalAnswer.accepted);
      await r.model.confirmSet();
      final s = r.model.session!;
      expect(s.keyholder, kh);
      expect(s.hidden, true);
      expect(s.requireKeyholder, true);
      expect(s.endsAt - s.startedAt, day); // capped by the wearer's hard limit
      expect(r.model.proposal, isNull);
    });

    test('propose: declined', () async {
      final r = Rig();
      await r.model.configure(const LockConfig(name: 'Box', digits: 4));
      await r.call('propose', {'minMs': hour, 'maxMs': 2 * hour});
      final len = r.model.proposal!.terms.durationMs;
      expect(len, inInclusiveRange(hour, 2 * hour));
      await r.model.answerProposal(false);
      expect(r.model.proposal, isNull);
      expect(r.events.whereType<LockProposalEventData>().single.answer, LockProposalAnswer.declined);
    });

    test('propose: argument checks', () async {
      final r = Rig();
      await r.model.configure(const LockConfig(name: 'Box', digits: 4));
      for (final bad in [
        <String, Object?>{},
        {'durationMs': 10},
        {'durationMs': hour, 'minMs': hour, 'maxMs': hour},
        {'minMs': 2 * hour, 'maxMs': hour},
        {'durationMs': hour, 'hidden': 'no'},
      ]) {
        expect((await refused(r.call('propose', bad))).code, ErrorCodes.invalidArgument, reason: '$bad');
      }
    });

    test('hygiene: allowed, opened (code shown), late, re-locked with a new code', () async {
      final r = Rig();
      final s = await r.start(ms: day);
      final old = s.code;
      await expectLater(r.model.openForHygiene(), throwsStateError);
      final st = await r.call('allowHygiene', {'durationMs': 15 * 60000, 'withinMs': hour}) as Map;
      expect(st['hygieneAllowedUntil'], r.t + hour);
      expect(await r.model.openForHygiene(), old);
      expect(s.state(r.t), LockPhase.hygiene);
      r.t += 20 * 60000;
      await r.model.tick();
      expect(r.changes.last.change, LockChange.hygieneLate);
      final relock = await r.model.beginRelock();
      expect(relock.relock, isTrue);
      await r.model.confirmSet();
      expect(s.code, relock.code);
      expect(s.code, isNot(old));
      expect(s.state(r.t), LockPhase.locked);
      expect(r.changes.last.change, LockChange.hygieneClosed);
      expect(r.changes.last.reason, LockChangeReason.late);
    });

    test('hygiene: an allowance runs out unused', () async {
      final r = Rig();
      final s = await r.start(ms: day);
      await r.call('allowHygiene', {'durationMs': 15 * 60000});
      r.t += 2 * hour;
      expect(s.hygieneAllowed(r.t), isFalse);
      await refused(r.call('allowHygiene', {'durationMs': 10}));
    });

    test('linked tasks: done gives the reward, declined the penalty', () async {
      final r = Rig();
      final s = await r.start(ms: 10 * hour);
      await r.call('linkTask', {'todoId': 't1', 'rewardMs': hour});
      await r.call('linkTask', {'todoId': 't2', 'penaltyMs': 2 * hour});
      await r.model.todoActed(kh, 't1', done: true);
      expect(s.endsAt, r.t + 9 * hour);
      expect(r.changes.last.change, LockChange.task);
      expect(r.changes.last.reason, LockChangeReason.taskDone);
      expect(r.changes.last.todoId, 't1');
      await r.model.todoActed(kh, 't2', done: false);
      expect(s.endsAt, r.t + 11 * hour);
      expect(r.changes.last.reason, LockChangeReason.taskDeclined);
      expect(r.changes.last.deltaMs, 2 * hour);
      // Applied once; another character's item with the same id does nothing.
      await r.model.todoActed(kh, 't2', done: false);
      await r.model.todoActed('p/other', 't1', done: true);
      expect(s.endsAt, r.t + 11 * hour);
      expect(s.tasks, isEmpty);
      await refused(r.call('linkTask', {'todoId': 'bad id!'}));
    });

    test('setSettings stores min/max time, hidden and requireKeyholder when unlocked and updates active session', () async {
      final r = Rig();
      final res = await r.call('setSettings', {'minMs': 2 * hour, 'maxMs': 6 * hour, 'hidden': true, 'requireKeyholder': true}) as Map;
      expect(res['settings'], {'minMs': 2 * hour, 'maxMs': 6 * hour, 'hidden': true, 'requireKeyholder': true});
      expect(res['session'], isNull);

      final st = await r.call('status') as Map;
      expect(st['settings'], {'minMs': 2 * hour, 'maxMs': 6 * hour, 'hidden': true, 'requireKeyholder': true});

      // Survives persistence.
      final again = LockModel(r.docs, now: () => r.t);
      await again.load();
      expect(again.characterSettings[kh]!.minMs, 2 * hour);
      expect(again.characterSettings[kh]!.maxMs, 6 * hour);
      expect(again.characterSettings[kh]!.hidden, isTrue);
      expect(again.characterSettings[kh]!.requireKeyholder, isTrue);

      // During an active session, hidden and requireKeyholder apply immediately.
      final s = await r.start(hidden: false, requireKeyholder: false);
      await r.call('setSettings', {'hidden': true, 'requireKeyholder': true});
      expect(s.hidden, isTrue);
      expect(s.requireKeyholder, isTrue);
      expect(r.changes.last.change, LockChange.hidden);

      // Invalid args rejected.
      await refused(r.call('setSettings', {}));
      await refused(r.call('setSettings', {'minMs': 5 * hour, 'maxMs': 2 * hour}));
      await refused(r.call('setSettings', {'durationMs': hour, 'minMs': hour}));
    });

    test('allowed characters get started event when locked and can control the session', () async {
      final r = Rig();
      final allowed = {'p/luna', 'p/aria'};
      r.model
        ..canControl = allowed.contains
        ..allowedCharacters = () => allowed;
      await r.model.configure(const LockConfig(name: 'Box', digits: 4));
      await r.model.begin(const LockTerms(keyholder: null, durationMs: 2 * hour));
      await r.model.confirmSet();

      final startedRefs = r.changes.where((c) => c.change == LockChange.started).map((c) => c.characterRef).toSet();
      expect(startedRefs, {'p/luna', 'p/aria'});

      // Both allowed characters see mine: true and can control the lock.
      final ariaStatus = await r.ability.call('status', {'characterRef': 'p/aria'}) as Map;
      expect((ariaStatus['session'] as Map)['mine'], isTrue);
      await r.ability.call('addTime', {'characterRef': 'p/aria', 'ms': hour});
      expect(r.model.session!.endsAt, r.t + 3 * hour);

      // A disallowed character cannot control it.
      final e = await refused(r.ability.call('addTime', {'characterRef': 'p/other', 'ms': hour}));
      expect(e.code, ErrorCodes.permissionDenied);
    });

    test('setInitialTime sets initial duration before or after locking, then addTime extends and removeTime shortens', () async {
      final r = Rig();
      // Before locking: stores initialMs in settings alongside min/max.
      await r.call('setSettings', {'minMs': hour, 'maxMs': 6 * hour, 'initialMs': 3 * hour});
      expect(r.model.characterSettings[kh]!.initialMs, 3 * hour);

      // Start session with default 1h, then character sets initial time to 4h, extends +1h, removes 30m.
      final s = await r.start(ms: hour);
      expect(s.initialDurationMs, hour);
      final setRes = await r.call('setInitialTime', {'ms': 4 * hour}) as Map;
      expect(setRes['clamped'], isFalse);
      expect(s.initialDurationMs, 4 * hour);
      expect(s.endsAt, r.t + 4 * hour);

      await r.call('addTime', {'ms': hour});
      expect(s.endsAt, r.t + 5 * hour);
      expect(s.addedMs, hour);

      await r.call('removeTime', {'ms': 30 * 60000});
      expect(s.endsAt, r.t + 4 * hour + 30 * 60000);
      expect(s.removedMs, 30 * 60000);
    });

    test('unlockAt calculates lock duration based on when the lock actually starts, and can then be extended or shortened', () async {
      final r = Rig();
      await r.model.configure(const LockConfig(name: 'Box', digits: 4));
      final targetUnlock = r.t + 5 * hour;
      await r.call('propose', {'unlockAt': targetUnlock});
      expect(r.model.proposal!.terms.unlockAt, targetUnlock);
      await r.model.answerProposal(true);

      // 2 hours pass before the user finishes setting the lock!
      r.t += 2 * hour;
      await r.model.confirmSet();
      final s = r.model.session!;
      // Lock duration is calculated from when it started (5h - 2h = 3h), unlocking at targetUnlock!
      expect(s.startedAt, r.t);
      expect(s.initialDurationMs, 3 * hour);
      expect(s.endsAt, targetUnlock);

      // Character can still extend it or remove time afterwards.
      await r.call('addTime', {'ms': hour});
      expect(s.endsAt, targetUnlock + hour);
      await r.call('removeTime', {'ms': 2 * hour});
      expect(s.endsAt, targetUnlock - hour);

      // setInitialTime with unlockAt also updates an active session directly.
      final newTarget = r.t + 6 * hour;
      await r.call('setInitialTime', {'unlockAt': newTarget});
      expect(s.endsAt, newTarget);
      expect(s.initialDurationMs, 6 * hour);

      // Past unlockAt is rejected.
      await refused(r.call('setInitialTime', {'unlockAt': r.t - 1000}));
    });
  });

  group('clear memory', () {
    test('never flashes or says the real code, or one a digit away from it', () {
      for (var seed = 0; seed < 20; seed++) {
        final plan = MemoryClearPlan.make(digits: 4, code: '1234', random: Random(seed));
        expect(plan.flashes.length, MemoryClearLimits.defaultMs ~/ MemoryClearLimits.flashMs);
        for (final n in [...plan.flashes, ...plan.spoken]) {
          expect(n, hasLength(4));
          expect(n, isNot('1234'));
          var diff = 0;
          for (var i = 0; i < 4; i++) {
            if (n[i] != '1234'[i]) diff++;
          }
          expect(diff, greaterThan(1));
        }
      }
    });

    test('is read digit by digit', () {
      expect(MemoryClearPlan.speakable('4071'), '4, 0, 7, 1');
    });

    testWidgets('flashes numbers, speaks, and closes itself at the end', (tester) async {
      final speech = _RecordingSpeech();
      final plan = MemoryClearPlan.make(digits: 4, code: '1234', durationMs: 10000, random: Random(3));
      bool? result;
      await tester.pumpWidget(MaterialApp(
        home: Builder(
          builder: (context) => TextButton(
            onPressed: () async => result = await Navigator.of(context).push<bool>(MaterialPageRoute(builder: (_) => MemoryClearScreen(plan: plan, speech: speech))),
            child: const Text('go'),
          ),
        ),
      ));
      await tester.tap(find.text('go'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 100));
      expect(find.text(plan.flashes.first), findsOneWidget);
      await tester.pump(const Duration(milliseconds: MemoryClearLimits.flashMs));
      expect(find.text(plan.flashes[1]), findsOneWidget);
      expect(speech.said, isNotEmpty);
      expect(speech.said.first, MemoryClearPlan.speakable(plan.spoken.first));
      await tester.pump(const Duration(seconds: 11));
      await tester.pumpAndSettle();
      expect(result, isTrue);
      expect(find.byKey(const Key('memory-flash')), findsNothing);
      expect(speech.stopped, greaterThan(0));
    });
  });
}

class _RecordingSpeech implements Speech {
  final said = <String>[];
  int stopped = 0;
  @override
  Future<bool> speak(String text) async {
    said.add(text);
    await Future<void>.delayed(const Duration(milliseconds: 1200));
    return true;
  }

  @override
  Future<void> stop() async => stopped++;
}
