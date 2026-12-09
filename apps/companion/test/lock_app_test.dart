// The lock with the real core: offered in hello, called by the desktop, a linked to-do item's
// penalty applied on the phone, and the Lock tab from set-up to the code being shown.
import 'package:companion/src/lock/lock_model.dart';
import 'package:companion/src/todo/todo_model.dart';
import 'package:companion/src/ui/app.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

const ref = 'p/luna';

void main() {
  group('with the desktop', () {
    late Harness h;
    tearDown(() => h.dispose());

    Future<ResultFrame> call(String method, Map<String, Object?> args) async {
      final r = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(CallFrame(seq: 0, id: 'c-$method-${DateTime.now().microsecondsSinceEpoch}', ability: 'lock', method: method, args: {'characterRef': ref, ...args}));
      return r;
    }

    test('offered only while switched on; a proposal, a task penalty and the events', () async {
      h = await Harness.create();
      await h.core.init();
      await h.online();
      expect(h.core.calls.abilities(), isNot(contains('lock')));
      expect((await call('status', {})).error?.code, 'PERMISSION_DENIED');

      final hello = h.desktop.next<HelloFrame>();
      await h.core.setPhoneLock(true);
      expect((await hello).abilities, contains('lock'));
      await h.online();

      expect((await call('propose', {'durationMs': 3600000})).error?.toJson()['details'], {'reason': 'no-lock'});
      await h.core.lock.configure(const LockConfig(name: 'Box', digits: 4));
      final proposed = await call('propose', {'durationMs': 3600000, 'message': 'For me?'});
      expect(proposed.ok, isTrue);

      var ev = h.desktop.next<EventFrame>();
      await h.core.lock.answerProposal(true);
      expect((await ev).toJson()['name'], 'lock-proposal');
      ev = h.desktop.next<EventFrame>();
      await h.core.lock.confirmSet();
      final started = (await ev).toJson();
      expect(started['name'], 'lock-changed');
      expect((started['data'] as Map)['change'], 'started');
      final endsAt = h.core.lock.session!.endsAt;

      await h.core.todo.sync(ref, [TodoEntry.fromWire(ref, {'id': 't1', 'title': 'Lines', 'proof': 'none', 'locked': false, 'snoozedTimes': 0})]);
      expect((await call('linkTask', {'todoId': 't1', 'penaltyMs': 600000})).ok, isTrue);
      final frames = <Map<String, Object?>>[];
      final sub = h.desktop.frames.where((f) => f.$2 is EventFrame).listen((f) => frames.add(f.$2.toJson()));
      expect(await h.core.todoAction(ref, 't1', TodoActionKind.decline), isNull);
      await Future<void>.delayed(const Duration(milliseconds: 200));
      await sub.cancel();
      expect(frames.map((f) => f['name']), containsAll(['todo-action', 'lock-changed']));
      final task = frames.firstWhere((f) => f['name'] == 'lock-changed')['data'] as Map;
      expect(task['change'], 'task');
      expect(task['reason'], 'task-declined');
      expect(task['deltaMs'], 600000);
      expect(h.core.lock.session!.endsAt, endsAt + 600000);

      final status = await call('status', {});
      final session = (status.value as Map)['session'] as Map;
      expect(session['mine'], isTrue);
      expect(session.containsKey('code'), isFalse);
    });

    test('per-character lock permission works while unlocked, character suggests & configures lock, gets started event when locked and controls it', () async {
      h = await Harness.create();
      await h.core.init();
      await h.online();
      // Enable lock specifically for p/luna (global phoneLock stays false) while unlocked.
      final hello = h.desktop.next<HelloFrame>();
      await h.core.setCharacterPermission(ref, 'lock', true);
      expect((await hello).abilities, contains('lock'));
      await h.online();

      // Another character without permission is refused.
      final denied = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(CallFrame(seq: 0, id: 'c-other', ability: 'lock', method: 'status', args: const {'characterRef': 'p/other'}));
      expect((await denied).error?.code, 'PERMISSION_DENIED');

      // Luna configures lock settings (min/max time, hidden, wait for keyholder) while unlocked.
      final setRes = await call('setSettings', {'minMs': 7200000, 'maxMs': 14400000, 'hidden': true, 'requireKeyholder': true});
      expect(setRes.ok, isTrue);
      expect(h.core.lock.characterSettings[ref]!.minMs, 7200000);
      expect(h.core.lock.characterSettings[ref]!.maxMs, 14400000);
      expect(h.core.lock.characterSettings[ref]!.hidden, isTrue);
      expect(h.core.lock.characterSettings[ref]!.requireKeyholder, isTrue);

      // User configures lock and starts it themselves (without picking a keyholder): Luna still gets started event and can control it.
      await h.core.lock.configure(const LockConfig(name: 'Box', digits: 4));
      await h.core.lock.begin(const LockTerms(durationMs: 3600000));
      final ev = h.desktop.next<EventFrame>();
      await h.core.lock.confirmSet();
      final started = (await ev).toJson();
      expect(started['name'], 'lock-changed');
      expect((started['data'] as Map)['characterRef'], ref);
      expect((started['data'] as Map)['change'], 'started');

      // Now Luna can set the initial time, extend it, and remove time from the active lock.
      final initRes = await call('setInitialTime', {'ms': 7200000});
      expect(initRes.ok, isTrue);
      final afterInitEndsAt = h.core.lock.session!.endsAt;
      expect(h.core.lock.session!.initialDurationMs, 7200000);

      final added = await call('addTime', {'ms': 600000});
      expect(added.ok, isTrue);
      expect(h.core.lock.session!.endsAt, afterInitEndsAt + 600000);

      final removed = await call('removeTime', {'ms': 300000});
      expect(removed.ok, isTrue);
      expect(h.core.lock.session!.endsAt, afterInitEndsAt + 300000);
    });
  });

  testWidgets('Lock from Settings: set up, start, clear memory, emergency release shows the code', (tester) async {
    late Harness h;
    await tester.runAsync(() async {
      h = await Harness.create();
      h.desktop.up = false;
      await h.core.init();
      await h.core.settings.update(memoryClearMs: 10000);
    });
    addTearDown(() => tester.runAsync(h.dispose));
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    // Bottom Lock tab is gone; Lock is reachable from Character Settings and global Settings.
    expect(find.byKey(const Key('tab-lock')), findsNothing);
    await tester.tap(find.byTooltip('Settings'));
    await tester.pumpAndSettle();
    await tester.scrollUntilVisible(find.byKey(const Key('setting-combination-lock')), 200, scrollable: find.byType(Scrollable).first);
    await tester.ensureVisible(find.byKey(const Key('setting-combination-lock')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('setting-combination-lock')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('lock-configure')), findsOneWidget);
    await tester.enterText(find.byKey(const Key('lock-name')), 'Key box');
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('lock-configure-save')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pumpAndSettle();
    expect(h.core.lock.config!.name, 'Key box');

    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('lock-start-button')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pumpAndSettle();
    final code = h.core.lock.setup!.code;
    expect(find.text(code), findsOneWidget);

    await tester.tap(find.byKey(const Key('lock-setup-done')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 500)); // the page transition
    expect(find.byKey(const Key('memory-flash')), findsOneWidget);
    expect(find.text(code), findsNothing);
    await tester.pump(const Duration(seconds: 11));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 100)));
    await tester.pumpAndSettle();
    expect(h.core.lock.session, isNotNull);
    expect(find.byKey(const Key('lock-session')), findsOneWidget);
    expect(find.text(code), findsNothing);

    await tester.ensureVisible(find.byKey(const Key('lock-emergency')));
    await tester.tap(find.byKey(const Key('lock-emergency')));
    await tester.pump();
    // The release button waits ten seconds.
    expect(tester.widget<FilledButton>(find.byKey(const Key('lock-emergency-confirm'))).onPressed, isNull);
    await tester.pump(const Duration(seconds: 10));
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('lock-emergency-confirm')));
      await Future<void>.delayed(const Duration(milliseconds: 100));
    });
    await tester.pumpAndSettle();
    expect(h.core.lock.session, isNull);
    expect(find.byKey(const Key('lock-reveal')), findsOneWidget);
    expect(find.text(code), findsOneWidget);
  });
}
