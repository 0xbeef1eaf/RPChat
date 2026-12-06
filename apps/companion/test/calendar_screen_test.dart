// The Calendar screen, against a real core with fakes and an unreachable desktop.
import 'package:companion/src/ui/app.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support/fakes.dart';

const ref = 'p/luna';

Future<Harness> _harness(WidgetTester tester) async {
  late Harness h;
  await tester.runAsync(() async {
    h = await Harness.create();
    h.desktop.up = false;
    await h.core.init();
    final soon = DateTime.now().add(const Duration(days: 1)).toUtc();
    await h.core.calendar.sync({
      'characterRef': ref,
      'name': 'Luna',
      'week': {
        'blocks': [
          for (var d = 0; d < 7; d++) {'id': '$d-09:00', 'day': d, 'start': '09:00', 'end': '17:00', 'situation': 'work-away', 'label': 'Office', 'color': '#5b8def'},
        ],
        'overrides': [],
        'situations': [
          {'id': 'work-away', 'label': 'Office'},
          {'id': 'home-not-alone', 'label': 'Not alone'},
        ],
      },
      'events': [
        {
          'id': 'e1',
          'title': 'Takeover Tuesday',
          'start': soon.toIso8601String(),
          'allDay': false,
          'answers': [
            {'id': 'done', 'label': 'Done'},
          ],
          'device': false,
        },
      ],
    });
  });
  addTearDown(() => tester.runAsync(h.dispose));
  return h;
}

/// Lets the core's real async work (the outbox, the stores) finish, then redraws.
Future<void> _settle(WidgetTester tester) async {
  await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('shows the week, the plans, answers an event and adds a one-off change', (tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 2.5;
    addTearDown(tester.view.reset);
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await tester.tap(find.byKey(const Key('open-calendar')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('block-1-09:00')), findsOneWidget);
    expect(find.byKey(const Key('calendar-now')), findsOneWidget);

    await tester.ensureVisible(find.byKey(const ValueKey('event-e1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('event-e1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('answer-done')));
    await _settle(tester);
    expect(find.textContaining('"Done" queued'), findsOneWidget);
    expect(h.core.queuedCount, 1);

    await tester.scrollUntilVisible(find.byKey(const Key('override-add')), -200, scrollable: find.byType(Scrollable).first);
    await tester.tap(find.byKey(const Key('override-add')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('override-note')), "Someone's home tonight");
    await tester.tap(find.byKey(const Key('override-send')));
    await _settle(tester);
    expect(h.core.queuedCount, 2);
    expect(h.core.calendar.of(ref)!.pending.single.change.note, "Someone's home tonight");
    expect(find.textContaining('waiting for Luna'), findsOneWidget);
  });

  testWidgets('pressing and dragging a block sends a calendar-edit', (tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 2.5;
    addTearDown(tester.view.reset);
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await tester.tap(find.byKey(const Key('open-calendar')));
    await tester.pumpAndSettle();
    final block = find.byKey(const ValueKey('block-3-09:00'));
    final gesture = await tester.startGesture(tester.getCenter(block));
    await tester.pump(const Duration(milliseconds: 600));
    await gesture.moveBy(const Offset(0, 22)); // one hour down
    await tester.pump();
    await gesture.up();
    await _settle(tester);
    final p = h.core.calendar.of(ref)!.pending.single;
    expect(p.id, '3-09:00');
    expect(p.change.toJson(), {'day': 3, 'start': '10:00', 'end': '18:00'});
    expect(h.core.calendar.of(ref)!.shownWeek!.blocks.firstWhere((b) => b.id == '3-09:00').start, 600);
  });
}
