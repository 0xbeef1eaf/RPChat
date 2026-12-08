/// A combination-lock session in the style of chaster.app, kept on the phone.
///
/// The wearer has an ordinary resettable combination lock (a padlock or a key box). When a
/// session starts the phone makes up a random combination; the wearer sets it on the lock while
/// the app shows it, then the app clears their memory of it (`memory_clear.dart`). From then on
/// the combination lives only here, sealed in the encrypted documents, and is shown again when
/// the session can be opened, on a hygiene opening, or on an emergency release.
///
/// A character may be the keyholder: through the `lock` ability it adds and removes time,
/// freezes the timer, hides it from the wearer, allows hygiene openings, links to-do items as
/// tasks with a reward or a penalty, and releases the wearer. The wearer's hard limit
/// ([LockSession.maxEndsAt], from Settings) can never be passed, and the emergency release works
/// offline, at any time, without asking anyone.
library;

import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart'
    show EventData, LockChange, LockChangeReason, LockChangedEventData, LockProposalAnswer, LockProposalEventData, LockRequestEventData, LockRequestKind;

import '../store/store.dart';

const lockDoc = 'lock';

/// Limits shared by the model, the ability and the screen.
abstract final class LockLimits {
  static const minDigits = 3;
  static const maxDigits = 8;
  static const defaultDigits = 4;

  /// One call may move the end by at most a year.
  static const maxStepMs = 365 * 86400000;

  /// The wearer's hard limit (Settings): 1 hour to 90 days, a week by default.
  static const minHardMs = 3600000;
  static const maxHardMs = 90 * 86400000;
  static const defaultHardMs = 7 * 86400000;

  static const minSessionMs = 60000;
  static const minHygieneMs = 60000;
  static const maxHygieneMs = 7200000;
  static const minWithinMs = 60000;
  static const maxWithinMs = 86400000;
  static const defaultWithinMs = 3600000;
  static const maxTasks = 50;
  static const maxNote = 300;
}

/// The wearer's lock: a name and how many dials it has.
@immutable
class LockConfig {
  const LockConfig({required this.name, required this.digits});
  final String name;
  final int digits;

  Map<String, Object?> toJson() => {'name': name, 'digits': digits};

  static LockConfig? fromJson(Object? j) {
    if (j is! Map) return null;
    final name = j['name'];
    final digits = j['digits'];
    if (name is! String || digits is! int) return null;
    return LockConfig(name: name, digits: digits.clamp(LockLimits.minDigits, LockLimits.maxDigits));
  }
}

/// A random combination of [digits] digits (leading zeros kept), from a secure source.
String randomCombination(int digits, [Random? random]) {
  final r = random ?? Random.secure();
  return List.generate(digits, (_) => r.nextInt(10)).join();
}

enum LockPhase { locked, hygiene, waiting, unlockable }

/// A to-do item the keyholder linked to the session: its reward removes time when it is done,
/// its penalty adds time when the wearer declines it.
@immutable
class LockTask {
  const LockTask({required this.todoId, this.penaltyMs = 0, this.rewardMs = 0});
  final String todoId;
  final int penaltyMs;
  final int rewardMs;

  Map<String, Object?> toJson() => {'todoId': todoId, 'penaltyMs': penaltyMs, 'rewardMs': rewardMs};
  static LockTask fromJson(Map j) =>
      LockTask(todoId: j['todoId'] as String, penaltyMs: j['penaltyMs'] as int? ?? 0, rewardMs: j['rewardMs'] as int? ?? 0);
}

/// Settings a character chose for the lock (`sdk.lock.setSettings` / `sdk.lock.setInitialTime`):
/// optional initial duration or target unlock date & time, min/max duration, whether the timer is
/// hidden from the wearer, and whether they must wait for a keyholder.
@immutable
class LockPreset {
  const LockPreset({
    this.initialMs,
    this.unlockAt,
    required this.minMs,
    required this.maxMs,
    this.hidden = false,
    this.requireKeyholder = false,
  });

  /// Explicit initial duration in ms, if set (mutually exclusive with [unlockAt]).
  final int? initialMs;

  /// Specific unlock date & time in epoch ms: when the lock starts, duration is `unlockAt - startedAt`.
  final int? unlockAt;
  final int minMs;
  final int maxMs;
  final bool hidden;
  final bool requireKeyholder;

  Map<String, Object?> toJson() => {
        if (initialMs != null) 'initialMs': initialMs,
        if (unlockAt != null) 'unlockAt': unlockAt,
        'minMs': minMs,
        'maxMs': maxMs,
        'hidden': hidden,
        'requireKeyholder': requireKeyholder,
      };

  static LockPreset? fromJson(Object? j) {
    if (j is! Map) return null;
    final lo = j['minMs'];
    final hi = j['maxMs'];
    if (lo is! int || hi is! int) return null;
    final clampedLo = lo.clamp(LockLimits.minSessionMs, LockLimits.maxStepMs);
    final clampedHi = max(clampedLo, hi.clamp(LockLimits.minSessionMs, LockLimits.maxStepMs));
    final rawInitial = j['initialMs'];
    final rawUnlockAt = j['unlockAt'];
    return LockPreset(
      initialMs: rawInitial is int ? rawInitial.clamp(LockLimits.minSessionMs, LockLimits.maxStepMs) : null,
      unlockAt: rawUnlockAt is int ? rawUnlockAt : null,
      minMs: clampedLo,
      maxMs: clampedHi,
      hidden: j['hidden'] == true,
      requireKeyholder: j['requireKeyholder'] == true,
    );
  }

  /// Picks a session duration given [startAt] (epoch ms): [unlockAt] - startAt, else [initialMs],
  /// else random in [minMs, maxMs].
  int pickDurationMs({int? startAt, Random? random}) {
    if (unlockAt != null && startAt != null) {
      return (unlockAt! - startAt).clamp(LockLimits.minSessionMs, LockLimits.maxStepMs);
    }
    if (initialMs != null) return initialMs!;
    if (maxMs <= minMs) return minMs;
    final r = random ?? Random.secure();
    return minMs + (r.nextDouble() * (maxMs - minMs)).round();
  }

  @override
  bool operator ==(Object other) =>
      other is LockPreset &&
      other.initialMs == initialMs &&
      other.unlockAt == unlockAt &&
      other.minMs == minMs &&
      other.maxMs == maxMs &&
      other.hidden == hidden &&
      other.requireKeyholder == requireKeyholder;

  @override
  int get hashCode => Object.hash(initialMs, unlockAt, minMs, maxMs, hidden, requireKeyholder);
}

/// What a session is asked to be: from the wearer's own start, or a keyholder's proposal.
@immutable
class LockTerms {
  const LockTerms({
    this.keyholder,
    required this.durationMs,
    this.unlockAt,
    this.minMs,
    this.maxMs,
    this.hidden = false,
    this.requireKeyholder = false,
  });

  /// The keyholder character's ref, or null for the wearer's own timer.
  final String? keyholder;
  final int durationMs;

  /// Specific unlock date & time (epoch ms): when the lock starts, duration is calculated as
  /// `unlockAt - startedAt`.
  final int? unlockAt;

  /// Optional range when a random length was proposed (shown instead of the secret draw).
  final int? minMs;
  final int? maxMs;
  final bool hidden;

  /// At the end, wait for the keyholder to release (or for the hard limit).
  final bool requireKeyholder;

  Map<String, Object?> toJson() => {
        'keyholder': keyholder,
        'durationMs': durationMs,
        if (unlockAt != null) 'unlockAt': unlockAt,
        if (minMs != null) 'minMs': minMs,
        if (maxMs != null) 'maxMs': maxMs,
        'hidden': hidden,
        'requireKeyholder': requireKeyholder,
      };
  static LockTerms fromJson(Map j) => LockTerms(
        keyholder: j['keyholder'] as String?,
        durationMs: j['durationMs'] as int,
        unlockAt: j['unlockAt'] as int?,
        minMs: j['minMs'] as int?,
        maxMs: j['maxMs'] as int?,
        hidden: j['hidden'] as bool? ?? false,
        requireKeyholder: j['requireKeyholder'] as bool? ?? false,
      );
}

/// A keyholder's proposal, waiting for the wearer's answer.
@immutable
class LockProposal {
  const LockProposal({required this.id, required this.terms, this.message, required this.at});
  final String id;
  final LockTerms terms;
  final String? message;
  final int at;

  String get characterRef => terms.keyholder!;

  Map<String, Object?> toJson() => {'id': id, 'terms': terms.toJson(), 'message': message, 'at': at};
  static LockProposal fromJson(Map j) =>
      LockProposal(id: j['id'] as String, terms: LockTerms.fromJson(j['terms'] as Map), message: j['message'] as String?, at: j['at'] as int);
}

/// Setting a combination on the lock: the code the wearer is dialling in now, before it counts.
/// Kept in the document so a restart in the middle shows the same code again.
@immutable
class LockSetup {
  const LockSetup({required this.code, this.terms, this.proposalId});
  final String code;

  /// A new session's terms; null when re-locking after a hygiene opening.
  final LockTerms? terms;
  final String? proposalId;

  bool get relock => terms == null;

  Map<String, Object?> toJson() => {'code': code, 'terms': terms?.toJson(), 'proposalId': proposalId};
  static LockSetup fromJson(Map j) => LockSetup(
        code: j['code'] as String,
        terms: j['terms'] is Map ? LockTerms.fromJson(j['terms'] as Map) : null,
        proposalId: j['proposalId'] as String?,
      );
}

/// The combination shown after a session ended, until the wearer dismisses it.
@immutable
class LockReveal {
  const LockReveal({required this.code, required this.at, required this.reason});
  final String code;
  final int at;
  final LockChangeReason reason;

  Map<String, Object?> toJson() => {'code': code, 'at': at, 'reason': reason.wire};
  static LockReveal fromJson(Map j) =>
      LockReveal(code: j['code'] as String, at: j['at'] as int, reason: LockChangeReason.fromJson(j['reason']));
}

class LockSession {
  LockSession({
    required this.id,
    required this.keyholder,
    required this.code,
    required this.startedAt,
    int? initialDurationMs,
    required this.endsAt,
    required this.maxEndsAt,
    this.frozenAt,
    this.hidden = false,
    this.requireKeyholder = false,
    this.released = false,
    this.hygieneOpenedAt,
    this.hygieneRelockBy,
    this.hygieneAllowedUntil,
    this.hygieneDurationMs,
    this.lateReported = false,
    this.announced = false,
    List<LockTask>? tasks,
    this.addedMs = 0,
    this.removedMs = 0,
  })  : initialDurationMs = initialDurationMs ?? max(0, endsAt - startedAt),
        tasks = tasks ?? [];

  final String id;
  String? keyholder;
  String code;
  final int startedAt;

  /// Initial duration set on the lock (ms from [startedAt]).
  int initialDurationMs;

  /// The end, not counting a freeze in progress (see [effectiveEndsAt]).
  int endsAt;

  /// The wearer's hard limit: the session can be opened then, whatever the keyholder wants.
  final int maxEndsAt;
  int? frozenAt;
  bool hidden;
  bool requireKeyholder;

  /// The keyholder let the wearer go.
  bool released;
  int? hygieneOpenedAt;
  int? hygieneRelockBy;

  /// A hygiene opening the keyholder allowed and the wearer has not started yet.
  int? hygieneAllowedUntil;
  int? hygieneDurationMs;
  bool lateReported;

  /// `unlockable` has been reported (once per session).
  bool announced;
  final List<LockTask> tasks;
  int addedMs;
  int removedMs;

  bool get frozen => frozenAt != null;

  /// The end as it stands: a frozen timer does not run, so the end moves on with the clock.
  int effectiveEndsAt(int now) => min(maxEndsAt, frozenAt == null ? endsAt : endsAt + max(0, now - frozenAt!));

  LockPhase state(int now) {
    if (hygieneOpenedAt != null) return LockPhase.hygiene;
    if (released || now >= maxEndsAt) return LockPhase.unlockable;
    if (frozenAt == null && now >= endsAt) return requireKeyholder && keyholder != null ? LockPhase.waiting : LockPhase.unlockable;
    return LockPhase.locked;
  }

  /// Why it can be opened, once it can.
  LockChangeReason unlockReason(int now) {
    if (released) return LockChangeReason.keyholder;
    final timeUp = frozenAt == null && now >= endsAt && !(requireKeyholder && keyholder != null);
    return timeUp ? LockChangeReason.timeUp : LockChangeReason.maxReached;
  }

  bool hygieneAllowed(int now) => hygieneAllowedUntil != null && now < hygieneAllowedUntil! && hygieneOpenedAt == null;

  Map<String, Object?> toJson() => {
        'id': id,
        'keyholder': keyholder,
        'code': code,
        'startedAt': startedAt,
        'initialDurationMs': initialDurationMs,
        'endsAt': endsAt,
        'maxEndsAt': maxEndsAt,
        'frozenAt': frozenAt,
        'hidden': hidden,
        'requireKeyholder': requireKeyholder,
        'released': released,
        'hygieneOpenedAt': hygieneOpenedAt,
        'hygieneRelockBy': hygieneRelockBy,
        'hygieneAllowedUntil': hygieneAllowedUntil,
        'hygieneDurationMs': hygieneDurationMs,
        'lateReported': lateReported,
        'announced': announced,
        'tasks': [for (final t in tasks) t.toJson()],
        'addedMs': addedMs,
        'removedMs': removedMs,
      };

  static LockSession fromJson(Map j) => LockSession(
        id: j['id'] as String,
        keyholder: j['keyholder'] as String?,
        code: j['code'] as String,
        startedAt: j['startedAt'] as int,
        initialDurationMs: j['initialDurationMs'] as int?,
        endsAt: j['endsAt'] as int,
        maxEndsAt: j['maxEndsAt'] as int,
        frozenAt: j['frozenAt'] as int?,
        hidden: j['hidden'] as bool? ?? false,
        requireKeyholder: j['requireKeyholder'] as bool? ?? false,
        released: j['released'] as bool? ?? false,
        hygieneOpenedAt: j['hygieneOpenedAt'] as int?,
        hygieneRelockBy: j['hygieneRelockBy'] as int?,
        hygieneAllowedUntil: j['hygieneAllowedUntil'] as int?,
        hygieneDurationMs: j['hygieneDurationMs'] as int?,
        lateReported: j['lateReported'] as bool? ?? false,
        announced: j['announced'] as bool? ?? false,
        tasks: [for (final t in (j['tasks'] as List? ?? const [])) LockTask.fromJson(t as Map)],
        addedMs: j['addedMs'] as int? ?? 0,
        removedMs: j['removedMs'] as int? ?? 0,
      );

  /// What a character sees through `lock.status`: everything when it is allowed to control the
  /// session, only the state otherwise.
  Map<String, Object?> wireFor(String characterRef, int now, {bool? isController}) {
    final st = state(now);
    final mine = isController ?? (characterRef == keyholder);
    if (!mine) return {'id': id, 'mine': false, 'state': st.name};
    return {
      'id': id,
      'mine': true,
      'keyholder': keyholder,
      'state': st.name,
      'startedAt': startedAt,
      'initialDurationMs': initialDurationMs,
      'endsAt': effectiveEndsAt(now),
      'maxEndsAt': maxEndsAt,
      'frozen': frozen,
      'frozenAt': ?frozenAt,
      'hidden': hidden,
      'requireKeyholder': requireKeyholder,
      if (hygieneOpenedAt != null) 'hygiene': {'openedAt': hygieneOpenedAt, 'relockBy': hygieneRelockBy},
      if (hygieneAllowed(now)) 'hygieneAllowedUntil': hygieneAllowedUntil,
      'tasks': [for (final t in tasks) t.toJson()],
      'addedMs': addedMs,
      'removedMs': removedMs,
    };
  }
}

/// Why a keyholder's call was refused.
class LockRefusal implements Exception {
  const LockRefusal(this.reason, this.message);

  /// `no-lock`, `no-session`, `busy` or `not-keyholder`.
  final String reason;
  final String message;

  @override
  String toString() => 'LockRefusal($reason: $message)';
}

/// The lock, the session, a pending proposal and a combination being set, in one encrypted
/// document. Every change is saved before it is reported.
class LockModel extends ChangeNotifier {
  LockModel(this._docs, {required this.now, Random? random, this.newId}) : _random = random ?? Random.secure();

  final DocStore _docs;
  final int Function() now;
  final Random _random;
  /// Ids for sessions and proposals (tests); random otherwise.
  final String Function()? newId;

  /// Sends a reliable event to the desktop (queued while offline). Set by the core.
  Future<void> Function(EventData data)? sendEvent;

  /// The wearer's hard limit (Settings), read when a session starts.
  int Function() hardLimitMs = () => LockLimits.defaultHardMs;

  /// Called once when a session becomes openable (a notification).
  void Function(LockSession s, LockChangeReason reason)? onUnlockable;

  /// Whether [characterRef] is allowed to control an active lock session (set by the core from
  /// per-character lock settings). When null, only [LockSession.keyholder] may control it.
  bool Function(String characterRef)? canControl;

  /// Characters allowed to use the lock (set by the core). They receive `lock-changed` and
  /// `lock-request` events whenever the lock is active.
  Iterable<String> Function()? allowedCharacters;

  LockConfig? config;
  LockSession? session;
  LockProposal? proposal;
  LockSetup? setup;
  LockReveal? reveal;

  /// Lock settings chosen per character (`sdk.lock.setSettings`).
  final Map<String, LockPreset> characterSettings = {};

  bool get ready => config != null;

  bool hasControlFor(String characterRef) {
    final s = session;
    if (s == null) return false;
    if (s.keyholder == characterRef) return true;
    return canControl?.call(characterRef) ?? false;
  }

  Set<String> _recipients(LockSession s) => {
        if (s.keyholder != null) s.keyholder!,
        if (allowedCharacters != null) ...allowedCharacters!(),
      };

  String _id(String prefix) => newId?.call() ?? '$prefix${List.generate(12, (_) => _random.nextInt(36).toRadixString(36)).join()}';

  Future<void> load() async {
    final j = await _docs.read(lockDoc);
    if (j is! Map) return;
    config = LockConfig.fromJson(j['config']);
    session = j['session'] is Map ? LockSession.fromJson(j['session'] as Map) : null;
    proposal = j['proposal'] is Map ? LockProposal.fromJson(j['proposal'] as Map) : null;
    setup = j['setup'] is Map ? LockSetup.fromJson(j['setup'] as Map) : null;
    reveal = j['reveal'] is Map ? LockReveal.fromJson(j['reveal'] as Map) : null;
    characterSettings.clear();
    final rawSettings = j['characterSettings'];
    if (rawSettings is Map) {
      for (final e in rawSettings.entries) {
        if (e.key is String) {
          final preset = LockPreset.fromJson(e.value);
          if (preset != null) characterSettings[e.key as String] = preset;
        }
      }
    }
    notifyListeners();
  }

  Future<void> save() async {
    await _docs.write(lockDoc, {
      'config': config?.toJson(),
      'session': session?.toJson(),
      'proposal': proposal?.toJson(),
      'setup': setup?.toJson(),
      'reveal': reveal?.toJson(),
      'characterSettings': {for (final e in characterSettings.entries) e.key: e.value.toJson()},
    });
    notifyListeners();
  }

  Future<void> _event(EventData e) async {
    final send = sendEvent;
    if (send != null) await send(e);
  }

  Future<void> _changed(LockSession s, LockChange change, {LockChangeReason? reason, int? deltaMs, String? todoId, bool withEnd = false}) async {
    final refs = _recipients(s);
    if (refs.isEmpty) return;
    final end = withEnd ? s.effectiveEndsAt(now()) : null;
    for (final ref in refs) {
      await _event(LockChangedEventData(
        characterRef: ref,
        sessionId: s.id,
        change: change,
        reason: reason,
        deltaMs: deltaMs,
        endsAt: end,
        todoId: todoId,
      ));
    }
  }

  // ---- the wearer: the lock ---------------------------------------------------------------

  Future<void> configure(LockConfig c) async {
    if (session != null || setup != null) throw StateError('the lock cannot change during a session');
    config = LockConfig(name: c.name.trim().isEmpty ? 'Combination lock' : c.name.trim(), digits: c.digits.clamp(LockLimits.minDigits, LockLimits.maxDigits));
    await save();
  }

  Future<void> forgetLock() async {
    if (session != null || setup != null) throw StateError('the lock cannot change during a session');
    config = null;
    await save();
  }

  // ---- starting ----------------------------------------------------------------------------

  /// Starts setting a new combination for a session with [terms]: the code the wearer dials in
  /// now. The session starts with [confirmSet].
  Future<LockSetup> begin(LockTerms terms, {String? proposalId}) async {
    final c = config;
    if (c == null) throw const LockRefusal('no-lock', 'No combination lock is set up on the phone');
    if (session != null) throw const LockRefusal('busy', 'A lock session is already running');
    if (setup != null) return setup!;
    setup = LockSetup(code: randomCombination(c.digits, _random), terms: terms, proposalId: proposalId);
    await save();
    return setup!;
  }

  /// The wearer set the combination on the lock and closed it (after clearing their memory): the
  /// session starts, or a hygiene opening ends.
  Future<void> confirmSet() async {
    final st = setup;
    if (st == null) return;
    final t = now();
    final s = session;
    if (st.relock) {
      if (s == null) {
        setup = null;
        await save();
        return;
      }
      final late = s.hygieneRelockBy != null && t > s.hygieneRelockBy!;
      s
        ..code = st.code
        ..hygieneOpenedAt = null
        ..hygieneRelockBy = null
        ..hygieneDurationMs = null
        ..lateReported = false;
      setup = null;
      await save();
      await _changed(s, LockChange.hygieneClosed, reason: late ? LockChangeReason.late : LockChangeReason.wearer, withEnd: true);
      return;
    }
    final terms = st.terms!;
    final hard = hardLimitMs().clamp(LockLimits.minHardMs, LockLimits.maxHardMs);
    final rawDuration = terms.unlockAt != null ? (terms.unlockAt! - t) : terms.durationMs;
    final duration = rawDuration.clamp(LockLimits.minSessionMs, hard);
    final allowed = allowedCharacters?.call().toList() ?? const <String>[];
    final kh = terms.keyholder ?? (terms.requireKeyholder && allowed.isNotEmpty ? allowed.first : null);
    final created = LockSession(
      id: _id('ls-'),
      keyholder: kh,
      code: st.code,
      startedAt: t,
      initialDurationMs: duration,
      endsAt: t + duration,
      maxEndsAt: t + hard,
      hidden: terms.hidden,
      requireKeyholder: terms.requireKeyholder && kh != null,
    );
    session = created;
    setup = null;
    if (proposal?.id == st.proposalId) proposal = null;
    reveal = null;
    await save();
    await _changed(created, LockChange.started, withEnd: true);
  }

  /// The wearer backed out before the combination counted. The lock still has whatever was
  /// set on it before; for a re-lock, the old code still applies and the opening goes on.
  Future<void> cancelSetup() async {
    if (setup == null) return;
    setup = null;
    await save();
  }

  // ---- proposals ---------------------------------------------------------------------------

  Future<LockProposal> propose(String characterRef, LockTerms terms, {String? message}) async {
    if (config == null) throw const LockRefusal('no-lock', 'No combination lock is set up on the phone');
    if (session != null || setup != null) throw const LockRefusal('busy', 'A lock session is already running');
    if (proposal != null) throw const LockRefusal('busy', 'Another proposal is waiting for an answer');
    final p = LockProposal(
      id: _id('lp-'),
      terms: LockTerms(
        keyholder: characterRef,
        durationMs: terms.durationMs,
        unlockAt: terms.unlockAt,
        minMs: terms.minMs,
        maxMs: terms.maxMs,
        hidden: terms.hidden,
        requireKeyholder: terms.requireKeyholder,
      ),
      message: message,
      at: now(),
    );
    proposal = p;
    await save();
    return p;
  }

  /// Accepting starts setting the combination; the session begins once it is set.
  Future<LockSetup?> answerProposal(bool accept) async {
    final p = proposal;
    if (p == null) return null;
    if (!accept) {
      proposal = null;
      await save();
      await _event(LockProposalEventData(characterRef: p.characterRef, proposalId: p.id, answer: LockProposalAnswer.declined));
      return null;
    }
    final st = await begin(p.terms, proposalId: p.id);
    await _event(LockProposalEventData(characterRef: p.characterRef, proposalId: p.id, answer: LockProposalAnswer.accepted));
    return st;
  }

  // ---- the keyholder -----------------------------------------------------------------------

  LockSession _mine(String characterRef) {
    if (config == null) throw const LockRefusal('no-lock', 'No combination lock is set up on the phone');
    final s = session;
    if (s == null) throw const LockRefusal('no-session', 'No lock session is running');
    if (!hasControlFor(characterRef)) throw const LockRefusal('not-keyholder', 'This character is not allowed to control the lock');
    return s;
  }

  /// Stores a character's chosen lock settings (initial time or unlock date & time, min/max
  /// duration, hidden timer, wait for keyholder). Works whether or not a session is running;
  /// during an active session this character controls, [initialMs], [unlockAt], [hidden], and
  /// [requireKeyholder] also take effect immediately.
  Future<LockPreset> setSettings(
    String characterRef, {
    int? initialMs,
    int? unlockAt,
    int? minMs,
    int? maxMs,
    bool? hidden,
    bool? requireKeyholder,
  }) async {
    final prev = characterSettings[characterRef];
    var lo = minMs ?? prev?.minMs ?? (initialMs ?? maxMs ?? 3600000);
    var hi = maxMs ?? prev?.maxMs ?? (initialMs ?? minMs ?? 3600000);
    if (minMs != null && maxMs == null && lo > hi) hi = lo;
    if (maxMs != null && minMs == null && hi < lo) lo = hi;

    int? nextInitial;
    int? nextUnlockAt;
    if (unlockAt != null) {
      nextUnlockAt = unlockAt;
      nextInitial = null;
    } else if (initialMs != null) {
      nextInitial = initialMs.clamp(LockLimits.minSessionMs, LockLimits.maxStepMs);
      nextUnlockAt = null;
      if (minMs == null && lo > nextInitial) lo = nextInitial;
      if (maxMs == null && hi < nextInitial) hi = nextInitial;
    } else if (minMs != null || maxMs != null) {
      nextUnlockAt = null;
      final kept = prev?.initialMs;
      nextInitial = kept != null && kept >= lo && kept <= hi ? kept : null;
    } else {
      nextInitial = prev?.initialMs;
      nextUnlockAt = prev?.unlockAt;
    }

    lo = lo.clamp(LockLimits.minSessionMs, LockLimits.maxStepMs);
    hi = max(lo, hi.clamp(LockLimits.minSessionMs, LockLimits.maxStepMs));
    final next = LockPreset(
      initialMs: nextInitial,
      unlockAt: nextUnlockAt,
      minMs: lo,
      maxMs: hi,
      hidden: hidden ?? prev?.hidden ?? false,
      requireKeyholder: requireKeyholder ?? prev?.requireKeyholder ?? false,
    );
    characterSettings[characterRef] = next;

    final s = session;
    LockChange? hiddenChange;
    int? timeDelta;
    var checkTick = false;
    if (s != null && hasControlFor(characterRef)) {
      if (initialMs != null || unlockAt != null) {
        final t = now();
        final frozenDelta = s.frozenAt == null ? 0 : max(0, t - s.frozenAt!);
        final oldEffective = s.effectiveEndsAt(t);
        final desiredEnd = unlockAt ?? (s.startedAt + nextInitial!);
        final target = min(s.maxEndsAt, max(t, desiredEnd));
        s.initialDurationMs = max(0, target - s.startedAt);
        s.endsAt = target - frozenDelta;
        timeDelta = target - oldEffective;
        checkTick = true;
      }
      if (hidden != null && s.hidden != hidden) {
        s.hidden = hidden;
        hiddenChange = hidden ? LockChange.hidden : LockChange.shown;
      }
      if (requireKeyholder != null && s.requireKeyholder != requireKeyholder) {
        if (requireKeyholder && s.keyholder == null) s.keyholder = characterRef;
        s.requireKeyholder = requireKeyholder;
        checkTick = true;
      }
    }
    await save();
    if (s != null && timeDelta != null && timeDelta != 0) {
      await _changed(s, LockChange.time, reason: LockChangeReason.keyholder, deltaMs: timeDelta, withEnd: true);
    }
    if (s != null && hiddenChange != null) {
      await _changed(s, hiddenChange, reason: LockChangeReason.keyholder);
    }
    if (checkTick) await tick();
    return next;
  }

  /// Sets the initial time on the lock: either [ms] (a duration) or [unlockAt] (a target date &
  /// time in epoch ms, which calculates the duration from when the lock starts). Returns the
  /// updated settings and whether the wearer's hard limit cut the requested time short.
  Future<({LockPreset settings, bool clamped})> setInitialTime(String characterRef, {int? ms, int? unlockAt}) async {
    assert((ms != null) != (unlockAt != null), 'pass ms or unlockAt');
    final s = session;
    final t = now();
    final bool clamped;
    if (s != null && hasControlFor(characterRef)) {
      final desiredEnd = unlockAt ?? (s.startedAt + ms!);
      clamped = desiredEnd > s.maxEndsAt;
    } else {
      final hard = hardLimitMs().clamp(LockLimits.minHardMs, LockLimits.maxHardMs);
      final desiredDuration = unlockAt != null ? (unlockAt - t) : ms!;
      clamped = desiredDuration > hard;
    }
    final preset = await setSettings(characterRef, initialMs: ms, unlockAt: unlockAt);
    return (settings: preset, clamped: clamped);
  }

  /// Adds time; returns whether the hard limit cut it short.
  Future<bool> addTime(String characterRef, int ms, {LockChangeReason reason = LockChangeReason.keyholder, String? todoId}) async {
    final s = _mine(characterRef);
    final clamped = _add(s, ms);
    await save();
    await _changed(s, todoId != null ? LockChange.task : LockChange.time, reason: reason, deltaMs: clamped.$1, todoId: todoId, withEnd: true);
    return clamped.$2;
  }

  (int, bool) _add(LockSession s, int ms) {
    // The end may not pass the hard limit, counting a freeze in progress.
    final t = now();
    final room = s.maxEndsAt - s.effectiveEndsAt(t);
    final step = min(ms, max(0, room));
    s.endsAt += step;
    s.addedMs += step;
    return (step, step < ms);
  }

  Future<void> removeTime(String characterRef, int ms, {LockChangeReason reason = LockChangeReason.keyholder, String? todoId}) async {
    final s = _mine(characterRef);
    final step = _remove(s, ms);
    await save();
    await _changed(s, todoId != null ? LockChange.task : LockChange.time, reason: reason, deltaMs: -step, todoId: todoId, withEnd: true);
    await tick();
  }

  int _remove(LockSession s, int ms) {
    final t = now();
    final step = min(ms, max(0, s.effectiveEndsAt(t) - t));
    s.endsAt -= step;
    s.removedMs += step;
    return step;
  }

  Future<void> freeze(String characterRef) async {
    final s = _mine(characterRef);
    if (s.frozen) return;
    s.frozenAt = now();
    await save();
    await _changed(s, LockChange.frozen, reason: LockChangeReason.keyholder);
  }

  Future<void> unfreeze(String characterRef) async {
    final s = _mine(characterRef);
    if (!s.frozen) return;
    final t = now();
    s.endsAt = s.effectiveEndsAt(t);
    s.frozenAt = null;
    await save();
    await _changed(s, LockChange.unfrozen, reason: LockChangeReason.keyholder, withEnd: true);
    await tick();
  }

  Future<void> setHidden(String characterRef, bool hidden) async {
    final s = _mine(characterRef);
    if (s.hidden == hidden) return;
    s.hidden = hidden;
    await save();
    await _changed(s, hidden ? LockChange.hidden : LockChange.shown, reason: LockChangeReason.keyholder);
  }

  Future<void> release(String characterRef) async {
    final s = _mine(characterRef);
    if (s.released) return;
    s.released = true;
    await save();
    await tick();
  }

  Future<void> allowHygiene(String characterRef, int durationMs, int withinMs) async {
    final s = _mine(characterRef);
    s
      ..hygieneAllowedUntil = now() + withinMs
      ..hygieneDurationMs = durationMs;
    await save();
  }

  Future<void> linkTask(String characterRef, LockTask task) async {
    final s = _mine(characterRef);
    s.tasks.removeWhere((t) => t.todoId == task.todoId);
    if (s.tasks.length >= LockLimits.maxTasks) throw const LockRefusal('busy', 'Too many linked tasks');
    s.tasks.add(task);
    await save();
  }

  /// The wearer acted on a to-do item of [characterRef] (on this phone): a linked task gives its
  /// reward when done and its penalty when declined, even offline.
  Future<void> todoActed(String characterRef, String todoId, {required bool done}) async {
    final s = session;
    if (s == null || !hasControlFor(characterRef)) return;
    final i = s.tasks.indexWhere((t) => t.todoId == todoId);
    if (i < 0) return;
    final task = s.tasks.removeAt(i);
    if (done && task.rewardMs > 0) {
      final step = _remove(s, task.rewardMs);
      await save();
      await _changed(s, LockChange.task, reason: LockChangeReason.taskDone, deltaMs: -step, todoId: todoId, withEnd: true);
    } else if (!done && task.penaltyMs > 0) {
      final (step, _) = _add(s, task.penaltyMs);
      await save();
      await _changed(s, LockChange.task, reason: LockChangeReason.taskDeclined, deltaMs: step, todoId: todoId, withEnd: true);
    } else {
      await save();
      await _changed(s, LockChange.task, reason: done ? LockChangeReason.taskDone : LockChangeReason.taskDeclined, deltaMs: 0, todoId: todoId);
    }
    await tick();
  }

  // ---- the wearer: during a session --------------------------------------------------------

  Future<void> request(LockRequestKind kind, {String? note}) async {
    final s = session;
    if (s == null) return;
    final refs = _recipients(s);
    if (refs.isEmpty) return;
    final text = note?.trim();
    final clipped = text == null || text.isEmpty ? null : text.substring(0, min(text.length, LockLimits.maxNote));
    for (final ref in refs) {
      await _event(LockRequestEventData(
        characterRef: ref,
        sessionId: s.id,
        kind: kind,
        note: clipped,
      ));
    }
  }

  /// Starts an allowed hygiene opening: returns the combination to open with.
  Future<String> openForHygiene() async {
    final s = session;
    final t = now();
    if (s == null || !s.hygieneAllowed(t)) throw StateError('no hygiene opening is allowed now');
    s
      ..hygieneOpenedAt = t
      ..hygieneRelockBy = t + (s.hygieneDurationMs ?? 15 * 60000)
      ..hygieneAllowedUntil = null
      ..lateReported = false;
    await save();
    await _changed(s, LockChange.hygieneOpened, reason: LockChangeReason.wearer);
    return s.code;
  }

  /// Re-locking after a hygiene opening: a new combination to set.
  Future<LockSetup> beginRelock() async {
    final s = session;
    final c = config;
    if (s == null || c == null || s.hygieneOpenedAt == null) throw StateError('not open for hygiene');
    if (setup != null) return setup!;
    var code = randomCombination(c.digits, _random);
    while (code == s.code && c.digits > 1) {
      code = randomCombination(c.digits, _random);
    }
    setup = LockSetup(code: code);
    await save();
    return setup!;
  }

  /// Ends the session the normal way: it is openable now. Returns the combination.
  Future<String> openAndEnd() async {
    final s = session;
    final t = now();
    if (s == null || s.state(t) != LockPhase.unlockable) throw StateError('the lock cannot be opened yet');
    return _end(s, s.unlockReason(t));
  }

  /// The emergency release: works at any time, offline, without the keyholder. Returns the
  /// combination (or the one being set, if a re-lock was in progress).
  Future<String> emergencyRelease() async {
    final s = session;
    if (s == null) {
      final st = setup;
      if (st == null) throw StateError('no session');
      setup = null;
      reveal = LockReveal(code: st.code, at: now(), reason: LockChangeReason.emergency);
      await save();
      return st.code;
    }
    return _end(s, LockChangeReason.emergency);
  }

  Future<String> _end(LockSession s, LockChangeReason reason) async {
    // A re-lock in progress may already be on the lock: show both.
    final pending = setup?.relock == true ? setup!.code : null;
    final code = pending == null ? s.code : '${s.code} or $pending';
    session = null;
    setup = null;
    reveal = LockReveal(code: code, at: now(), reason: reason);
    await save();
    await _changed(s, LockChange.ended, reason: reason);
    return code;
  }

  Future<void> dismissReveal() async {
    reveal = null;
    await save();
  }

  /// Unpaired from the desktop: the session goes on as the wearer's own timer (nothing is lost),
  /// with no keyholder to wait for; a proposal is dropped.
  Future<void> unpaired() async {
    final s = session;
    if (s != null) {
      s
        ..keyholder = null
        ..requireKeyholder = false
        ..hygieneAllowedUntil = null
        ..tasks.clear();
    }
    if (setup?.proposalId != null) setup = LockSetup(code: setup!.code, terms: LockTerms(durationMs: setup!.terms!.durationMs, hidden: setup!.terms!.hidden));
    proposal = null;
    await save();
  }

  /// Time-based changes: the session became openable, or a hygiene opening ran late. Called
  /// every few seconds by the core, and after each change.
  Future<void> tick() async {
    final s = session;
    if (s == null) return;
    final t = now();
    final st = s.state(t);
    if (st == LockPhase.unlockable && !s.announced) {
      s.announced = true;
      final reason = s.unlockReason(t);
      await save();
      onUnlockable?.call(s, reason);
      await _changed(s, LockChange.unlockable, reason: reason);
    } else if (st == LockPhase.hygiene && !s.lateReported && s.hygieneRelockBy != null && t > s.hygieneRelockBy!) {
      s.lateReported = true;
      await save();
      await _changed(s, LockChange.hygieneLate, reason: LockChangeReason.late);
    }
  }

  /// `lock.status` for [characterRef].
  Map<String, Object?> statusFor(String characterRef) {
    final t = now();
    final c = config;
    final p = proposal;
    final preset = characterSettings[characterRef];
    return {
      'ready': c != null,
      if (c != null) 'lock': {'name': c.name, 'digits': c.digits},
      'session': session?.wireFor(characterRef, t, isController: hasControlFor(characterRef)),
      if (p != null) 'proposal': {'id': p.id, 'characterRef': p.characterRef, 'mine': p.characterRef == characterRef},
      if (preset != null) 'settings': preset.toJson(),
    };
  }

  Future<void> clearAll() async {
    config = null;
    session = null;
    proposal = null;
    setup = null;
    reveal = null;
    characterSettings.clear();
    await _docs.delete(lockDoc);
    notifyListeners();
  }
}
