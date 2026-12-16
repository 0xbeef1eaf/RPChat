/// What the phone shows as notifications, as plain data, and the rules that produce it. The
/// platform side ([Notifier]) only turns these into Android notifications.
///
/// Spec §6.4: nothing is censored. A message notification carries the character's name, the
/// real text and the character's default avatar. Every notification is `VISIBILITY_PRIVATE`
/// with its content intact, so the phone's own lock-screen setting decides what shows.
library;

import 'dart:convert';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../chat/chat_model.dart' show castSpeaker;
import '../core/ids.dart';

/// Buttons a message notification carries. Android shows three actions and the third is Reply; a
/// message with more buttons has them all in the chat.
const messageNoticeActionsMax = 2;

/// The action id of a message notification's Reply (typed in the notification).
const replyActionId = 'rpchat.reply';

/// A new assistant message, shown while its conversation is not on screen.
class MessageNotice {
  const MessageNotice({
    required this.sessionId,
    required this.messageId,
    required this.title,
    required this.body,
    this.avatarPath,
    String? sender,
    this.actions = const [],
  }) : sender = sender ?? title;
  final String sessionId;
  final String messageId;

  /// The character's name, followed by the thread's title in a thread.
  final String title;

  /// The character's name alone: who the message is from.
  final String sender;

  /// The message text, as it is.
  final String body;

  /// The character's default avatar file, when cached.
  final String? avatarPath;

  /// The message's first buttons (up to [messageNoticeActionsMax]), tappable on the notification.
  /// A tap is the same `button` event as a tap in the chat, which has all of them. A Reply that
  /// takes text comes after them.
  final List<NoticeAction> actions;

  /// One notification per conversation: a newer message replaces the older one.
  int get notificationId => notificationIdFor('session:$sessionId');

  /// `session:<id>`, or with buttons `message:["<sessionId>","<messageId>"]`, so a button tap
  /// knows its message.
  String get payload => actions.isEmpty ? 'session:$sessionId' : 'message:${jsonEncode([sessionId, messageId])}';
}

class NoticeAction {
  const NoticeAction(this.id, this.label, {this.opensApp = false});
  final String id;
  final String label;

  /// The tap opens something in the app (a widget page): Android brings the app forward.
  final bool opensApp;
}

/// A notification the desktop asked for (`call` notifications.show).
class DesktopNotice {
  const DesktopNotice({required this.id, required this.title, required this.body, this.characterRef, this.actions = const [], this.avatarPath});
  final String id;
  final String title;
  final String body;
  final String? characterRef;
  final List<NoticeAction> actions;
  final String? avatarPath;

  int get notificationId => notificationIdFor('desktop:$id');
  String get payload => 'desktop:$id';

  DesktopNotice withAvatar(String? path) =>
      DesktopNotice(id: id, title: title, body: body, characterRef: characterRef, actions: actions, avatarPath: path);
}

/// A stable Android notification id (a positive 31-bit int) for a key.
int notificationIdFor(String key) => fnv1a32(key) & 0x7fffffff;

/// Android shows at most three action buttons.
const maxNoticeActions = 3;

class InvalidArgs implements Exception {
  InvalidArgs(this.message);
  final String message;
  @override
  String toString() => message;
}

String _str(Map<String, Object?> args, String key, {required int max, bool required = true, int min = 1}) {
  final v = args[key];
  if (v == null && !required) return '';
  if (v is! String) throw InvalidArgs('$key must be a string');
  if (v.length < min || v.length > max) throw InvalidArgs('$key must be $min to $max characters');
  return v;
}

final _actionId = RegExp(r'^[A-Za-z0-9_.:-]{1,48}$');

/// Reads `notifications.show` args: `{ id, title, body, characterRef, actions?: [{ id, label }] }`.
/// The desktop sends title ≤ 100, body ≤ 300 and labels ≤ 32 characters; the checks here are a
/// little looser so a desktop change in wording does not break the phone. Throws [InvalidArgs].
DesktopNotice parseShowArgs(Map<String, Object?> args) {
  final id = _str(args, 'id', max: 128);
  final title = _str(args, 'title', max: 200);
  final body = _str(args, 'body', max: 4000, min: 0, required: false);
  final ref = args['characterRef'];
  if (ref != null && (ref is! String || ref.length < 3 || ref.length > 200)) throw InvalidArgs('characterRef must be a character ref');
  final raw = args['actions'];
  final actions = <NoticeAction>[];
  if (raw != null) {
    if (raw is! List) throw InvalidArgs('actions must be a list');
    if (raw.length > maxNoticeActions) throw InvalidArgs('at most $maxNoticeActions actions');
    for (final a in raw) {
      if (a is! Map) throw InvalidArgs('each action is { id, label }');
      final aid = a['id'];
      final label = a['label'];
      if (aid is! String || !_actionId.hasMatch(aid)) throw InvalidArgs('action id must match ${_actionId.pattern}');
      if (label is! String || label.isEmpty || label.length > 40) throw InvalidArgs('action label must be 1 to 40 characters');
      if (actions.any((x) => x.id == aid)) throw InvalidArgs('action ids must be unique');
      actions.add(NoticeAction(aid, label));
    }
  }
  return DesktopNotice(id: id, title: title, body: body, characterRef: ref as String?, actions: actions);
}

/// Whether a newly synced message raises a notification, and with what.
///
/// Only assistant messages do, never on the first full sync (that would replay history), never
/// while that conversation is on screen with the app in front, and never in a thread the user
/// muted. In a thread, its title follows the character's name.
MessageNotice? noticeFor(
  Message m, {
  required String characterName,
  required String? visibleSessionId,
  required bool appInForeground,
  required bool initialSync,
  String? avatarPath,
  SessionThread? thread,
}) {
  if (initialSync) return null;
  if (thread?.muted == true) return null;
  if (m.role != MessageRole.assistant) return null;
  if (appInForeground && visibleSessionId == m.sessionId) return null;
  final body = m.content.trim().isNotEmpty ? m.content.trim() : attachmentsSummary(m.attachments);
  if (body.isEmpty) return null;
  // In a group chat, a member's message is from them: "Mika (the girls ♡)".
  final speaker = castSpeaker(thread, m.as);
  final title = speaker != null
      ? (thread == null ? speaker : '$speaker (${thread.title})')
      : (thread == null ? characterName : '$characterName · ${thread.title}');
  return MessageNotice(
    sessionId: m.sessionId,
    messageId: m.id,
    title: title,
    sender: speaker ?? characterName,
    body: body,
    avatarPath: avatarPath,
    actions: [
      for (final b in (m.buttons ?? const <MessageButton>[]).where((b) => b.id != replyActionId).take(messageNoticeActionsMax))
        NoticeAction(b.id, b.label, opensApp: b.open != null),
    ],
  );
}

/// A message's files in words, for a notification of a message that is only its files: "🎬 Video",
/// "📷 2 pictures", "🎬 Video · 📷 Picture". Empty without files.
String attachmentsSummary(List<MessageAttachment>? attachments) {
  final list = attachments ?? const <MessageAttachment>[];
  String part(AttachmentKind kind, String icon, String one, String many) {
    final n = list.where((a) => a.kind == kind).length;
    return n == 0 ? '' : (n == 1 ? '$icon $one' : '$icon $n $many');
  }

  return [
    part(AttachmentKind.video, '🎬', 'Video', 'videos'),
    part(AttachmentKind.image, '📷', 'Picture', 'pictures'),
    part(AttachmentKind.audio, '🎤', 'Voice note', 'sounds'),
  ].where((p) => p.isNotEmpty).join(' · ');
}

/// What a notification tap means.
sealed class NoticeTap {
  const NoticeTap();

  /// [input]: the text typed into a message notification's Reply.
  static NoticeTap? parse(String? payload, String? actionId, [String? input]) {
    if (payload == null) return null;
    if (payload.startsWith('session:') || payload.startsWith('message:')) {
      final String session;
      String? messageId;
      if (payload.startsWith('session:')) {
        session = payload.substring(8);
      } else {
        final ids = _messageIds(payload.substring(8));
        if (ids == null) return null;
        (session, messageId) = ids;
      }
      if (actionId == replyActionId) {
        final text = input?.trim() ?? '';
        return text.isEmpty ? OpenSession(session) : NoticeReply(session, text);
      }
      if (actionId == null || actionId.isEmpty || messageId == null) return OpenSession(session);
      return MessageButtonTap(session, messageId, actionId);
    }
    if (payload.startsWith('desktop:')) {
      final id = payload.substring(8);
      return (actionId == null || actionId.isEmpty) ? OpenDesktopNotice(id) : DesktopAction(id, actionId);
    }
    return null;
  }
}

(String, String)? _messageIds(String json) {
  try {
    final v = jsonDecode(json);
    if (v is List && v.length == 2 && v[0] is String && v[1] is String) return (v[0] as String, v[1] as String);
  } on FormatException {
    return null;
  }
  return null;
}

/// A button tapped on a message notification: the same `button` event as a tap in the chat.
class MessageButtonTap extends NoticeTap {
  const MessageButtonTap(this.sessionId, this.messageId, this.buttonId);
  final String sessionId;
  final String messageId;
  final String buttonId;

  EventData get event => ButtonEventData(messageId: messageId, buttonId: buttonId);
}

/// Text typed into a message notification's Reply: sent as a message in that conversation, as if
/// typed in the chat.
class NoticeReply extends NoticeTap {
  const NoticeReply(this.sessionId, this.text);
  final String sessionId;
  final String text;
}

class OpenSession extends NoticeTap {
  const OpenSession(this.sessionId);
  final String sessionId;
}

class OpenDesktopNotice extends NoticeTap {
  const OpenDesktopNotice(this.notificationId);
  final String notificationId;
}

class DesktopAction extends NoticeTap {
  const DesktopAction(this.notificationId, this.actionId);
  final String notificationId;
  final String actionId;

  EventData get event => NotifyActionEventData(notificationId: notificationId, actionId: actionId);
}

/// Shows notifications. The app uses [LocalNotifier]; tests use a fake.
abstract interface class Notifier {
  Future<void> init(void Function(NoticeTap tap) onTap);

  /// Android 13+: whether POST_NOTIFICATIONS is granted (always true before 13).
  Future<bool> permitted();

  /// Asks for POST_NOTIFICATIONS where needed. True when granted.
  Future<bool> requestPermission();

  Future<void> showMessage(MessageNotice n);
  Future<void> showDesktop(DesktopNotice n);
  Future<void> cancelSession(String sessionId);
  Future<void> cancelCharacter(String characterRef);

  /// The tap that launched the app, if it was launched from a notification.
  Future<NoticeTap?> launchTap();
}
