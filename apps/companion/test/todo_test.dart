// The to-do list (sdk.todo): the model, the phone's rules, the todo ability, the set timer,
// reminders, and the todo-action event.
import 'package:companion/src/store/store.dart';
import 'package:companion/src/todo/set_timer.dart';
import 'package:companion/src/todo/todo_model.dart';
import 'package:companion/src/ui/app.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

const ref = 'p/luna';

Map<String, Object?> wire(String id, {Map<String, Object?> extra = const {}}) => {'id': id, 'title': 'Item $id', 'proof': 'none', 'locked': false, 'snoozedTimes': 0, ...extra};

TodoEntry entry(String id, {Map<String, Object?> extra = const {}}) => TodoEntry.fromWire(ref, wire(id, extra: extra));

void main() {
  group('the list model', () {
    test('reads the wire shape, shows the discreet title, and sorts by due', () async {
      final m = TodoModel(MemoryDocStore());
      await m.sync(ref, [
        entry('late', extra: {'due': '2026-12-06T18:00:00Z'}),
        entry('none'),
        entry('soon', extra: {'due': '2026-12-06T09:00:00Z', 'discreetTitle': 'Workout', 'steps': [{'id': 's1', 'title': 'Hip thrust', 'sets': 4, 'reps': 10, 'restSec': 60}]}),
      ]);
      expect(m.itemsOf(ref).map((e) => e.id), ['soon', 'late', 'none']);
      final soon = m.find(ref, 'soon')!;
      expect(soon.shownTitle, 'Workout');
      expect(soon.steps.single.volume, '4 × 10');
      expect(m.find(ref, 'none')!.shownTitle, 'Item none');
      expect(() => TodoEntry.fromWire(ref, {'id': 'x'}), throwsFormatException);
    });

    test('sync, upsert, remove and retain; kept across a restart; cleared on unpair', () async {
      final docs = MemoryDocStore();
      final m = TodoModel(docs);
      await m.sync(ref, [entry('a'), entry('b')]);
      await m.upsert(ref, [entry('b', extra: {'title': 'B!'}), entry('c')]);
      await m.remove(ref, ['a']);
      await m.sync('q/zed', [entry('z')]);
      expect(m.itemsOf(ref).map((e) => e.shownTitle), ['B!', 'Item c']);
      expect(m.openCount, 3);
      await m.retain([ref]);
      expect(m.characterRefs, [ref]);

      final again = TodoModel(docs);
      await again.load();
      expect(again.itemsOf(ref).map((e) => e.id), ['b', 'c']);
      await again.clear();
      expect(again.openCount, 0);
    });
  });

  group('the rules on the phone', () {
    test('tick: anything but an item being checked; an old proof kind is no proof', () {
      expect(refusal(entry('a'), TodoActionKind.done), isNull);
      final p = entry('p', extra: {'proof': {'label': 'a photo'}, 'checkFailed': 'blurry'});
      expect([p.proof, p.proofLabel, p.checking, p.checkFailed], [true, 'a photo', false, 'blurry']);
      expect(refusal(p, TodoActionKind.done), isNull);
      expect(entry('old', extra: {'proof': 'photo'}).proof, isFalse);
      final c = entry('c', extra: {'proof': <String, Object?>{}, 'checking': true});
      for (final a in [TodoActionKind.done, TodoActionKind.snooze, TodoActionKind.decline]) {
        expect(refusal(c, a), contains('being checked'));
      }
      expect(TodoEntry.fromWire(ref, c.toWire()).toWire(), c.toWire());
    });

    test('snooze: only with a rule, and only while snoozes are left', () async {
      final m = TodoModel(MemoryDocStore());
      final now = DateTime.utc(2026, 12, 6, 10);
      await m.sync(ref, [
        entry('nap', extra: {'snooze': {'maxTimes': 2, 'minutes': 15}}),
        entry('strict'),
      ]);
      expect(await m.apply(ref, 'strict', TodoActionKind.snooze, now), 'This one cannot be snoozed.');
      expect(await m.apply(ref, 'nap', TodoActionKind.snooze, now), isNull);
      expect(m.find(ref, 'nap')!.snoozedUntil, DateTime.utc(2026, 12, 6, 10, 15));
      // The second snooze counts from the end of the first.
      expect(await m.apply(ref, 'nap', TodoActionKind.snooze, now.add(const Duration(minutes: 1))), isNull);
      expect(m.find(ref, 'nap')!.snoozedUntil, DateTime.utc(2026, 12, 6, 10, 30));
      expect(m.find(ref, 'nap')!.snoozesLeft, 0);
      expect(await m.apply(ref, 'nap', TodoActionKind.snooze, now), 'No snoozes left.');
    });

    test('a counted item counts a tick and stays; the last tick takes it off', () async {
      final m = TodoModel(MemoryDocStore());
      final now = DateTime.utc(2026, 12, 6, 10);
      await m.sync(ref, [entry('reps', extra: {'progress': {'done': 8, 'of': 10}})]);
      expect(m.find(ref, 'reps')!.progressText, '8 / 10');
      expect(m.find(ref, 'reps')!.toWire()['progress'], {'done': 8, 'of': 10});
      expect(await m.apply(ref, 'reps', TodoActionKind.done, now), isNull);
      expect(m.find(ref, 'reps')!.progressText, '9 / 10');
      expect(m.find(ref, 'reps')!.tickCounts, isFalse);
      expect(await m.apply(ref, 'reps', TodoActionKind.done, now), isNull);
      expect(m.find(ref, 'reps'), isNull);
      // A bad count is ignored: a plain item.
      expect(entry('bad', extra: {'progress': {'done': 11, 'of': 10}}).counted, isFalse);
    });

    test('done and decline take it off the phone at once; open leaves it', () async {
      final m = TodoModel(MemoryDocStore());
      final now = DateTime.utc(2026, 12, 6, 10);
      await m.sync(ref, [entry('a'), entry('b'), entry('c')]);
      expect(await m.apply(ref, 'a', TodoActionKind.open, now), isNull);
      expect(await m.apply(ref, 'a', TodoActionKind.done, now), isNull);
      expect(await m.apply(ref, 'b', TodoActionKind.decline, now), isNull);
      expect(m.itemsOf(ref).map((e) => e.id), ['c']);
      expect(await m.apply(ref, 'a', TodoActionKind.done, now), 'That item is gone.');
    });

    test('reminders: once per due time, a snooze brings one back, old ones are skipped', () async {
      final m = TodoModel(MemoryDocStore());
      final now = DateTime.utc(2026, 12, 6, 10);
      await m.sync(ref, [
        entry('due', extra: {'due': '2026-12-06T09:59:00Z', 'snooze': {'maxTimes': 1, 'minutes': 10}}),
        entry('later', extra: {'due': '2026-12-06T11:00:00Z'}),
        entry('ancient', extra: {'due': '2026-12-01T09:00:00Z'}),
      ]);
      expect((await m.takeDueReminders(now)).map((e) => e.id), ['due']);
      expect(await m.takeDueReminders(now), isEmpty);
      await m.apply(ref, 'due', TodoActionKind.snooze, now);
      expect(await m.takeDueReminders(now.add(const Duration(minutes: 5))), isEmpty);
      expect((await m.takeDueReminders(now.add(const Duration(minutes: 10)))).map((e) => e.id), ['due']);
    });
  });

  group('the set timer', () {
    const steps = [
      TodoStep(id: 's1', title: 'Hip thrust', sets: 2, reps: 10, restSec: 60),
      TodoStep(id: 's2', title: 'Plank'),
    ];

    test('a tap per set, a rest countdown between sets, then the next step', () {
      var now = DateTime.utc(2026, 12, 6, 10);
      final log = <String>[];
      final t = SetTimer(steps,
          now: () => now,
          hooks: SetTimerHooks(
            onWork: (s, set) => log.add('work ${s.id}/$set'),
            onRest: (s, d) => log.add('rest ${d.inSeconds}'),
            onFinished: () => log.add('done'),
          ));
      expect((t.phase, t.step!.id, t.set, t.totalSets), (SetPhase.working, 's1', 1, 3));
      t.tap();
      expect(t.phase, SetPhase.resting);
      expect(t.restLeft, const Duration(seconds: 60));
      now = now.add(const Duration(seconds: 59, milliseconds: 500));
      t.tick();
      expect((t.phase, t.restLeft), (SetPhase.resting, const Duration(seconds: 1)));
      now = now.add(const Duration(seconds: 1));
      t.tick();
      expect((t.phase, t.set, t.doneSets), (SetPhase.working, 2, 1));
      // The last set of a step rests too before the next step.
      t.tap();
      expect(t.phase, SetPhase.resting);
      t.tap(); // skip the rest
      expect((t.phase, t.step!.id, t.set), (SetPhase.working, 's2', 1));
      t.tap();
      expect((t.phase, t.doneSets), (SetPhase.finished, 3));
      t.tap(); // nothing more
      expect(log, ['work s1/1', 'rest 60', 'work s1/2', 'rest 60', 'work s2/1', 'done']);
    });

    test('no rest goes straight on; restart a step; no steps is finished', () {
      final t = SetTimer(const [TodoStep(id: 'a', title: 'A', sets: 3)]);
      t.tap();
      expect((t.phase, t.set), (SetPhase.working, 2));
      t.restartStep();
      expect(t.set, 1);
      expect(SetTimer(const []).phase, SetPhase.finished);
    });
  });

  group('with the desktop', () {
    late Harness h;
    tearDown(() => h.dispose());

    test('the todo ability takes the lists; a tick goes back as todo-action', () async {
      h = await Harness.create();
      await h.core.init();
      await h.online();
      Future<ResultFrame> call(String method, Map<String, Object?> args) async {
        final r = h.desktop.next<ResultFrame>();
        await h.desktop.sendLive(CallFrame(seq: 0, id: 'c-$method', ability: 'todo', method: method, args: args));
        return r;
      }

      expect((await call('sync', {'characterRef': ref, 'items': [wire('a'), wire('p', extra: {'proof': {'label': 'a photo'}})]})).ok, isTrue);
      expect((await call('upsert', {'characterRef': ref, 'items': [wire('b')]})).ok, isTrue);
      expect((await call('remove', {'characterRef': ref, 'ids': ['b']})).ok, isTrue);
      expect(h.core.todo.itemsOf(ref).map((e) => e.id), ['a', 'p']);
      expect((await call('sync', {'characterRef': ref, 'items': [{'id': 'x'}]})).error?.code, 'INVALID_ARGUMENT');
      expect((await call('retain', {'characterRefs': 'nope'})).error?.code, 'INVALID_ARGUMENT');
      expect((await call('wipe', {})).error?.code, 'CAPABILITY_UNKNOWN');

      final ev = h.desktop.next<EventFrame>();
      expect(await h.core.todoAction(ref, 'a', TodoActionKind.done), isNull);
      final e = await ev;
      expect(e.toJson()['name'], 'todo-action');
      expect(e.toJson()['data'], {'characterRef': ref, 'id': 'a', 'action': 'done'});
      expect(h.core.todo.itemsOf(ref).map((e) => e.id), ['p']);
      // A proof item stays, being checked, until the server says how its check went.
      final ev2 = h.desktop.next<EventFrame>();
      expect(await h.core.todoAction(ref, 'p', TodoActionKind.done), isNull);
      expect((await ev2).toJson()['data'], {'characterRef': ref, 'id': 'p', 'action': 'done'});
      expect(h.core.todo.find(ref, 'p')!.checking, isTrue);
      expect(await h.core.todoAction(ref, 'p', TodoActionKind.done), contains('being checked'));
    });

    test('a due item shows a reminder with its shown title, unless switched off', () async {
      h = await Harness.create();
      h.desktop.up = false;
      await h.core.init();
      await h.core.todo.sync(ref, [entry('gym', extra: {'title': 'Glutes', 'discreetTitle': 'Workout', 'due': '2000-01-01T00:00:00Z'})]);
      await h.core.todo.upsert(ref, [entry('now', extra: {'title': 'Water', 'due': DateTime.now().toUtc().subtract(const Duration(minutes: 1)).toIso8601String()})]);
      await h.core.setTodoReminders(false);
      await h.core.checkTodoReminders();
      expect(h.notifier.desktop, isEmpty);
      await h.core.setTodoReminders(true);
      await h.core.checkTodoReminders();
      // The one from 2000 is too old to remind about.
      expect(h.notifier.desktop.map((n) => n.body), ['Water']);
      await h.core.todo.upsert(ref, [entry('soon', extra: {'title': 'Glutes', 'discreetTitle': 'Workout', 'due': DateTime.now().toUtc().subtract(const Duration(seconds: 5)).toIso8601String()})]);
      await h.core.checkTodoReminders();
      expect(h.notifier.desktop.last.body, 'Workout');
    });
  });

  group('the screen', () {
    testWidgets('the To-do tab lists items with the discreet title; a proof item is checking after a tick', (tester) async {
      late Harness h;
      await tester.runAsync(() async {
        h = await Harness.create();
        h.desktop.up = false;
        await h.core.init();
        await h.core.todo.sync(ref, [
          entry('gym', extra: {'title': 'Glutes', 'discreetTitle': 'Workout', 'proof': {'label': 'a gym selfie'}, 'locked': true}),
          entry('cam', extra: {'title': 'Show me', 'checkFailed': 'too dark'}),
        ]);
      });
      addTearDown(() => tester.runAsync(h.dispose));
      await tester.pumpWidget(CompanionApp(core: h.core));
      await tester.pump();
      await tester.tap(find.byKey(const Key('tab-todo')));
      await tester.pumpAndSettle();
      expect(find.text('Workout'), findsOneWidget);
      expect(find.text('Glutes'), findsNothing);
      expect(find.textContaining('proof: a gym selfie'), findsOneWidget);
      expect(find.textContaining('not yet: too dark'), findsOneWidget);
      await tester.runAsync(() async {
        await tester.tap(find.byKey(const Key('tick-gym')));
        await Future<void>.delayed(const Duration(milliseconds: 50));
      });
      await tester.pumpAndSettle();
      expect(find.text('Workout'), findsOneWidget);
      expect(find.textContaining('checking…'), findsOneWidget);
      expect(h.core.queuedCount, 1, reason: 'the todo-action waits for the desktop');
      await tester.tap(find.byKey(const Key('tick-gym')));
      await tester.pump();
      expect(find.textContaining('being checked'), findsOneWidget);
    });
  });
}
