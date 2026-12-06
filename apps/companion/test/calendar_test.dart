// The Calendar screen's data: the week model, edits to events, the calendar ability and the
// copies in the phone's own calendar.
import 'package:companion/src/abilities/calendar.dart';
import 'package:companion/src/calendar/calendar_model.dart';
import 'package:companion/src/calendar/phone_calendar.dart';
import 'package:companion/src/core/calls.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

const ref = 'velvet/velvet';

Map<String, Object?> weekJson() => {
      'blocks': [
        {'id': '1-09:00', 'day': 1, 'start': '09:00', 'end': '17:00', 'situation': 'work-away', 'label': 'Office', 'color': '#5b8def'},
        {'id': 'sleep', 'day': 1, 'start': '00:00', 'end': '07:00', 'situation': 'asleep', 'label': 'Asleep'},
        {'id': '2-18:00', 'day': 2, 'start': '18:00', 'end': '24:00', 'situation': 'free', 'label': 'Free'},
      ],
      'overrides': [
        {'id': 'guests', 'from': '2026-12-07T17:00:00.000Z', 'until': '2026-12-07T22:00:00.000Z', 'situation': 'home-not-alone', 'note': "Someone's home"},
      ],
      'situations': [
        {'id': 'work-away', 'label': 'Office', 'color': '#5b8def'},
        {'id': 'home-not-alone', 'label': 'Not alone', 'color': '#ff8800'},
      ],
    };

Map<String, Object?> eventJson(String id, {bool device = false, String start = '2026-12-07T10:00:00.000Z', String? discreet}) => {
      'id': id,
      'title': 'Delivery of the box',
      'discreetTitle': ?discreet,
      'start': start,
      'allDay': false,
      'description': 'Sign for it yourself',
      'answers': [
        {'id': 'arrived', 'label': 'Arrived'},
      ],
      'device': device,
    };

class FakePhoneCalendar implements PhoneCalendar {
  bool allowed = true;
  bool grant = true;
  int _ids = 100;
  final Map<String, int> calendars = {};
  final Map<int, String> calendarNames = {};
  final Map<int, (int calendar, PhoneEntry entry)> events = {};
  final List<String> log = [];

  @override
  Future<bool> permitted() async => allowed;
  @override
  Future<bool> requestPermission() async {
    log.add('request');
    allowed = grant;
    return grant;
  }

  @override
  Future<int> ensureCalendar(String key, String name) async {
    final id = calendars.putIfAbsent(key, () => ++_ids);
    calendarNames[id] = name;
    return id;
  }

  @override
  Future<void> deleteCalendar(int calendarId) async {
    log.add('deleteCalendar $calendarId');
    calendars.removeWhere((_, v) => v == calendarId);
    events.removeWhere((_, v) => v.$1 == calendarId);
  }

  @override
  Future<int> putEvent(int calendarId, int? eventId, PhoneEntry entry) async {
    final id = eventId != null && events.containsKey(eventId) ? eventId : ++_ids;
    log.add('${eventId == id ? 'update' : 'insert'} ${entry.title}');
    events[id] = (calendarId, entry);
    return id;
  }

  @override
  Future<void> deleteEvent(int eventId) async {
    log.add('delete $eventId');
    events.remove(eventId);
  }
}

void main() {
  group('the week', () {
    final week = CalWeek.fromJson(weekJson());

    test('parses blocks, overrides and situations, and orders a day', () {
      expect(week.blocksOn(1).map((b) => b.id), ['sleep', '1-09:00']);
      expect(week.blocks.last.end, 24 * 60);
      expect(week.colorOf('work-away'), 0xFF5b8def);
      expect(week.labelOf('home-not-alone'), 'Not alone');
      expect(week.labelOf('unknown'), 'unknown');
      expect(CalWeek.fromJson(week.toJson()).toJson(), week.toJson());
    });

    test('refuses what does not fit', () {
      expect(() => CalWeek.fromJson({'blocks': [{'id': 'x', 'day': 7, 'start': '09:00', 'end': '10:00', 'situation': 's'}]}), throwsA(isA<CalendarArgsError>()));
      expect(() => CalWeek.fromJson({'blocks': [{'id': 'x', 'day': 1, 'start': '10:00', 'end': '09:00', 'situation': 's'}]}), throwsA(isA<CalendarArgsError>()));
      expect(() => CalWeek.fromJson({'blocks': [{'id': 'x', 'day': 1, 'start': '25:00', 'end': '26:00', 'situation': 's'}]}), throwsA(isA<CalendarArgsError>()));
      expect(() => CalWeek.fromJson({'overrides': [{'id': 'o', 'from': 'soon', 'until': 'later', 'situation': 's'}]}), throwsA(isA<CalendarArgsError>()));
    });

    test('situationAt: an override wins over the regular block, else the block, else nothing', () {
      // 2026-12-07 is a Monday.
      final monday10 = DateTime(2026, 12, 7, 10);
      expect(week.situationAt(monday10)?.situation, 'work-away');
      expect(week.situationAt(monday10)?.block?.id, '1-09:00');
      expect(week.situationAt(DateTime(2026, 12, 7, 8)), isNull);
      expect(week.situationAt(DateTime(2026, 12, 8, 23, 59))?.label, 'Free');
      final during = DateTime.utc(2026, 12, 7, 18);
      final s = week.situationAt(during)!;
      expect(s.situation, 'home-not-alone');
      expect(s.override?.id, 'guests');
      expect(s.color, 0xFFff8800);
      expect(week.overridesIn(weekStartOf(DateTime(2026, 12, 9))).map((o) => o.id), ['guests']);
      expect(week.overridesIn(weekStartOf(DateTime(2026, 12, 20))), isEmpty);
    });

    test('pending edits show until the pack sends the week again', () async {
      final docs = MemoryDocStore();
      final model = CalendarModel(docs);
      await model.sync({'characterRef': ref, 'name': 'Velvet', 'week': weekJson(), 'events': []});
      final cal = model.of(ref)!;
      final block = cal.week!.blocks.first;
      await model.addPending(ref, blockEdit(ref, block, day: 3, start: 10 * 60)!);
      await model.addPending(ref, blockRemoveEdit(ref, cal.week!.blocks[1]));
      await model.addPending(ref, overrideAddEdit(ref, from: DateTime.utc(2026, 12, 8, 18), until: DateTime.utc(2026, 12, 8, 23), situation: 'home-not-alone', note: 'Working late'));
      await model.addPending(ref, overrideRemoveEdit(ref, 'guests'));
      final shown = cal.shownWeek!;
      expect(shown.blocks.map((b) => (b.id, b.day, b.start, b.end)), [('1-09:00', 3, 600, 1080), ('2-18:00', 2, 1080, 1440)]);
      expect(shown.overrides.single.note, 'Working late');
      expect(shown.overrides.single.pending, isTrue);
      expect(cal.week!.blocks, hasLength(3), reason: "the pack's week itself is unchanged");
      // Kept across a restart, cleared by the next sync.
      final again = CalendarModel(docs);
      await again.load();
      expect(again.of(ref)!.pending, hasLength(4));
      await again.sync({'characterRef': ref, 'name': 'Velvet', 'week': weekJson(), 'events': []});
      expect(again.of(ref)!.pending, isEmpty);
    });
  });

  group('edits to events', () {
    final block = WeekBlock(id: 'b', day: 1, start: 9 * 60, end: 17 * 60, situation: 'work-away', label: 'Office');

    test('a moved block keeps its length, snaps to 15 minutes and stays in the day', () {
      final e = blockEdit(ref, block, day: 2, start: 9 * 60 + 37)!;
      expect(e.kind, CalendarEditKind.block);
      expect(e.id, 'b');
      expect(e.change.toJson(), {'day': 2, 'start': '09:30', 'end': '17:30'});
      expect(blockEdit(ref, block, start: 20 * 60)!.change.toJson(), {'day': 1, 'start': '16:00', 'end': '24:00'});
      expect(blockEdit(ref, block, start: -100)!.change.toJson(), {'day': 1, 'start': '00:00', 'end': '08:00'});
      expect(blockEdit(ref, block, day: 9)!.change.day, 6);
      expect(blockEdit(ref, block, start: 9 * 60 + 5), isNull, reason: 'snaps back to where it was');
    });

    test('a resized block keeps at least 15 minutes and ends by midnight', () {
      expect(blockEdit(ref, block, end: 18 * 60 + 10)!.change.toJson(), {'day': 1, 'start': '09:00', 'end': '18:15'});
      expect(blockEdit(ref, block, end: 8 * 60)!.change.toJson(), {'day': 1, 'start': '09:00', 'end': '09:15'});
      expect(blockEdit(ref, block, end: 30 * 60)!.change.toJson(), {'day': 1, 'start': '09:00', 'end': '24:00'});
    });

    test('one-off changes, removals and answers map to the protocol events', () {
      final add = overrideAddEdit(ref, from: DateTime.utc(2026, 12, 6, 18), until: DateTime.utc(2026, 12, 6, 23), situation: 'home-not-alone', note: "  Someone's home tonight ");
      expect(add.id, isNull);
      expect(add.toJson(), {
        'characterRef': ref,
        'kind': 'override',
        'change': {'from': '2026-12-06T18:00:00.000Z', 'until': '2026-12-06T23:00:00.000Z', 'situation': 'home-not-alone', 'note': "Someone's home tonight"},
      });
      expect(() => overrideAddEdit(ref, from: DateTime.utc(2026), until: DateTime.utc(2026), situation: 's'), throwsArgumentError);
      expect(overrideRemoveEdit(ref, 'guests').toJson(), {'characterRef': ref, 'kind': 'override', 'id': 'guests', 'change': {'remove': true}});
      expect(blockRemoveEdit(ref, block).toJson()['change'], {'remove': true});
      final ev = CalEvent.fromJson(eventJson('e1'));
      expect(answerEvent(ref, ev, ev.answers.single).toJson(), {'characterRef': ref, 'eventId': 'e1', 'answerId': 'arrived'});
      // Every one of them passes the protocol's own check.
      for (final d in [add, overrideRemoveEdit(ref, 'g'), blockEdit(ref, block, day: 2)!]) {
        expect(CalendarEditEventData.fromJson(d.toJson()).toJson(), d.toJson());
      }
    });
  });

  group('the calendar ability', () {
    late MemoryDocStore docs;
    late CalendarModel model;
    late FakePhoneCalendar os;
    late PhoneCalendarSync phone;
    late CalendarAbility ability;
    var on = true;

    setUp(() {
      docs = MemoryDocStore();
      model = CalendarModel(docs);
      os = FakePhoneCalendar();
      phone = PhoneCalendarSync(docs, os);
      on = true;
      ability = CalendarAbility(model: model, phone: phone, on: () => on);
    });

    Future<void> settle() => Future<void>.delayed(const Duration(milliseconds: 20));

    test('sync, upsert, remove and prune keep the model', () async {
      expect(await ability.call('sync', {'characterRef': ref, 'name': 'Velvet', 'week': weekJson(), 'events': [eventJson('e2', start: '2026-12-08T10:00:00.000Z'), eventJson('e1')]}), {'events': 2});
      expect(model.of(ref)!.events.map((e) => e.id), ['e1', 'e2'], reason: 'sorted by start');
      await ability.call('upsert', {'characterRef': ref, 'events': [eventJson('e3', start: '2026-12-06T10:00:00.000Z'), {...eventJson('e1'), 'title': 'Changed'}]});
      expect(model.of(ref)!.events.map((e) => (e.id, e.title)), [('e3', 'Delivery of the box'), ('e1', 'Changed'), ('e2', 'Delivery of the box')]);
      await ability.call('remove', {'characterRef': ref, 'ids': ['e3']});
      expect(model.of(ref)!.events, hasLength(2));
      await ability.call('sync', {'characterRef': 'other/x', 'name': 'X', 'week': null, 'events': []});
      expect(model.calendars.map((c) => c.name), ['Velvet', 'X']);
      expect(await ability.call('prune', {'keep': [ref]}), {'removed': 1});
      expect(model.of('other/x'), isNull);
      await ability.call('remove', {'characterRef': ref});
      expect(model.calendars, isEmpty);
    });

    test('bad args, unknown methods and the switch', () async {
      Future<String?> code(String m, Map<String, Object?> a) async {
        try {
          await ability.call(m, a);
          return null;
        } on AbilityError catch (e) {
          return e.code;
        }
      }

      expect(await code('sync', {'characterRef': ref}), ErrorCodes.invalidArgument);
      expect(await code('sync', {'characterRef': ref, 'name': 'V', 'events': [{'id': 'x'}]}), ErrorCodes.invalidArgument);
      expect(await code('prune', {}), ErrorCodes.invalidArgument);
      expect(await code('wipe', {}), ErrorCodes.capabilityUnknown);
      on = false;
      expect(ability.enabled, isFalse);
      expect(await code('sync', {'characterRef': ref, 'name': 'V'}), ErrorCodes.permissionDenied);
    });

    test("marked events go to the phone's calendar, discreetly, and follow every change", () async {
      await ability.call('sync', {'characterRef': ref, 'name': 'Velvet', 'week': null, 'events': [eventJson('e1', device: true, discreet: 'Delivery'), eventJson('e2')]});
      await settle();
      expect(os.calendarNames.values, ['Velvet']);
      expect(os.events.values.single.$2.title, 'Delivery');
      expect(os.events.values.single.$2.description, isNull, reason: 'a discreet event has no description there');
      final first = phone.eventIdOf(ref, 'e1');
      // The same sync again writes nothing.
      os.log.clear();
      await ability.call('sync', {'characterRef': ref, 'name': 'Velvet', 'week': null, 'events': [eventJson('e1', device: true, discreet: 'Delivery'), eventJson('e2')]});
      await settle();
      expect(os.log, isEmpty);
      // A changed event is updated in place; an unmarked one stays out.
      await ability.call('upsert', {'characterRef': ref, 'events': [eventJson('e1', device: true, discreet: 'Errand')]});
      await settle();
      expect(os.log, ['update Errand']);
      expect(phone.eventIdOf(ref, 'e1'), first);
      // Removed: deleted there too; the last one gone removes the calendar.
      await ability.call('remove', {'characterRef': ref, 'ids': ['e1']});
      await settle();
      expect(os.events, isEmpty);
      expect(os.calendars, isEmpty);
      expect(phone.copied, isEmpty);
    });

    test('the mode: all events, off, and nothing without permission', () async {
      os.allowed = false;
      await ability.call('sync', {'characterRef': ref, 'name': 'Velvet', 'week': null, 'events': [eventJson('e1', device: true), eventJson('e2', start: '2026-12-08', discreet: null)..['allDay'] = true]});
      await settle();
      expect(os.events, isEmpty, reason: 'no calendar permission yet');
      os.allowed = true;
      await model.setMode(ref, PhoneCalendarMode.all);
      await phone.reconcile(ref, model.of(ref));
      expect(os.events.values.map((e) => e.$2.title), unorderedEquals(['Delivery of the box', 'Delivery of the box']));
      final allDay = os.events.values.firstWhere((e) => e.$2.allDay).$2;
      expect(allDay.startMs, DateTime.utc(2026, 12, 8).millisecondsSinceEpoch);
      expect(allDay.endMs, DateTime.utc(2026, 12, 9).millisecondsSinceEpoch);
      await model.setMode(ref, PhoneCalendarMode.off);
      await phone.reconcile(ref, model.of(ref));
      expect(os.calendars, isEmpty);
      // Bookkeeping survives a restart: the next reconcile updates, not duplicates.
      await model.setMode(ref, PhoneCalendarMode.marked);
      await phone.reconcile(ref, model.of(ref));
      final again = PhoneCalendarSync(docs, os);
      os.log.clear();
      await again.reconcile(ref, model.of(ref));
      expect(os.log, isEmpty);
      await again.removeAll();
      expect(os.calendars, isEmpty);
    });
  });

  group('in the app', () {
    late Harness h;
    tearDown(() => h.dispose());

    test('hello offers the calendar; edits and answers go out as reliable events', () async {
      h = await Harness.create();
      final hello = h.desktop.next<HelloFrame>();
      await h.core.init();
      expect((await hello).abilities, contains(calendarAbility));
      await h.online();
      final result = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(CallFrame(seq: 0, id: 'c1', ability: 'calendar', method: 'sync', args: {'characterRef': ref, 'name': 'Velvet', 'week': weekJson(), 'events': [eventJson('e1')]}));
      expect((await result).ok, isTrue);
      expect(h.core.calendar.of(ref)!.week!.blocks, hasLength(3));

      var ev = h.desktop.next<EventFrame>();
      await h.core.editCalendar(overrideAddEdit(ref, from: DateTime.utc(2026, 12, 6, 18), until: DateTime.utc(2026, 12, 6, 23), situation: 'home-not-alone'));
      var e = await ev;
      expect(e.toJson()['name'], 'calendar-edit');
      expect((e.toJson()['data'] as Map)['kind'], 'override');
      expect(h.core.calendar.of(ref)!.pending, hasLength(1));

      ev = h.desktop.next<EventFrame>();
      final cal = h.core.calendar.of(ref)!;
      await h.core.sendEvent(answerEvent(ref, cal.events.single, cal.events.single.answers.single));
      e = await ev;
      expect(e.toJson()['name'], 'calendar-answer');
      expect(e.toJson()['data'], {'characterRef': ref, 'eventId': 'e1', 'answerId': 'arrived'});
    });

    test('unpairing forgets the calendars', () async {
      h = await Harness.create();
      await h.core.init();
      await h.core.calendar.sync({'characterRef': ref, 'name': 'Velvet', 'week': null, 'events': []});
      await h.core.unpair();
      expect(h.core.calendar.calendars, isEmpty);
    });
  });
}
