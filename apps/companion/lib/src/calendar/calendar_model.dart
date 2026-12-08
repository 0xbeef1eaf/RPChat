/// The Calendar screen's data: each character's own events and week grid, as the desktop sends
/// them with the `calendar` ability (`sync`, `upsert`, `remove`, `prune`), plus the edits made
/// here that the pack has not answered yet. Stored with the other documents.
///
/// The pack owns the week. An edit made here is sent as a `calendar-edit` event and shown as
/// pending until the pack sends the week again (the next `sync` for that character).
library;

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../store/store.dart';

const _doc = 'calendar';
const minutesPerDay = 24 * 60;

/// A `calendar` call's args that do not fit.
class CalendarArgsError implements Exception {
  CalendarArgsError(this.message);
  final String message;
  @override
  String toString() => message;
}

Never _bad(String m) => throw CalendarArgsError(m);

String _str(Object? v, String what, {int max = 500, bool required = true}) {
  if (v == null && !required) return '';
  if (v is! String || (required && v.isEmpty)) _bad('$what must be a${required ? ' non-empty' : ''} string');
  return v.length > max ? v.substring(0, max) : v;
}

String? _optStr(Object? v, String what, {int max = 500}) {
  if (v == null) return null;
  final s = _str(v, what, max: max, required: false);
  return s.isEmpty ? null : s;
}

/// "#rrggbb" to an opaque ARGB int, or null.
int? parseColor(Object? v) {
  if (v is! String || !RegExp(r'^#[0-9a-fA-F]{6}$').hasMatch(v)) return null;
  return 0xFF000000 | int.parse(v.substring(1), radix: 16);
}

String _hex(int argb) => '#${(argb & 0xFFFFFF).toRadixString(16).padLeft(6, '0')}';

/// "HH:MM" to minutes since midnight; "24:00" is 1440.
int parseHhmm(Object? v, String what) {
  if (v is! String) _bad('$what must be "HH:MM"');
  final m = RegExp(r'^(\d{2}):(\d{2})$').firstMatch(v);
  if (m == null) _bad('$what must be "HH:MM"');
  final h = int.parse(m.group(1)!);
  final min = int.parse(m.group(2)!);
  if (min > 59 || h > 24 || (h == 24 && min != 0)) _bad('$what must be "HH:MM"');
  return h * 60 + min;
}

String formatHhmm(int minutes) => '${(minutes ~/ 60).toString().padLeft(2, '0')}:${(minutes % 60).toString().padLeft(2, '0')}';

DateTime _time(Object? v, String what) {
  if (v is! String) _bad('$what must be an ISO date-time');
  final d = DateTime.tryParse(v);
  if (d == null) _bad('$what must be an ISO date-time');
  return d;
}

class CalSituation {
  const CalSituation({required this.id, required this.label, this.color});
  final String id;
  final String label;
  final int? color;

  factory CalSituation.fromJson(Object? j) {
    if (j is! Map) _bad('a situation must be an object');
    return CalSituation(id: _str(j['id'], 'situation.id', max: 64), label: _str(j['label'] ?? j['id'], 'situation.label', max: 60), color: parseColor(j['color']));
  }

  Map<String, Object?> toJson() => {'id': id, 'label': label, if (color != null) 'color': _hex(color!)};
}

/// One block of the regular week. [day] 0 is Sunday; [start] and [end] are minutes since midnight.
class WeekBlock {
  const WeekBlock({required this.id, required this.day, required this.start, required this.end, required this.situation, required this.label, this.color});
  final String id;
  final int day;
  final int start;
  final int end;
  final String situation;
  final String label;
  final int? color;

  factory WeekBlock.fromJson(Object? j) {
    if (j is! Map) _bad('a block must be an object');
    final day = j['day'];
    if (day is! int || day < 0 || day > 6) _bad('block.day must be 0-6');
    final start = parseHhmm(j['start'], 'block.start');
    final end = parseHhmm(j['end'], 'block.end');
    if (end <= start) _bad('block.end must be after block.start');
    final situation = _str(j['situation'], 'block.situation', max: 64);
    return WeekBlock(
      id: _str(j['id'], 'block.id', max: 64),
      day: day,
      start: start,
      end: end,
      situation: situation,
      label: _optStr(j['label'], 'block.label', max: 60) ?? situation,
      color: parseColor(j['color']),
    );
  }

  Map<String, Object?> toJson() => {
        'id': id,
        'day': day,
        'start': formatHhmm(start),
        'end': formatHhmm(end),
        'situation': situation,
        'label': label,
        if (color != null) 'color': _hex(color!),
      };

  WeekBlock copyWith({int? day, int? start, int? end}) =>
      WeekBlock(id: id, day: day ?? this.day, start: start ?? this.start, end: end ?? this.end, situation: situation, label: label, color: color);
}

/// A one-off change, from [from] to [until].
class WeekOverride {
  const WeekOverride({required this.id, required this.from, required this.until, required this.situation, this.note, this.label, this.color, this.pending = false});
  final String id;
  final DateTime from;
  final DateTime until;
  final String situation;
  final String? note;
  final String? label;
  final int? color;

  /// Made on this phone, not confirmed by the pack yet.
  final bool pending;

  factory WeekOverride.fromJson(Object? j) {
    if (j is! Map) _bad('an override must be an object');
    final from = _time(j['from'], 'override.from');
    final until = _time(j['until'], 'override.until');
    if (!until.isAfter(from)) _bad('override.until must be after override.from');
    return WeekOverride(
      id: _str(j['id'], 'override.id', max: 128),
      from: from,
      until: until,
      situation: _str(j['situation'], 'override.situation', max: 64),
      note: _optStr(j['note'], 'override.note', max: 200),
      label: _optStr(j['label'], 'override.label', max: 60),
      color: parseColor(j['color']),
    );
  }

  Map<String, Object?> toJson() => {
        'id': id,
        'from': from.toUtc().toIso8601String(),
        'until': until.toUtc().toIso8601String(),
        'situation': situation,
        if (note != null) 'note': note,
        if (label != null) 'label': label,
        if (color != null) 'color': _hex(color!),
      };

  WeekOverride copyWith({DateTime? from, DateTime? until, String? situation, String? note, bool? pending}) => WeekOverride(
        id: id,
        from: from ?? this.from,
        until: until ?? this.until,
        situation: situation ?? this.situation,
        note: note ?? this.note,
        label: label,
        color: color,
        pending: pending ?? this.pending,
      );
}

class CalWeek {
  const CalWeek({this.blocks = const [], this.overrides = const [], this.situations = const []});
  final List<WeekBlock> blocks;
  final List<WeekOverride> overrides;
  final List<CalSituation> situations;

  factory CalWeek.fromJson(Object? j) {
    if (j is! Map) _bad('week must be an object or null');
    List<Object?> list(String k) {
      final v = j[k] ?? const [];
      if (v is! List) _bad('week.$k must be a list');
      return v;
    }

    return CalWeek(
      blocks: [for (final b in list('blocks')) WeekBlock.fromJson(b)],
      overrides: [for (final o in list('overrides')) WeekOverride.fromJson(o)],
      situations: [for (final s in list('situations')) CalSituation.fromJson(s)],
    );
  }

  Map<String, Object?> toJson() => {
        'blocks': [for (final b in blocks) b.toJson()],
        'overrides': [for (final o in overrides) o.toJson()],
        'situations': [for (final s in situations) s.toJson()],
      };

  CalSituation? situation(String id) {
    for (final s in situations) {
      if (s.id == id) return s;
    }
    return null;
  }

  /// The colour for a situation: its own, else the first block's with it.
  int? colorOf(String situation) {
    final s = this.situation(situation);
    if (s?.color != null) return s!.color;
    for (final b in blocks) {
      if (b.situation == situation && b.color != null) return b.color;
    }
    return null;
  }

  String labelOf(String situation) => this.situation(situation)?.label ?? situation;

  /// The blocks of one day, earliest first.
  List<WeekBlock> blocksOn(int day) => [for (final b in blocks) if (b.day == day) b]..sort((a, b) => a.start.compareTo(b.start));

  /// What applies at [at] (local time): an override covering it wins (the one that started
  /// last), else the regular block. Null when nothing covers it.
  ({String situation, String label, int? color, WeekOverride? override, WeekBlock? block})? situationAt(DateTime at) {
    WeekOverride? best;
    for (final o in overrides) {
      if (!at.isBefore(o.from) && at.isBefore(o.until) && (best == null || o.from.isAfter(best.from))) best = o;
    }
    if (best != null) {
      return (situation: best.situation, label: best.label ?? labelOf(best.situation), color: best.color ?? colorOf(best.situation), override: best, block: null);
    }
    final local = at.toLocal();
    final day = local.weekday % 7;
    final minute = local.hour * 60 + local.minute;
    for (final b in blocksOn(day)) {
      if (minute >= b.start && minute < b.end) return (situation: b.situation, label: b.label, color: b.color ?? colorOf(b.situation), override: null, block: b);
    }
    return null;
  }

  /// Overrides that touch the 7 days starting at [weekStart] (local midnight).
  List<WeekOverride> overridesIn(DateTime weekStart) {
    final end = weekStart.add(const Duration(days: 7));
    return [for (final o in overrides) if (o.until.isAfter(weekStart) && o.from.isBefore(end)) o];
  }
}

class CalAnswer {
  const CalAnswer({required this.id, required this.label});
  final String id;
  final String label;
}

/// An event of the character's own calendar. [device]: the character asked for a copy in this
/// phone's own calendar.
class CalEvent {
  const CalEvent({
    required this.id,
    required this.title,
    this.discreetTitle,
    required this.start,
    this.end,
    required this.allDay,
    this.description,
    this.answers = const [],
    this.device = false,
  });

  final String id;
  final String title;
  final String? discreetTitle;

  /// Timed: an ISO date-time. All-day: "YYYY-MM-DD".
  final String start;
  final String? end;
  final bool allDay;
  final String? description;
  final List<CalAnswer> answers;
  final bool device;

  factory CalEvent.fromJson(Object? j) {
    if (j is! Map) _bad('an event must be an object');
    final allDay = j['allDay'] == true;
    final start = _str(j['start'], 'event.start', max: 64);
    final end = _optStr(j['end'], 'event.end', max: 64);
    if (allDay) {
      if (!RegExp(r'^\d{4}-\d{2}-\d{2}$').hasMatch(start)) _bad('event.start of an all-day event must be YYYY-MM-DD');
    } else {
      _time(start, 'event.start');
      if (end != null) _time(end, 'event.end');
    }
    final answers = j['answers'];
    return CalEvent(
      id: _str(j['id'], 'event.id', max: 128),
      title: _str(j['title'], 'event.title', max: 200),
      discreetTitle: _optStr(j['discreetTitle'], 'event.discreetTitle', max: 100),
      start: start,
      end: end,
      allDay: allDay,
      description: _optStr(j['description'], 'event.description', max: 2000),
      answers: [
        if (answers is List)
          for (final a in answers.take(4))
            if (a is Map && a['id'] is String && a['label'] is String) CalAnswer(id: a['id'] as String, label: a['label'] as String),
      ],
      device: j['device'] == true,
    );
  }

  Map<String, Object?> toJson() => {
        'id': id,
        'title': title,
        if (discreetTitle != null) 'discreetTitle': discreetTitle,
        'start': start,
        if (end != null) 'end': end,
        'allDay': allDay,
        if (description != null) 'description': description,
        if (answers.isNotEmpty) 'answers': [for (final a in answers) {'id': a.id, 'label': a.label}],
        'device': device,
      };

  /// When it starts, local time (an all-day event: local midnight of its day).
  DateTime get startsAt => allDay ? DateTime.parse('${start}T00:00:00') : DateTime.parse(start).toLocal();

  /// When it ends: its end, else 30 minutes after a timed start, else the end of the day.
  DateTime get endsAt {
    if (allDay) return end != null ? DateTime.parse('${end}T00:00:00') : startsAt.add(const Duration(days: 1));
    return end != null ? DateTime.parse(end!).toLocal() : startsAt.add(const Duration(minutes: 30));
  }

  /// Whether this event falls on [localDay] (local date).
  bool occursOn(DateTime localDay) {
    final dayStart = DateTime(localDay.year, localDay.month, localDay.day);
    final dayEnd = dayStart.add(const Duration(days: 1));
    final s = startsAt;
    if (allDay) {
      final e = endsAt;
      return s.isBefore(dayEnd) && e.isAfter(dayStart);
    }
    final e = end != null ? DateTime.parse(end!).toLocal() : s;
    if (!e.isAfter(s)) {
      return !s.isBefore(dayStart) && s.isBefore(dayEnd);
    }
    return s.isBefore(dayEnd) && e.isAfter(dayStart);
  }
}

/// Whether events also go to the phone's own calendar.
enum PhoneCalendarMode {
  /// Never.
  off,

  /// Only the events the character marked for this phone (`{ device: "phone" }`).
  marked,

  /// Every event the Calendar screen shows.
  all;

  static PhoneCalendarMode parse(Object? v) => values.firstWhere((m) => m.name == v, orElse: () => PhoneCalendarMode.marked);
}

/// An edit made here and sent to the pack, shown until the pack sends the week again.
class PendingEdit {
  const PendingEdit({required this.kind, this.id, required this.change, required this.localId});
  final CalendarEditKind kind;
  final String? id;
  final CalendarChange change;

  /// For a new override: the id it is shown under until the pack answers.
  final String localId;

  Map<String, Object?> toJson() => {'kind': kind.wire, if (id != null) 'id': id, 'change': change.toJson(), 'localId': localId};

  static PendingEdit? fromJson(Object? j) {
    if (j is! Map) return null;
    try {
      return PendingEdit(
        kind: CalendarEditKind.fromJson(j['kind']),
        id: j['id'] as String?,
        change: CalendarChange.fromJson(j['change']),
        localId: j['localId'] as String? ?? '',
      );
    } on Object {
      return null;
    }
  }
}

class CharacterCalendar {
  CharacterCalendar({required this.ref, required this.name, this.week, List<CalEvent>? events, this.mode = PhoneCalendarMode.marked, List<PendingEdit>? pending})
      : events = events ?? [],
        pending = pending ?? [];

  final String ref;
  String name;

  /// As the pack sent it, or null when it sent none.
  CalWeek? week;
  final List<CalEvent> events;
  PhoneCalendarMode mode;
  final List<PendingEdit> pending;

  /// The week with the pending edits applied.
  CalWeek? get shownWeek {
    final w = week;
    if (w == null) return null;
    if (pending.isEmpty) return w;
    final blocks = [...w.blocks];
    final overrides = [...w.overrides];
    for (final p in pending) {
      final c = p.change;
      if (p.kind == CalendarEditKind.block) {
        final i = blocks.indexWhere((b) => b.id == p.id);
        if (i < 0) continue;
        if (c.remove == true) {
          blocks.removeAt(i);
        } else {
          final b = blocks[i];
          final start = c.start == null ? b.start : parseHhmm(c.start, 'start');
          final end = c.end == null ? b.end : parseHhmm(c.end, 'end');
          if (end > start) blocks[i] = b.copyWith(day: c.day, start: start, end: end);
        }
      } else {
        final i = p.id == null ? -1 : overrides.indexWhere((o) => o.id == p.id);
        if (c.remove == true) {
          if (i >= 0) overrides.removeAt(i);
          continue;
        }
        final from = c.from == null ? null : DateTime.tryParse(c.from!);
        final until = c.until == null ? null : DateTime.tryParse(c.until!);
        if (i >= 0) {
          overrides[i] = overrides[i].copyWith(from: from, until: until, situation: c.situation, note: c.note, pending: true);
        } else if (p.id == null && from != null && until != null && c.situation != null) {
          overrides.add(WeekOverride(id: p.localId, from: from, until: until, situation: c.situation!, note: c.note, pending: true));
        }
      }
    }
    return CalWeek(blocks: blocks, overrides: overrides, situations: w.situations);
  }

  Map<String, Object?> toJson() => {
        'ref': ref,
        'name': name,
        'week': week?.toJson(),
        'events': [for (final e in events) e.toJson()],
        'mode': mode.name,
        'pending': [for (final p in pending) p.toJson()],
      };

  static CharacterCalendar? fromJson(Object? j) {
    if (j is! Map || j['ref'] is! String) return null;
    try {
      return CharacterCalendar(
        ref: j['ref'] as String,
        name: j['name'] as String? ?? j['ref'] as String,
        week: j['week'] == null ? null : CalWeek.fromJson(j['week']),
        events: [for (final e in (j['events'] as List? ?? const [])) CalEvent.fromJson(e)],
        mode: PhoneCalendarMode.parse(j['mode']),
        pending: [for (final p in (j['pending'] as List? ?? const [])) ?PendingEdit.fromJson(p)],
      );
    } on Object {
      return null;
    }
  }
}

void _sortEvents(List<CalEvent> events) => events.sort((a, b) => a.startsAt.compareTo(b.startsAt));

class CalendarModel extends ChangeNotifier {
  CalendarModel(this._store);
  final DocStore _store;
  final Map<String, CharacterCalendar> _calendars = {};
  int _localIds = 0;

  /// Characters with a calendar, by name.
  List<CharacterCalendar> get calendars => _calendars.values.toList()..sort((a, b) => a.name.toLowerCase().compareTo(b.name.toLowerCase()));
  CharacterCalendar? of(String ref) => _calendars[ref];

  Future<void> load() async {
    final j = await _store.read(_doc);
    _calendars.clear();
    if (j is Map && j['characters'] is List) {
      for (final c in j['characters'] as List) {
        final cal = CharacterCalendar.fromJson(c);
        if (cal != null) _calendars[cal.ref] = cal;
      }
    }
    notifyListeners();
  }

  Future<void> _save() async {
    await _store.write(_doc, {
      'characters': [for (final c in _calendars.values) c.toJson()],
    });
    notifyListeners();
  }

  Future<void> clear() async {
    _calendars.clear();
    await _store.delete(_doc);
    notifyListeners();
  }

  static String _ref(Map<String, Object?> args) {
    final ref = args['characterRef'];
    if (ref is! String || ref.length < 3 || ref.length > 200) _bad('characterRef must be "<pack>/<character>"');
    return ref;
  }

  static List<CalEvent> _events(Object? v) {
    if (v == null) return [];
    if (v is! List) _bad('events must be a list');
    return [for (final e in v) CalEvent.fromJson(e)];
  }

  /// `calendar.sync`: the full state of one character. Clears its pending edits: the week now is
  /// what the pack made of them.
  Future<String> sync(Map<String, Object?> args) async {
    final ref = _ref(args);
    final name = _str(args['name'], 'name', max: 200);
    final week = args['week'] == null ? null : CalWeek.fromJson(args['week']);
    final events = _events(args['events']);
    final old = _calendars[ref];
    final cal = CharacterCalendar(ref: ref, name: name, week: week, events: events, mode: old?.mode ?? PhoneCalendarMode.marked);
    _sortEvents(cal.events);
    _calendars[ref] = cal;
    await _save();
    return ref;
  }

  /// `calendar.upsert`: add or replace events.
  Future<String> upsert(Map<String, Object?> args) async {
    final ref = _ref(args);
    final events = _events(args['events']);
    final name = _optStr(args['name'], 'name', max: 200);
    final cal = _calendars.putIfAbsent(ref, () => CharacterCalendar(ref: ref, name: name ?? ref));
    if (name != null) cal.name = name;
    for (final e in events) {
      cal.events.removeWhere((x) => x.id == e.id || (x.id.startsWith('local-') && x.title == e.title && x.start == e.start));
      cal.events.add(e);
    }
    _sortEvents(cal.events);
    await _save();
    return ref;
  }

  /// `calendar.remove`: some events (`ids`), or the whole character (no `ids`).
  Future<String> remove(Map<String, Object?> args) async {
    final ref = _ref(args);
    final ids = args['ids'];
    if (ids == null) {
      _calendars.remove(ref);
    } else {
      if (ids is! List) _bad('ids must be a list');
      _calendars[ref]?.events.removeWhere((e) => ids.contains(e.id));
    }
    await _save();
    return ref;
  }

  /// `calendar.prune`: keep only these characters. Returns the ones dropped.
  Future<List<String>> prune(Map<String, Object?> args) async {
    final keep = args['keep'];
    if (keep is! List) _bad('keep must be a list of character refs');
    final gone = [for (final r in _calendars.keys) if (!keep.contains(r)) r];
    for (final r in gone) {
      _calendars.remove(r);
    }
    await _save();
    return gone;
  }

  Future<void> setMode(String ref, PhoneCalendarMode mode, {String? name}) async {
    final cal = _calendars.putIfAbsent(ref, () => CharacterCalendar(ref: ref, name: name ?? ref));
    cal.mode = mode;
    await _save();
  }

  /// Remember an edit that was sent, so the screen shows it until the pack answers.
  Future<void> addPending(String ref, CalendarEditEventData edit) async {
    final cal = _calendars[ref];
    if (cal == null) return;
    cal.pending.add(PendingEdit(kind: edit.kind, id: edit.id, change: edit.change, localId: 'pending-${++_localIds}-${cal.pending.length}'));
    await _save();
  }

  /// Optimistically applies a date/time event edit (`kind == CalendarEditKind.event`) locally
  /// while the desktop stores it and syncs the authoritative event back.
  Future<void> applyEventEdit(String ref, String name, CalendarEditEventData edit) async {
    final cal = _calendars.putIfAbsent(ref, () => CharacterCalendar(ref: ref, name: name));
    final c = edit.change;
    if (c.remove == true) {
      if (edit.id != null) cal.events.removeWhere((e) => e.id == edit.id);
      await _save();
      return;
    }
    if (edit.id != null) {
      final i = cal.events.indexWhere((e) => e.id == edit.id);
      if (i >= 0) {
        final prev = cal.events[i];
        cal.events[i] = CalEvent(
          id: prev.id,
          title: c.title ?? prev.title,
          discreetTitle: prev.discreetTitle,
          start: c.from ?? prev.start,
          end: c.until ?? prev.end,
          allDay: c.allDay ?? prev.allDay,
          description: c.description ?? c.note ?? prev.description,
          answers: prev.answers,
          device: prev.device,
        );
        _sortEvents(cal.events);
        await _save();
        return;
      }
    }
    if (c.from == null) return;
    cal.events.add(CalEvent(
      id: edit.id ?? 'local-${++_localIds}',
      title: c.title ?? 'Event',
      start: c.from!,
      end: c.until,
      allDay: c.allDay == true,
      description: c.description ?? c.note,
    ));
    _sortEvents(cal.events);
    await _save();
  }

  /// All events falling on [localDay], optionally scoped to one character.
  List<({String ref, String name, CalEvent event})> eventsOn(DateTime localDay, {String? characterRef}) {
    final out = <({String ref, String name, CalEvent event})>[];
    final list = characterRef != null
        ? [if (_calendars[characterRef] != null) _calendars[characterRef]!]
        : calendars;
    for (final cal in list) {
      for (final ev in cal.events) {
        if (ev.occursOn(localDay)) out.add((ref: cal.ref, name: cal.name, event: ev));
      }
    }
    out.sort((a, b) => a.event.startsAt.compareTo(b.event.startsAt));
    return out;
  }

  /// Local dates in [year]/[month] that have at least one event.
  Set<DateTime> eventDaysInMonth(int year, int month, {String? characterRef}) {
    final days = <DateTime>{};
    final total = DateTime(year, month + 1, 0).day;
    final list = characterRef != null
        ? [if (_calendars[characterRef] != null) _calendars[characterRef]!]
        : calendars;
    for (var d = 1; d <= total; d++) {
      final day = DateTime(year, month, d);
      for (final cal in list) {
        if (cal.events.any((e) => e.occursOn(day))) {
          days.add(day);
          break;
        }
      }
    }
    return days;
  }
}

// ---- Edits to events -----------------------------------------------------------------------

/// Snaps minutes to a grid (15 by default), within the day.
int snapMinutes(int m, {int step = 15}) => ((m / step).round() * step).clamp(0, minutesPerDay);

/// A block moved to [day] and [start] (it keeps its length), or resized to [end]: the
/// `calendar-edit` to send. Times snap to [step] minutes and stay within the day; a block keeps at
/// least [step] minutes. Null when nothing changed.
CalendarEditEventData? blockEdit(String ref, WeekBlock b, {int? day, int? start, int? end, int step = 15}) {
  final d = (day ?? b.day).clamp(0, 6);
  int s;
  int e;
  if (end != null) {
    s = b.start;
    e = snapMinutes(end, step: step);
    if (e - s < step) e = s + step;
    if (e > minutesPerDay) e = minutesPerDay;
  } else {
    final len = b.end - b.start;
    s = snapMinutes(start ?? b.start, step: step);
    if (s + len > minutesPerDay) s = minutesPerDay - len;
    e = s + len;
  }
  if (d == b.day && s == b.start && e == b.end) return null;
  return CalendarEditEventData(
    characterRef: ref,
    kind: CalendarEditKind.block,
    id: b.id,
    change: CalendarChange(day: d, start: formatHhmm(s), end: formatHhmm(e)),
  );
}

CalendarEditEventData blockRemoveEdit(String ref, WeekBlock b) =>
    CalendarEditEventData(characterRef: ref, kind: CalendarEditKind.block, id: b.id, change: const CalendarChange(remove: true));

/// A new one-off change ("someone's home tonight 18:00–23:00").
CalendarEditEventData overrideAddEdit(String ref, {required DateTime from, required DateTime until, required String situation, String? note}) {
  if (!until.isAfter(from)) throw ArgumentError('until must be after from');
  final n = note?.trim();
  return CalendarEditEventData(
    characterRef: ref,
    kind: CalendarEditKind.override,
    change: CalendarChange(
      from: from.toUtc().toIso8601String(),
      until: until.toUtc().toIso8601String(),
      situation: situation,
      note: n == null || n.isEmpty ? null : (n.length > 200 ? n.substring(0, 200) : n),
    ),
  );
}

CalendarEditEventData overrideRemoveEdit(String ref, String id) =>
    CalendarEditEventData(characterRef: ref, kind: CalendarEditKind.override, id: id, change: const CalendarChange(remove: true));

CalendarEditEventData eventAddEdit(
  String ref, {
  required String title,
  required String start,
  String? end,
  bool allDay = false,
  String? description,
}) {
  final t = title.trim();
  if (t.isEmpty) throw ArgumentError('title is required');
  final d = description?.trim();
  return CalendarEditEventData(
    characterRef: ref,
    kind: CalendarEditKind.event,
    change: CalendarChange(
      title: t.length > 200 ? t.substring(0, 200) : t,
      from: start,
      until: end,
      allDay: allDay,
      description: d == null || d.isEmpty ? null : (d.length > 2000 ? d.substring(0, 2000) : d),
    ),
  );
}

CalendarEditEventData eventUpdateEdit(
  String ref,
  String id, {
  required String title,
  required String start,
  String? end,
  bool allDay = false,
  String? description,
}) {
  final t = title.trim();
  if (t.isEmpty) throw ArgumentError('title is required');
  final d = description?.trim();
  return CalendarEditEventData(
    characterRef: ref,
    kind: CalendarEditKind.event,
    id: id,
    change: CalendarChange(
      title: t.length > 200 ? t.substring(0, 200) : t,
      from: start,
      until: end,
      allDay: allDay,
      description: d == null || d.isEmpty ? null : (d.length > 2000 ? d.substring(0, 2000) : d),
    ),
  );
}

CalendarEditEventData eventRemoveEdit(String ref, String id) =>
    CalendarEditEventData(characterRef: ref, kind: CalendarEditKind.event, id: id, change: const CalendarChange(remove: true));

CalendarAnswerEventData answerEvent(String ref, CalEvent e, CalAnswer a) => CalendarAnswerEventData(characterRef: ref, eventId: e.id, answerId: a.id);

/// The local midnight of the Sunday that starts [at]'s week (the grid's day 0).
DateTime weekStartOf(DateTime at) {
  final l = at.toLocal();
  return DateTime(l.year, l.month, l.day).subtract(Duration(days: l.weekday % 7));
}
