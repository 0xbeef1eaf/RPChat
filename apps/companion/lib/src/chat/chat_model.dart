/// The synced chats: characters (from welcome), sessions and messages (from sync.batch), live
/// streams (stream.delta) and messages typed here that the desktop has not synced back yet.
/// Persisted in the [DocStore] so the app opens offline.
library;

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/ids.dart';
import '../store/store.dart';

/// A message typed on the phone, until it shows up in a sync.
/// The user may not write in [t] now: locked (`sdk.chat.threads.lock`) and not open for an answer.
bool threadReadOnly(SessionThread t, DateTime now) {
  if (t.locked != true) return false;
  if (t.openUntil == null && t.openReplies == null) return true;
  final until = t.openUntil == null ? null : DateTime.tryParse(t.openUntil!);
  if (until != null && !now.isBefore(until)) return true;
  return t.openReplies != null && t.openReplies! <= 0;
}

/// The member of a group-chat thread's cast who said a message (`Message.as`), if it still has them.
CastMember? castMemberOf(SessionThread? t, String? as) {
  if (as == null || t?.cast == null) return null;
  for (final m in t!.cast!) {
    if (m.id == as) return m;
  }
  return null;
}

/// The name a group-chat message is shown under: its cast member's, else their id.
String? castSpeaker(SessionThread? t, String? as) => as == null ? null : (castMemberOf(t, as)?.name ?? as);

/// Why a send waiting in a thread that became read only will not go through.
const readOnlyRefusal = 'this chat is read only';

class PendingSend {
  PendingSend({required this.clientMessageId, required this.sessionId, required this.text, required this.createdAt, this.delivered = false, this.mediaKind, this.mediaPath, this.refused});

  final String clientMessageId;
  final String sessionId;
  final String text;
  final int createdAt;

  /// `voice` or `photo` for a `send.media`, with the file on this phone.
  final String? mediaKind;
  final String? mediaPath;

  /// The desktop acked the `send` frame.
  bool delivered;

  /// Why it will never arrive (its thread became read only). Shown on the bubble; a tap forgets it.
  String? refused;

  Map<String, Object?> toJson() => {
        'clientMessageId': clientMessageId,
        'sessionId': sessionId,
        'text': text,
        'createdAt': createdAt,
        'delivered': delivered,
        if (mediaKind != null) 'mediaKind': mediaKind,
        if (mediaPath != null) 'mediaPath': mediaPath,
        if (refused != null) 'refused': refused,
      };

  factory PendingSend.fromJson(Map<String, Object?> j) => PendingSend(
        clientMessageId: j['clientMessageId']! as String,
        sessionId: j['sessionId']! as String,
        text: j['text']! as String,
        createdAt: j['createdAt']! as int,
        delivered: j['delivered'] as bool? ?? false,
        mediaKind: j['mediaKind'] as String?,
        mediaPath: j['mediaPath'] as String?,
        refused: j['refused'] as String?,
      );
}

/// What a sync.batch changed.
class BatchResult {
  BatchResult(this.newMessages);

  /// Messages this phone had not seen before, in batch order.
  final List<Message> newMessages;
}

class ChatModel extends ChangeNotifier {
  ChatModel(this._store);

  final DocStore _store;

  List<Character> _characters = const [];
  final Map<String, Session> _sessions = {};
  final Map<String, List<Message>> _messages = {};
  final Map<String, String> _streams = {}; // messageId → text so far
  final Map<String, String> _streamSession = {}; // messageId → sessionId
  final Set<String> _typing = {}; // sessionIds with a running turn
  final Map<String, String> _typingAs = {}; // sessionId → the cast member writing there now
  final List<PendingSend> _pending = [];
  String? _cursor;
  String? _desktopName;

  /// A full sync has finished and dropped what the desktop no longer has. Phones from before
  /// the desktop announced every deleted session do one such sweep.
  bool _swept = false;

  /// The sessions a running full sync has seen; null when none runs.
  Set<String>? _sweep;

  static const _indexDoc = 'chat-index';
  static const _pendingDoc = 'pending-sends';
  static String _msgDoc(String sessionId) => 'msgs-${fileKey(sessionId)}';

  /// At most this many messages are kept per session on the phone.
  static const keepPerSession = 2000;

  List<Character> get characters => _characters;
  String? get cursor => _cursor;

  /// The cursor to sync from: null (everything, then a sweep) until one sweep has finished.
  String? get syncCursor => _swept ? _cursor : null;
  String? get desktopName => _desktopName;

  Character? character(String ref) {
    for (final c in _characters) {
      if (c.ref == ref) return c;
    }
    return null;
  }

  Session? session(String id) => _sessions[id];

  /// A character's main sessions, newest first. Its threads hang under one of these ([threadsOf]).
  List<Session> sessionsOf(String ref) =>
      _sessions.values.where((s) => s.characterRef == ref && s.parentId == null).toList()..sort((a, b) => b.updatedAt.compareTo(a.updatedAt));

  /// The threads (`sdk.chat.threads`) under a main session, oldest first. Archived ones are left
  /// out unless [archived] is true.
  List<Session> threadsOf(String sessionId, {bool archived = false}) => _sessions.values
      .where((s) => s.parentId == sessionId && s.thread != null && (archived || s.thread!.archived != true))
      .toList()
    ..sort((a, b) => a.createdAt.compareTo(b.createdAt));

  /// Every character the desktop sent, plus any that only appear through a session.
  List<String> get characterRefs {
    final refs = [for (final c in _characters) c.ref];
    for (final s in _sessions.values) {
      if (!refs.contains(s.characterRef)) refs.add(s.characterRef);
    }
    return refs;
  }

  List<Message> messages(String sessionId) => List.unmodifiable(_messages[sessionId] ?? const []);

  Message? message(String sessionId, String id) {
    for (final m in _messages[sessionId] ?? const <Message>[]) {
      if (m.id == id) return m;
    }
    return null;
  }

  /// Streams in progress for a session: messageId → text so far.
  Map<String, String> streams(String sessionId) =>
      {for (final e in _streams.entries) if (_streamSession[e.key] == sessionId) e.key: e.value};

  /// Whether the character is currently composing a reply in [sessionId].
  bool isTyping(String sessionId) => _typing.contains(sessionId);

  /// In a group-chat thread: the cast member writing now (their id), or null for the character.
  String? typingAs(String sessionId) => _typing.contains(sessionId) ? _typingAs[sessionId] : null;

  /// Whether any conversation or thread of [characterRef] is currently typing.
  bool isCharacterTyping(String characterRef) => _typing.any((id) => _sessions[id]?.characterRef == characterRef);

  List<PendingSend> get allPending => List.unmodifiable(_pending);

  List<PendingSend> pending(String sessionId) => _pending.where((p) => p.sessionId == sessionId).toList();

  Future<void> load() async {
    final idx = await _store.read(_indexDoc);
    if (idx is Map) {
      try {
        _characters = [for (final c in (idx['characters'] as List? ?? const [])) Character.fromJson(c)];
        for (final s in (idx['sessions'] as List? ?? const [])) {
          final session = Session.fromJson(s);
          _sessions[session.id] = session;
        }
        _cursor = idx['cursor'] as String?;
        _desktopName = idx['desktopName'] as String?;
        _swept = idx['swept'] == true;
      } on Object {
        _characters = const [];
        _sessions.clear();
        _cursor = null;
      }
    }
    for (final id in _sessions.keys) {
      final m = await _store.read(_msgDoc(id));
      if (m is List) {
        try {
          _messages[id] = [for (final e in m) Message.fromJson(e)];
        } on Object {
          _messages.remove(id);
        }
      }
    }
    final p = await _store.read(_pendingDoc);
    if (p is List) {
      _pending
        ..clear()
        ..addAll([for (final e in p) PendingSend.fromJson((e as Map).cast<String, Object?>())]);
    }
    notifyListeners();
  }

  Future<void> _saveIndex() => _store.write(_indexDoc, {
        'characters': [for (final c in _characters) c.toJson()],
        'sessions': [for (final s in _sessions.values) s.toJson()],
        'cursor': _cursor,
        'desktopName': _desktopName,
        'swept': _swept,
      });

  Future<void> _savePending() => _store.write(_pendingDoc, [for (final p in _pending) p.toJson()]);

  Future<void> applyWelcome(WelcomeFrame w) async {
    _characters = w.characters;
    _desktopName = w.name;
    await _saveIndex();
    notifyListeners();
  }

  /// Merges a batch. Returns the messages that are new to this phone.
  Future<BatchResult> applyBatch(SyncBatchFrame b) async {
    final touched = <String>{};
    final fresh = <Message>[];
    for (final s in b.sessions) {
      _sessions[s.id] = s;
      _sweep?.add(s.id);
    }
    _refuseReadOnly();
    // Sessions and threads deleted on the desktop go, with their messages.
    for (final id in b.removedSessionIds ?? const <String>[]) {
      _sessions.remove(id);
      _messages.remove(id);
      _typing.remove(id);
      _dropSessionStreams(id);
      _pending.removeWhere((p) => p.sessionId == id);
      await _store.delete(_msgDoc(id));
    }
    final removed = b.removedMessageIds?.toSet() ?? const <String>{};
    if (removed.isNotEmpty) {
      for (final e in _messages.entries) {
        final before = e.value.length;
        e.value.removeWhere((m) => removed.contains(m.id));
        if (e.value.length != before) touched.add(e.key);
      }
    }
    for (final m in b.messages) {
      final list = _messages.putIfAbsent(m.sessionId, () => []);
      final i = list.indexWhere((x) => x.id == m.id);
      if (i >= 0) {
        list[i] = m;
      } else {
        list.add(m);
        fresh.add(m);
      }
      touched.add(m.sessionId);
      if (_streams.remove(m.id) != null) _streamSession.remove(m.id);
      _resolvePending(m);
    }
    for (final id in touched) {
      final list = _messages[id]!..sort((a, b) => a.createdAt.compareTo(b.createdAt));
      if (list.length > keepPerSession) list.removeRange(0, list.length - keepPerSession);
      await _store.write(_msgDoc(id), [for (final m in list) m.toJson()]);
    }
    _cursor = b.cursor;
    await _saveIndex();
    await _savePending();
    notifyListeners();
    return BatchResult(fresh);
  }

  /// A full sync starts: note every session it brings.
  void beginSweep() => _sweep = {};

  /// The full sync has finished: every session it did not bring was deleted on the desktop.
  Future<void> finishSweep() async {
    final seen = _sweep;
    if (seen == null) return;
    _sweep = null;
    for (final id in [..._sessions.keys]) {
      if (seen.contains(id)) continue;
      _sessions.remove(id);
      _messages.remove(id);
      _typing.remove(id);
      _dropSessionStreams(id);
      _pending.removeWhere((p) => p.sessionId == id);
      await _store.delete(_msgDoc(id));
    }
    _swept = true;
    await _saveIndex();
    await _savePending();
    notifyListeners();
  }

  /// A synced user message that came from this phone's `send` carries its clientMessageId and
  /// replaces the pending copy.
  void _resolvePending(Message m) {
    final id = m.clientMessageId;
    if (id != null) _pending.removeWhere((p) => p.clientMessageId == id);
  }

  void applyDelta(StreamDeltaFrame d) {
    if (message(d.sessionId, d.messageId) != null) return;
    _streams[d.messageId] = (_streams[d.messageId] ?? '') + d.delta;
    _streamSession[d.messageId] = d.sessionId;
    notifyListeners();
  }

  /// Streams die with the connection; the next sync brings the finished message.
  void clearStreams() {
    if (_streams.isEmpty) return;
    _streams.clear();
    _streamSession.clear();
    notifyListeners();
  }

  void _dropSessionStreams(String sessionId) {
    final ids = [for (final e in _streamSession.entries) if (e.value == sessionId) e.key];
    for (final id in ids) {
      _streams.remove(id);
      _streamSession.remove(id);
    }
  }

  void applyTyping(TypingFrame f) {
    var changed = f.typing ? _typing.add(f.sessionId) : _typing.remove(f.sessionId);
    final as = f.typing ? f.as : null;
    if (_typingAs[f.sessionId] != as) {
      if (as == null) {
        _typingAs.remove(f.sessionId);
      } else {
        _typingAs[f.sessionId] = as;
      }
      changed = true;
    }
    if (changed) notifyListeners();
  }

  /// Typing state dies with the connection; active turns are re-sent on reconnect.
  void clearTyping() {
    if (_typing.isEmpty) return;
    _typing.clear();
    _typingAs.clear();
    notifyListeners();
  }

  /// Whether the user may not write in [sessionId] now (a read-only thread).
  bool readOnly(String sessionId, [DateTime? now]) {
    final t = _sessions[sessionId]?.thread;
    return t != null && threadReadOnly(t, now ?? DateTime.now());
  }

  /// Sends waiting in a thread that is read only now will never go through: mark them so.
  bool _refuseReadOnly() {
    var changed = false;
    for (final p in _pending) {
      if (p.refused == null && readOnly(p.sessionId)) {
        p.refused = readOnlyRefusal;
        changed = true;
      }
    }
    return changed;
  }

  Future<void> addPending(PendingSend p) async {
    _pending.add(p);
    await _savePending();
    notifyListeners();
  }

  /// Forgets a pending send that will never go out.
  Future<void> removePending(String clientMessageId) async {
    _pending.removeWhere((p) => p.clientMessageId == clientMessageId);
    await _savePending();
    notifyListeners();
  }

  /// The desktop acked these sends.
  Future<void> markDelivered(Iterable<String> clientMessageIds) async {
    final ids = clientMessageIds.toSet();
    var changed = false;
    for (final p in _pending) {
      if (!p.delivered && ids.contains(p.clientMessageId)) {
        p.delivered = true;
        changed = true;
      }
    }
    if (!changed) return;
    await _savePending();
    notifyListeners();
  }

  /// Forgets everything (unpairing).
  Future<void> clear() async {
    _characters = const [];
    _sessions.clear();
    _messages.clear();
    _streams.clear();
    _streamSession.clear();
    _typing.clear();
    _pending.clear();
    _cursor = null;
    _desktopName = null;
    _swept = false;
    _sweep = null;
    notifyListeners();
  }
}
