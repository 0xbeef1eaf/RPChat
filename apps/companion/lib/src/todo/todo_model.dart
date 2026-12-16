/// The characters' to-do lists on the phone (`sdk.todo`, spec §7.1). The desktop owns them and
/// sends them with the `todo` ability (`retain`, `sync`, `upsert`, `remove`); the phone shows
/// them, and the user's actions go back as the `todo-action` event. The phone also applies an
/// action to its own copy at once, so the screen does not wait for the desktop; the next sync
/// puts it right if the desktop refused it.
library;

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show TodoActionKind;

import '../store/store.dart';

const _doc = 'todo';

/// One exercise of an item.
class TodoStep {
  const TodoStep({required this.id, required this.title, this.sets, this.reps, this.restSec});
  final String id;
  final String title;
  final int? sets;
  final int? reps;

  /// Rest between sets, in seconds.
  final int? restSec;

  /// "4 × 10", "4 sets", "× 10" or "".
  String get volume {
    if (sets != null && reps != null) return '$sets × $reps';
    if (sets != null) return '$sets sets';
    if (reps != null) return '× $reps';
    return '';
  }

  factory TodoStep.fromJson(Map<String, Object?> j) => TodoStep(
        id: _str(j['id'], 'steps[].id'),
        title: _str(j['title'], 'steps[].title'),
        sets: _int(j['sets']),
        reps: _int(j['reps']),
        restSec: _int(j['restSec']),
      );

  Map<String, Object?> toJson() => {
        'id': id,
        'title': title,
        if (sets != null) 'sets': sets,
        if (reps != null) 'reps': reps,
        if (restSec != null) 'restSec': restSec,
      };
}

/// One open item, as the desktop sent it.
class TodoEntry {
  const TodoEntry({
    required this.characterRef,
    required this.id,
    required this.title,
    this.discreetTitle,
    this.notes,
    this.due,
    this.steps = const [],
    this.proof = false,
    this.proofLabel,
    this.checking = false,
    this.checkFailed,
    this.locked = false,
    this.snoozeMaxTimes,
    this.snoozeMinutes,
    this.snoozedTimes = 0,
    this.snoozedUntil,
    this.progressDone,
    this.progressOf,
  });

  final String characterRef;
  final String id;
  final String title;
  final String? discreetTitle;
  final String? notes;
  final DateTime? due;
  final List<TodoStep> steps;
  /// A tick is checked by the character first (its `verify`, on the server): it counts once that passes.
  final bool proof;

  /// What the check wants ("a photo of the plate"), when the character said.
  final String? proofLabel;

  /// Ticked, and being checked now: nothing can be done with it until that settles.
  final bool checking;

  /// Why the last check did not pass (it is open again).
  final String? checkFailed;
  final bool locked;
  final int? snoozeMaxTimes;
  final int? snoozeMinutes;
  final int snoozedTimes;
  final DateTime? snoozedUntil;

  /// A counted item ("3 / 10"): each tick counts one, the last one closes it.
  final int? progressDone;
  final int? progressOf;

  bool get counted => progressDone != null && progressOf != null;

  /// A tick only counts one: more are left after it.
  bool get tickCounts => counted && progressDone! + 1 < progressOf!;

  /// "3 / 10", for a counted item.
  String? get progressText => counted ? '$progressDone / $progressOf' : null;

  /// What the phone shows: the discreet title wherever it is set.
  String get shownTitle => discreetTitle ?? title;

  /// The same item with one more counted.
  TodoEntry countedOne() => TodoEntry(
        characterRef: characterRef,
        id: id,
        title: title,
        discreetTitle: discreetTitle,
        notes: notes,
        due: due,
        steps: steps,
        proof: proof,
        proofLabel: proofLabel,
        locked: locked,
        snoozeMaxTimes: snoozeMaxTimes,
        snoozeMinutes: snoozeMinutes,
        snoozedTimes: snoozedTimes,
        snoozedUntil: snoozedUntil,
        progressDone: (progressDone ?? 0) + 1,
        progressOf: progressOf,
      );

  /// The same item, ticked and waiting for its check.
  TodoEntry checkingNow() => TodoEntry(
        characterRef: characterRef,
        id: id,
        title: title,
        discreetTitle: discreetTitle,
        notes: notes,
        due: due,
        steps: steps,
        proof: proof,
        proofLabel: proofLabel,
        checking: true,
        locked: locked,
        snoozeMaxTimes: snoozeMaxTimes,
        snoozeMinutes: snoozeMinutes,
        snoozedTimes: snoozedTimes,
        snoozedUntil: snoozedUntil,
        progressDone: progressDone,
        progressOf: progressOf,
      );

  bool get canSnoozeAtAll => snoozeMaxTimes != null && snoozeMinutes != null;
  int get snoozesLeft => canSnoozeAtAll ? (snoozeMaxTimes! - snoozedTimes).clamp(0, snoozeMaxTimes!) : 0;
  bool get canSnooze => snoozesLeft > 0;

  /// Not while it is being checked.
  bool get canTickHere => !checking;

  /// When it should be done: the end of a snooze if later than the due time.
  DateTime? get dueAt {
    final s = snoozedUntil;
    final d = due;
    if (s != null && (d == null || s.isAfter(d))) return s;
    return d;
  }

  bool snoozedAt(DateTime now) => snoozedUntil != null && snoozedUntil!.isAfter(now);

  TodoEntry snoozed(DateTime now) {
    final from = snoozedAt(now) ? snoozedUntil! : now;
    return TodoEntry(
      characterRef: characterRef,
      id: id,
      title: title,
      discreetTitle: discreetTitle,
      notes: notes,
      due: due,
      steps: steps,
      proof: proof,
      proofLabel: proofLabel,
      checkFailed: checkFailed,
      locked: locked,
      snoozeMaxTimes: snoozeMaxTimes,
      snoozeMinutes: snoozeMinutes,
      snoozedTimes: snoozedTimes + 1,
      snoozedUntil: from.add(Duration(minutes: snoozeMinutes ?? 0)),
      progressDone: progressDone,
      progressOf: progressOf,
    );
  }

  /// Reads one item of a `sync` / `upsert` call. Throws [FormatException] on a bad one.
  factory TodoEntry.fromWire(String characterRef, Object? raw) {
    if (raw is! Map) throw const FormatException('each item must be an object');
    final j = raw.cast<String, Object?>();
    final snooze = j['snooze'];
    final steps = j['steps'];
    final progress = j['progress'];
    final proof = j['proof'];
    final of = progress is Map ? _int(progress['of']) : null;
    final done = progress is Map ? _int(progress['done']) : null;
    return TodoEntry(
      characterRef: characterRef,
      id: _str(j['id'], 'id'),
      title: _str(j['title'], 'title'),
      discreetTitle: _optStr(j['discreetTitle']),
      notes: _optStr(j['notes']),
      due: _time(j['due']),
      steps: steps is List ? [for (final s in steps) if (s is Map) TodoStep.fromJson(s.cast<String, Object?>())] : const [],
      proof: proof is Map,
      proofLabel: proof is Map ? _optStr(proof['label']) : null,
      checking: j['checking'] == true,
      checkFailed: _optStr(j['checkFailed']),
      locked: j['locked'] == true,
      snoozeMaxTimes: snooze is Map ? _int(snooze['maxTimes']) : null,
      snoozeMinutes: snooze is Map ? _int(snooze['minutes']) : null,
      snoozedTimes: _int(j['snoozedTimes']) ?? 0,
      snoozedUntil: _time(j['snoozedUntil']),
      progressDone: of != null && of > 0 && done != null && done >= 0 && done <= of ? done : null,
      progressOf: of != null && of > 0 && done != null && done >= 0 && done <= of ? of : null,
    );
  }

  Map<String, Object?> toWire() => {
        'id': id,
        'title': title,
        if (discreetTitle != null) 'discreetTitle': discreetTitle,
        if (notes != null) 'notes': notes,
        if (due != null) 'due': due!.toUtc().toIso8601String(),
        if (steps.isNotEmpty) 'steps': [for (final s in steps) s.toJson()],
        if (proof) 'proof': {if (proofLabel != null) 'label': proofLabel},
        if (checking) 'checking': true,
        if (checkFailed != null) 'checkFailed': checkFailed,
        'locked': locked,
        if (canSnoozeAtAll) 'snooze': {'maxTimes': snoozeMaxTimes, 'minutes': snoozeMinutes},
        'snoozedTimes': snoozedTimes,
        if (snoozedUntil != null) 'snoozedUntil': snoozedUntil!.toUtc().toIso8601String(),
        if (counted) 'progress': {'done': progressDone, 'of': progressOf},
      };
}

String _str(Object? v, String what) {
  if (v is! String || v.isEmpty) throw FormatException('$what must be a non-empty string');
  return v;
}

String? _optStr(Object? v) => v is String && v.isNotEmpty ? v : null;
int? _int(Object? v) => v is int ? v : (v is double && v == v.roundToDouble() ? v.toInt() : null);
DateTime? _time(Object? v) => v is String ? DateTime.tryParse(v) : null;

/// Why an action cannot be done on the phone, or null when it can.
String? refusal(TodoEntry e, TodoActionKind action) {
  switch (action) {
    case TodoActionKind.done:
      return e.canTickHere ? null : 'It’s being checked.';
    case TodoActionKind.snooze:
      if (e.checking) return 'It’s being checked.';
      if (!e.canSnoozeAtAll) return 'This one cannot be snoozed.';
      return e.canSnooze ? null : 'No snoozes left.';
    case TodoActionKind.decline:
      return e.checking ? 'It’s being checked.' : null;
    case TodoActionKind.open:
      return null;
  }
}

class TodoModel extends ChangeNotifier {
  TodoModel(this._store);
  final DocStore _store;

  final Map<String, List<TodoEntry>> _lists = {};

  /// Reminders already shown, by item and due time, so each shows once.
  final Set<String> _reminded = {};

  Future<void> load() async {
    final j = await _store.read(_doc);
    _lists.clear();
    _reminded.clear();
    if (j is Map) {
      final lists = j['lists'];
      if (lists is Map) {
        for (final MapEntry(:key, :value) in lists.entries) {
          if (key is! String || value is! List) continue;
          final items = <TodoEntry>[];
          for (final raw in value) {
            try {
              items.add(TodoEntry.fromWire(key, raw));
            } on FormatException {
              // Skip one that no longer reads.
            }
          }
          _lists[key] = items;
        }
      }
      final reminded = j['reminded'];
      if (reminded is List) _reminded.addAll(reminded.whereType<String>());
    }
    notifyListeners();
  }

  Future<void> _save() async {
    notifyListeners();
    await _store.write(_doc, {
      'lists': {for (final MapEntry(:key, :value) in _lists.entries) key: [for (final e in value) e.toWire()]},
      'reminded': _reminded.toList(),
    });
  }

  Future<void> clear() async {
    _lists.clear();
    _reminded.clear();
    await _save();
  }

  /// Characters with open items, in a stable order.
  List<String> get characterRefs => (_lists.keys.where((k) => _lists[k]!.isNotEmpty).toList())..sort();

  /// A character's open items: soonest due first, then the ones without a due time.
  List<TodoEntry> itemsOf(String characterRef) {
    final list = [...?_lists[characterRef]];
    list.sort((a, b) {
      final da = a.dueAt, db = b.dueAt;
      if (da == null && db == null) return 0;
      if (da == null) return 1;
      if (db == null) return -1;
      return da.compareTo(db);
    });
    return list;
  }

  int get openCount => _lists.values.fold(0, (n, l) => n + l.length);

  TodoEntry? find(String characterRef, String id) {
    for (final e in _lists[characterRef] ?? const <TodoEntry>[]) {
      if (e.id == id) return e;
    }
    return null;
  }

  // ---- what the desktop sends ----

  /// Drop every list not named.
  Future<void> retain(List<String> characterRefs) async {
    _lists.removeWhere((k, _) => !characterRefs.contains(k));
    await _save();
  }

  /// Replace one character's list.
  Future<void> sync(String characterRef, List<TodoEntry> items) async {
    _lists[characterRef] = [...items];
    await _save();
  }

  /// Add or replace items.
  Future<void> upsert(String characterRef, List<TodoEntry> items) async {
    final list = _lists.putIfAbsent(characterRef, () => []);
    for (final e in items) {
      final i = list.indexWhere((x) => x.id == e.id);
      if (i >= 0) {
        list[i] = e;
      } else {
        list.add(e);
      }
    }
    await _save();
  }

  Future<void> remove(String characterRef, List<String> ids) async {
    _lists[characterRef]?.removeWhere((e) => ids.contains(e.id));
    await _save();
  }

  // ---- what the user does ----

  /// Applies an action to the phone's copy (done and decline remove it; snooze pushes it back).
  /// Returns the refusal text instead when it is not allowed here.
  Future<String?> apply(String characterRef, String id, TodoActionKind action, DateTime now) async {
    final e = find(characterRef, id);
    if (e == null) return 'That item is gone.';
    final no = refusal(e, action);
    if (no != null) return no;
    switch (action) {
      case TodoActionKind.done when e.proof:
        // The character checks it first (on the server); the next sync says how that went.
        await upsert(characterRef, [e.checkingNow()]);
      case TodoActionKind.done when e.tickCounts:
        // A counted item with more to go: counted, still open.
        await upsert(characterRef, [e.countedOne()]);
      case TodoActionKind.done:
      case TodoActionKind.decline:
        await remove(characterRef, [id]);
      case TodoActionKind.snooze:
        await upsert(characterRef, [e.snoozed(now)]);
      case TodoActionKind.open:
        break;
    }
    return null;
  }

  /// Items whose due time (or snooze end) has come and that have not been reminded yet. Marks
  /// them reminded. Items more than a day overdue are not reminded (an old list on a new phone).
  Future<List<TodoEntry>> takeDueReminders(DateTime now) async {
    final out = <TodoEntry>[];
    for (final list in _lists.values) {
      for (final e in list) {
        final at = e.dueAt;
        if (at == null || at.isAfter(now) || now.difference(at) > const Duration(days: 1)) continue;
        final key = '${e.characterRef}|${e.id}|${at.toUtc().toIso8601String()}';
        if (_reminded.add(key)) out.add(e);
      }
    }
    if (out.isNotEmpty) {
      // Forget keys of items that are gone, so the set does not grow forever.
      final live = {for (final l in _lists.values) for (final e in l) '${e.characterRef}|${e.id}|'};
      _reminded.removeWhere((k) => !live.any(k.startsWith));
      await _save();
    }
    return out;
  }
}
