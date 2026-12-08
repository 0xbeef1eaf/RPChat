// Per-character conversation actions (Calendar, To-do, Settings) and per-character permissions.
import 'package:companion/src/lock/lock_model.dart';
import 'package:companion/src/todo/todo_model.dart';
import 'package:companion/src/ui/app.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

const lunaRef = 'p/luna';
const ariaRef = 'p/aria';

Future<Harness> _harness(WidgetTester tester) async {
  late Harness h;
  await tester.runAsync(() async {
    h = await Harness.create();
    h.desktop.up = false;
    await h.core.init();
    await h.core.chat.applyWelcome(const WelcomeFrame(
      seq: 1,
      protocol: protocolVersion,
      name: 'Desk',
      serverTime: 0,
      characters: [
        Character(ref: lunaRef, name: 'Luna'),
        Character(ref: ariaRef, name: 'Aria'),
      ],
    ));
    await h.core.chat.applyBatch(const SyncBatchFrame(
      seq: 2,
      requestId: null,
      sessions: [
        Session(id: 's-luna', characterRef: lunaRef, title: 'Luna chat', createdAt: '2026-12-08T10:00:00Z', updatedAt: '2026-12-08T10:00:00Z', messageCount: 1),
        Session(id: 's-aria', characterRef: ariaRef, title: 'Aria chat', createdAt: '2026-12-08T09:00:00Z', updatedAt: '2026-12-08T09:00:00Z', messageCount: 1),
      ],
      messages: [
        Message(id: 'm1', sessionId: 's-luna', role: MessageRole.assistant, content: 'Hi from Luna', createdAt: '2026-12-08T10:00:00Z'),
        Message(id: 'm2', sessionId: 's-aria', role: MessageRole.assistant, content: 'Hi from Aria', createdAt: '2026-12-08T09:00:00Z'),
      ],
      cursor: '1',
      more: false,
    ));
    await h.core.todo.sync(lunaRef, [TodoEntry.fromWire(lunaRef, const {'id': 't-l1', 'title': 'Luna task', 'proof': 'none', 'locked': false, 'snoozedTimes': 0})]);
    await h.core.todo.sync(ariaRef, [TodoEntry.fromWire(ariaRef, const {'id': 't-a1', 'title': 'Aria task', 'proof': 'none', 'locked': false, 'snoozedTimes': 0})]);
    final today = DateTime.now();
    final atTen = DateTime(today.year, today.month, today.day, 10, 0).toUtc().toIso8601String();
    await h.core.calendar.sync({
      'characterRef': lunaRef,
      'name': 'Luna',
      'events': [
        {'id': 'ev-l1', 'title': 'Luna event', 'start': atTen, 'allDay': false, 'device': false},
      ],
    });
    await h.core.calendar.sync({
      'characterRef': ariaRef,
      'name': 'Aria',
      'events': [
        {'id': 'ev-a1', 'title': 'Aria event', 'start': atTen, 'allDay': false, 'device': false},
      ],
    });
  });
  addTearDown(() => tester.runAsync(h.dispose));
  return h;
}

void main() {
  testWidgets('each conversation has scoped Calendar, To-do, and Settings with Lock & per-character permissions', (tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 2.5;
    addTearDown(tester.view.reset);

    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pumpAndSettle();

    // Open Luna's conversation (last match is the session row under Luna's ExpansionTile).
    await tester.tap(find.text('Luna chat').last);
    await tester.pumpAndSettle();

    // 1. Conversation Calendar shows only Luna's events.
    await tester.tap(find.byKey(const Key('chat-calendar')));
    await tester.pumpAndSettle();
    expect(find.text('Luna · Calendar'), findsOneWidget);
    expect(find.text('Luna event'), findsOneWidget);
    expect(find.text('Aria event'), findsNothing);
    await tester.pageBack();
    await tester.pumpAndSettle();

    // 2. Conversation To-do shows only Luna's to-dos.
    await tester.tap(find.byKey(const Key('chat-todo')));
    await tester.pumpAndSettle();
    expect(find.text('Luna · To-do'), findsOneWidget);
    expect(find.text('Luna task'), findsOneWidget);
    expect(find.text('Aria task'), findsNothing);
    await tester.pageBack();
    await tester.pumpAndSettle();

    // 3. Character Settings has per-character lock toggle (while unlocked) and per-character permissions.
    await tester.tap(find.byKey(const Key('chat-settings')));
    await tester.pumpAndSettle();
    expect(find.text('Luna · Settings'), findsOneWidget);
    expect(find.text('Allow Luna to use this lock'), findsOneWidget);
    expect(h.core.settings.lockAllowedFor(lunaRef), isFalse);
    expect(h.core.settings.lockAllowedFor(ariaRef), isFalse);

    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('char-setting-lock')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pumpAndSettle();
    expect(h.core.settings.lockAllowedFor(lunaRef), isTrue);
    expect(h.core.settings.lockAllowedFor(ariaRef), isFalse);

    // Toggle notifications off for Luna only.
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('char-perm-notifications')));
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pumpAndSettle();
    expect(h.core.settings.abilityAllowedFor(lunaRef, 'notifications'), isFalse);
    expect(h.core.settings.abilityAllowedFor(ariaRef, 'notifications'), isTrue);

    // CallRouter enforces per-character permission on notifications.
    final lunaBlocked = await tester.runAsync(() => h.core.calls.handle(const CallFrame(
          seq: 0,
          id: 'c1',
          ability: 'notifications',
          method: 'show',
          args: {'characterRef': lunaRef, 'title': 'Hi', 'body': 'Body'},
        )));
    expect(lunaBlocked!.ok, isFalse);
    expect(lunaBlocked.error!.code, 'PERMISSION_DENIED');

    // Opening Lock from Character Settings pre-selects Luna and shows Luna's chosen settings.
    await tester.runAsync(() async {
      await h.core.lock.configure(const LockConfig(name: 'Padlock', digits: 4));
      await h.core.lock.setSettings(lunaRef, minMs: 7200000, maxMs: 14400000, hidden: true, requireKeyholder: true);
    });
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('char-lock-preset')), findsOneWidget);

    await tester.tap(find.byKey(const Key('open-character-lock')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('lock-preset-banner')), findsOneWidget);
    expect(find.byKey(const Key('setting-character-lock')), findsOneWidget);
  });
}
