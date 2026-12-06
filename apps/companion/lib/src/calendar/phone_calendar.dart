/// Copies of a character's events in the phone's own calendar app: one separate calendar per
/// character, named after it, so reminders arrive with the phone's normal calendar alerts.
///
/// [PhoneCalendarSync] keeps the bookkeeping (which phone event is which character event) and
/// applies only the difference. [PhoneCalendar] is the small Kotlin side (`CalendarChannel.kt`,
/// Android's CalendarContract).
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart';

import '../store/store.dart';
import 'calendar_model.dart';

const _doc = 'calendar-phone';

/// One event as the phone's calendar gets it. Times in ms since the epoch; an all-day event runs
/// from UTC midnight to UTC midnight, as Android wants it.
class PhoneEntry {
  const PhoneEntry({required this.title, this.description, required this.startMs, required this.endMs, required this.allDay});
  final String title;
  final String? description;
  final int startMs;
  final int endMs;
  final bool allDay;

  Map<String, Object?> toJson() => {'title': title, if (description != null) 'description': description, 'start': startMs, 'end': endMs, 'allDay': allDay};

  /// What changed means rewriting the phone's event.
  String get signature => jsonEncode(toJson());
}

int _utcMidnight(String ymd) => DateTime.parse('${ymd}T00:00:00Z').millisecondsSinceEpoch;

/// The copy of [e]: the discreet title when there is one, and then no description.
PhoneEntry phoneEntryFor(CalEvent e) {
  final discreet = e.discreetTitle;
  if (e.allDay) {
    final start = _utcMidnight(e.start);
    final end = e.end != null ? _utcMidnight(e.end!) : start + const Duration(days: 1).inMilliseconds;
    return PhoneEntry(title: discreet ?? e.title, description: discreet == null ? e.description : null, startMs: start, endMs: end, allDay: true);
  }
  return PhoneEntry(
    title: discreet ?? e.title,
    description: discreet == null ? e.description : null,
    startMs: e.startsAt.millisecondsSinceEpoch,
    endMs: e.endsAt.millisecondsSinceEpoch,
    allDay: false,
  );
}

/// The events of [cal] its mode puts in the phone's calendar.
Map<String, PhoneEntry> wantedEntries(CharacterCalendar cal) => {
      for (final e in cal.events)
        if (cal.mode == PhoneCalendarMode.all || (cal.mode == PhoneCalendarMode.marked && e.device)) e.id: phoneEntryFor(e),
    };

abstract interface class PhoneCalendar {
  Future<bool> permitted();

  /// Asks for calendar access (needs the app on screen). True when granted.
  Future<bool> requestPermission();

  /// The calendar for [key] (stable, e.g. the character ref), created or renamed to [name]. Returns its id.
  Future<int> ensureCalendar(String key, String name);

  Future<void> deleteCalendar(int calendarId);

  /// Writes an event; [eventId] null (or gone) inserts a new one. Returns the event's id.
  Future<int> putEvent(int calendarId, int? eventId, PhoneEntry entry);

  Future<void> deleteEvent(int eventId);
}

/// No phone calendar (tests, and until the platform side is there).
class NoPhoneCalendar implements PhoneCalendar {
  const NoPhoneCalendar();
  @override
  Future<bool> permitted() async => false;
  @override
  Future<bool> requestPermission() async => false;
  @override
  Future<int> ensureCalendar(String key, String name) => throw UnsupportedError('no phone calendar');
  @override
  Future<void> deleteCalendar(int calendarId) async {}
  @override
  Future<int> putEvent(int calendarId, int? eventId, PhoneEntry entry) => throw UnsupportedError('no phone calendar');
  @override
  Future<void> deleteEvent(int eventId) async {}
}

class PlatformPhoneCalendar implements PhoneCalendar {
  static const _ch = MethodChannel('app.rpchat.companion/calendar');

  @override
  Future<bool> permitted() async => await _ch.invokeMethod<bool>('permitted') ?? false;
  @override
  Future<bool> requestPermission() async => await _ch.invokeMethod<bool>('requestPermission') ?? false;
  @override
  Future<int> ensureCalendar(String key, String name) async => (await _ch.invokeMethod<int>('ensureCalendar', {'key': key, 'name': name}))!;
  @override
  Future<void> deleteCalendar(int calendarId) => _ch.invokeMethod('deleteCalendar', {'calendarId': calendarId});
  @override
  Future<int> putEvent(int calendarId, int? eventId, PhoneEntry entry) async =>
      (await _ch.invokeMethod<int>('putEvent', {'calendarId': calendarId, 'eventId': eventId, ...entry.toJson()}))!;
  @override
  Future<void> deleteEvent(int eventId) => _ch.invokeMethod('deleteEvent', {'eventId': eventId});
}

class _Copy {
  _Copy(this.calendarId, this.events);
  final int calendarId;

  /// Character event id → (phone event id, signature).
  final Map<String, ({int id, String sig})> events;

  Map<String, Object?> toJson() => {
        'calendarId': calendarId,
        'events': {for (final e in events.entries) e.key: {'id': e.value.id, 'sig': e.value.sig}},
      };

  static _Copy? fromJson(Object? j) {
    if (j is! Map || j['calendarId'] is! int) return null;
    final events = <String, ({int id, String sig})>{};
    final raw = j['events'];
    if (raw is Map) {
      for (final e in raw.entries) {
        final v = e.value;
        if (e.key is String && v is Map && v['id'] is int && v['sig'] is String) events[e.key as String] = (id: v['id'] as int, sig: v['sig'] as String);
      }
    }
    return _Copy(j['calendarId'] as int, events);
  }
}

/// Keeps each character's phone calendar equal to what its mode wants, writing only what
/// changed. Runs one reconcile at a time. Failures are swallowed: the next change tries again.
class PhoneCalendarSync {
  PhoneCalendarSync(this._store, this.calendar);
  final DocStore _store;
  final PhoneCalendar calendar;
  final Map<String, _Copy> _copies = {};
  Future<void> _queue = Future.value();
  bool _loaded = false;

  /// Characters that have a calendar on the phone now (tests and the screen).
  Set<String> get copied => _copies.keys.toSet();
  int? calendarIdOf(String ref) => _copies[ref]?.calendarId;
  int? eventIdOf(String ref, String eventId) => _copies[ref]?.events[eventId]?.id;

  Future<void> _load() async {
    if (_loaded) return;
    _loaded = true;
    final j = await _store.read(_doc);
    if (j is Map) {
      for (final e in j.entries) {
        final c = _Copy.fromJson(e.value);
        if (e.key is String && c != null) _copies[e.key as String] = c;
      }
    }
  }

  Future<void> _save() => _store.write(_doc, {for (final e in _copies.entries) e.key: e.value.toJson()});

  Future<T> _run<T>(Future<T> Function() f) {
    final next = _queue.then((_) => f());
    _queue = next.then((_) {}, onError: (Object _) {});
    return next;
  }

  /// Bring [ref]'s phone calendar in line with [cal] (null: the character is gone).
  Future<void> reconcile(String ref, CharacterCalendar? cal) => _run(() async {
        await _load();
        final wanted = cal == null ? const <String, PhoneEntry>{} : wantedEntries(cal);
        final copy = _copies[ref];
        if (wanted.isEmpty) {
          if (copy == null) return;
          try {
            await calendar.deleteCalendar(copy.calendarId);
          } on Object {
            // Already gone, or no permission any more: forget it either way.
          }
          _copies.remove(ref);
          await _save();
          return;
        }
        if (!await _permitted()) return;
        try {
          final calendarId = await calendar.ensureCalendar(ref, cal!.name);
          final next = _Copy(calendarId, copy != null && copy.calendarId == calendarId ? {...copy.events} : {});
          _copies[ref] = next;
          for (final e in wanted.entries) {
            final have = next.events[e.key];
            final sig = e.value.signature;
            if (have != null && have.sig == sig) continue;
            final id = await calendar.putEvent(calendarId, have?.id, e.value);
            next.events[e.key] = (id: id, sig: sig);
          }
          for (final gone in next.events.keys.where((k) => !wanted.containsKey(k)).toList()) {
            await calendar.deleteEvent(next.events[gone]!.id);
            next.events.remove(gone);
          }
        } on Object {
          // Kept what was done; the next reconcile finishes it.
        } finally {
          await _save();
        }
      });

  /// Remove every phone calendar this app made (unpairing).
  Future<void> removeAll() => _run(() async {
        await _load();
        for (final c in _copies.values) {
          try {
            await calendar.deleteCalendar(c.calendarId);
          } on Object {
            // ignore
          }
        }
        _copies.clear();
        await _store.delete(_doc);
      });

  Future<bool> _permitted() async {
    try {
      return await calendar.permitted();
    } on Object {
      return false;
    }
  }
}
