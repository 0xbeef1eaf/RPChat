// The normal month Calendar screen, against a real core with fakes and an unreachable desktop.
import 'package:companion/src/ui/app.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support/fakes.dart';

const ref = 'p/luna';

String _ymd(DateTime d) => '${d.year.toString().padLeft(4, '0')}-${d.month.toString().padLeft(2, '0')}-${d.day.toString().padLeft(2, '0')}';

Future<Harness> _harness(WidgetTester tester) async {
  late Harness h;
  await tester.runAsync(() async {
    h = await Harness.create();
    h.desktop.up = false;
    await h.core.init();
    final now = DateTime.now();
    final todayAtTen = DateTime(now.year, now.month, now.day, 10, 0).toUtc();
    final todayAtEleven = DateTime(now.year, now.month, now.day, 11, 0).toUtc();
    await h.core.calendar.sync({
      'characterRef': ref,
      'name': 'Luna',
      'events': [
        {
          'id': 'e1',
          'title': 'Check-in call',
          'start': todayAtTen.toIso8601String(),
          'end': todayAtEleven.toIso8601String(),
          'allDay': false,
          'description': 'Bring notes',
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
  testWidgets('month calendar shows events on a date, answers an event, and creates, edits, and deletes dated timed events', (tester) async {
    tester.view.physicalSize = const Size(1080, 2400);
    tester.view.devicePixelRatio = 2.5;
    addTearDown(tester.view.reset);
    final h = await _harness(tester);
    await tester.pumpWidget(CompanionApp(core: h.core));
    await tester.pump();
    await tester.tap(find.byKey(const Key('open-calendar')));
    await tester.pumpAndSettle();

    final today = DateTime.now();
    final todayKey = _ymd(today);
    expect(find.byKey(const Key('calendar-month-label')), findsOneWidget);
    expect(find.byKey(Key('calendar-day-$todayKey')), findsOneWidget);
    expect(find.byKey(Key('calendar-dot-$todayKey')), findsOneWidget);
    expect(find.byKey(const ValueKey('event-e1')), findsOneWidget);
    expect(find.text('Check-in call'), findsOneWidget);

    // Tap the event to view it and answer it.
    await tester.tap(find.byKey(const ValueKey('event-e1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('answer-done')));
    await _settle(tester);
    expect(find.textContaining('"Done" queued'), findsOneWidget);
    expect(h.core.queuedCount, 1);

    // Add a new dated & timed event on the selected date.
    await tester.tap(find.byKey(const Key('calendar-add-event')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('event-title')), 'Evening walk');
    await tester.enterText(find.byKey(const Key('event-description')), 'Park loop');
    await tester.tap(find.byKey(const Key('event-save')));
    await _settle(tester);

    expect(h.core.queuedCount, 2);
    final events = h.core.calendar.of(ref)!.events;
    expect(events.any((e) => e.title == 'Evening walk' && !e.allDay && e.description == 'Park loop'), isTrue);
    expect(find.text('Evening walk'), findsOneWidget);

    // Edit the newly created event.
    final created = events.firstWhere((e) => e.title == 'Evening walk');
    await tester.tap(find.byKey(ValueKey('event-${created.id}')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('event-edit')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('event-title')), 'Evening run');
    await tester.tap(find.byKey(const Key('event-save')));
    await _settle(tester);

    expect(h.core.queuedCount, 3);
    expect(h.core.calendar.of(ref)!.events.any((e) => e.title == 'Evening run'), isTrue);

    // Delete the event.
    await tester.tap(find.byKey(ValueKey('event-${created.id}')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('event-delete')));
    await _settle(tester);

    expect(h.core.queuedCount, 4);
    expect(h.core.calendar.of(ref)!.events.any((e) => e.id == created.id), isFalse);
  });
}
