import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math' as math;

import 'package:flutter/services.dart';
import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../chat/chat_model.dart';
import '../media/media.dart';
import 'attachments.dart';
import 'calendar_screen.dart';
import 'character_settings_screen.dart';
import 'common.dart';
import 'media_screen.dart';
import 'lock_screen.dart';
import 'todo_screen.dart';

/// The longest message: `send.text` allows 32000 characters, and the whole frame must fit in
/// 65519 bytes of UTF-8, so the byte size is checked too.
const maxSendChars = 32000;
const maxSendBytes = 60000;

bool sendable(String text) {
  final t = text.trim();
  return t.isNotEmpty && t.length <= maxSendChars && utf8.encode(t).length <= maxSendBytes;
}

/// A voice message or photo named on the first line of a message (`[voice: companion/…]`).
class MediaRef {
  const MediaRef(this.kind, this.path, this.rest);
  final String kind;
  final String path;

  /// The rest of the message: the transcript or the caption.
  final String rest;

  static final _pattern = RegExp(r'^\[(voice|photo): ([^\]\n]+)\]\n?');

  static MediaRef? parse(String content) {
    final m = _pattern.firstMatch(content);
    if (m == null) return null;
    return MediaRef(m.group(1)!, m.group(2)!, content.substring(m.end).trim());
  }
}

/// Voice messages shorter than this are dropped (a tap, not a message).
const minVoiceDuration = Duration(milliseconds: 800);

class ConversationScreen extends StatefulWidget {
  const ConversationScreen({super.key, required this.sessionId});
  final String sessionId;

  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> with WidgetsBindingObserver {
  final _text = TextEditingController();
  final _composerFocus = FocusNode();
  late final _core = CompanionScope.of(context);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  /// Back in front: the message box takes the focus with the keyboard up, so typing can start
  /// without tapping it first. Only while this chat is the screen on top and nothing is recording.
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed || !mounted || _recordingPath != null) return;
    if (!(ModalRoute.of(context)?.isCurrent ?? false)) return;
    if (_composerFocus.hasFocus) {
      // Android closed the keyboard when the app left; focus alone does not bring it back.
      unawaited(SystemChannels.textInput.invokeMethod<void>('TextInput.show'));
    } else {
      _composerFocus.requestFocus();
    }
  }

  // Hold-to-record.
  String? _recordingPath;
  DateTime? _recordingSince;
  bool _cancelRecording = false;
  Timer? _recordTick;

  /// Re-draws when a locked thread's opening for an answer runs out.
  Timer? _openingEnds;
  String? _openingUntil;

  void _watchOpening(SessionThread? t) {
    final until = t?.locked == true ? t?.openUntil : null;
    if (until == _openingUntil) return;
    _openingUntil = until;
    _openingEnds?.cancel();
    final at = until == null ? null : DateTime.tryParse(until);
    if (at == null) return;
    final wait = at.difference(DateTime.now());
    if (wait.isNegative) return;
    _openingEnds = Timer(wait + const Duration(milliseconds: 200), () {
      if (mounted) setState(() {});
    });
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _core.setVisibleChat(widget.sessionId);
  }

  @override
  void dispose() {
    _openingEnds?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    if (_core.presence.visibleSession == widget.sessionId) {
      _core.setVisibleChat(null);
    }
    _composerFocus.dispose();
    _text.dispose();
    _recordTick?.cancel();
    if (_recordingPath != null) unawaited(_core.voiceRecorder?.cancel());
    super.dispose();
  }

  Future<void> _takePhoto() async {
    final messenger = ScaffoldMessenger.of(context);
    try {
      await _core.sendPhoto(widget.sessionId);
    } on Object catch (e) {
      messenger.showSnackBar(SnackBar(content: Text('The photo failed: $e')));
    }
  }

  Future<void> _startRecording() async {
    final rec = _core.voiceRecorder;
    final messenger = ScaffoldMessenger.of(context);
    if (rec == null || _recordingPath != null) return;
    if (!await rec.permitted()) {
      messenger.showSnackBar(const SnackBar(content: Text('Allow the microphone for Companion to send voice messages.')));
      return;
    }
    final path = await _core.newMediaPath('m4a');
    try {
      await rec.start(path);
    } on Object catch (e) {
      messenger.showSnackBar(SnackBar(content: Text('Recording failed: $e')));
      return;
    }
    if (!mounted) return;
    setState(() {
      _recordingPath = path;
      _recordingSince = DateTime.now();
      _cancelRecording = false;
    });
    _recordTick = Timer.periodic(const Duration(milliseconds: 250), (_) {
      if (!mounted) return;
      if (DateTime.now().difference(_recordingSince!) >= maxVoiceDuration) unawaited(_stopRecording());
      setState(() {});
    });
  }

  Future<void> _stopRecording() async {
    final rec = _core.voiceRecorder;
    final since = _recordingSince;
    if (rec == null || _recordingPath == null || since == null) return;
    _recordTick?.cancel();
    final cancel = _cancelRecording;
    final duration = DateTime.now().difference(since);
    setState(() {
      _recordingPath = null;
      _recordingSince = null;
    });
    if (cancel || duration < minVoiceDuration) {
      await rec.cancel();
      return;
    }
    final file = await rec.stop();
    if (file == null) return;
    await _core.sendVoice(widget.sessionId, file, durationMs: duration.inMilliseconds);
  }

  Future<void> _send() async {
    final t = _text.text;
    if (!sendable(t)) return;
    _text.clear();
    setState(() {});
    await _core.sendText(widget.sessionId, t);
  }

  @override
  Widget build(BuildContext context) {
    final chat = _core.chat;
    return ListenableBuilder(
      listenable: Listenable.merge([chat, _core, _core.todo, _core.lock]),
      builder: (context, _) {
        final session = chat.session(widget.sessionId);
        final ref = session?.characterRef;
        final character = ref == null ? 'Conversation' : (chat.character(ref)?.name ?? ref);
        // In a thread, its title follows the character's name.
        final thread = session?.thread;
        _watchOpening(thread);
        final name = thread == null ? character : '$character · ${thread.icon == null ? '' : '${thread.icon} '}${thread.title}';
        final openTodos = ref == null ? 0 : _core.todo.itemsOf(ref).length;
        final pendingProposal = ref != null && _core.lock.proposal?.characterRef == ref ? _core.lock.proposal : null;
        final streams = chat.streams(widget.sessionId);
        final typing = chat.isTyping(widget.sessionId);
        // In a group chat: who of the cast is writing now (null: the character).
        final typingAs = chat.typingAs(widget.sessionId);
        final typist = typingAs == null ? null : (castMemberOf(thread, typingAs) ?? CastMember(id: typingAs, name: typingAs));
        final items = <Widget>[
          for (final m in chat.messages(widget.sessionId))
            if (m.role != MessageRole.system || m.content.isNotEmpty) MessageBubble(message: m, characterRef: ref, thread: thread),
          for (final e in streams.entries) StreamingBubble(key: ValueKey('stream-${e.key}'), text: e.value, characterRef: ref),
          for (final p in chat.pending(widget.sessionId))
            PendingBubble(pending: p, online: _core.online, onForget: p.refused == null ? null : () => unawaited(chat.removePending(p.clientMessageId))),
          if (typing && streams.isEmpty) TypingBubble(key: const Key('typing-indicator'), characterRef: ref, characterName: typist?.name ?? character, member: typist),
        ];
        return Scaffold(
          appBar: companionAppBar(
            context,
            title: Row(children: [
              if (ref != null) CharacterAvatar(characterRef: ref, radius: 16),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Text(name, overflow: TextOverflow.ellipsis),
                    if (typing)
                      Text(
                        typist == null ? 'typing…' : '${typist.name} is typing…',
                        key: const Key('typing-status'),
                        style: Theme.of(context).textTheme.bodySmall?.copyWith(color: Theme.of(context).colorScheme.primary),
                      ),
                  ],
                ),
              ),
            ]),
            actions: [
              if (ref != null) ...[
                IconButton(
                  key: const Key('chat-calendar'),
                  tooltip: 'Calendar',
                  icon: const Icon(Icons.calendar_month_outlined),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(builder: (_) => CalendarScreen(characterRef: ref)),
                  ),
                ),
                IconButton(
                  key: const Key('chat-todo'),
                  tooltip: 'To-do',
                  icon: Badge(
                    isLabelVisible: openTodos > 0,
                    label: Text('$openTodos'),
                    child: const Icon(Icons.checklist_outlined),
                  ),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(builder: (_) => TodoScreen(characterRef: ref)),
                  ),
                ),
                IconButton(
                  key: const Key('chat-media'),
                  tooltip: 'Media',
                  icon: const Icon(Icons.photo_library_outlined),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(builder: (_) => MediaScreen(characterRef: ref)),
                  ),
                ),
                IconButton(
                  key: const Key('chat-settings'),
                  tooltip: 'Character settings',
                  icon: const Icon(Icons.tune_outlined),
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute<void>(builder: (_) => CharacterSettingsScreen(characterRef: ref)),
                  ),
                ),
              ],
            ],
          ),
          body: Column(children: [
            const ReconnectBanner(),
            if (pendingProposal != null && ref != null)
              MaterialBanner(
                key: const Key('chat-lock-proposal-banner'),
                leading: const Icon(Icons.lock_clock_outlined),
                content: Text(
                  pendingProposal.message != null
                      ? '$character suggested using the lock: "${pendingProposal.message}"'
                      : '$character suggested using the lock.',
                ),
                actions: [
                  TextButton(
                    onPressed: () => Navigator.of(context).push(
                      MaterialPageRoute<void>(builder: (_) => LockScreen(characterRef: ref)),
                    ),
                    child: const Text('Review'),
                  ),
                ],
              ),
            Expanded(
              child: ListView.builder(
                reverse: true,
                padding: const EdgeInsets.symmetric(vertical: 8),
                itemCount: items.length,
                itemBuilder: (_, i) => items[items.length - 1 - i],
              ),
            ),
            if (thread != null && threadReadOnly(thread, DateTime.now()))
              SafeArea(
                top: false,
                child: Padding(
                  key: const Key('read-only'),
                  padding: const EdgeInsets.fromLTRB(16, 10, 16, 14),
                  child: Row(children: [
                    Icon(Icons.lock_outline, size: 18, color: Theme.of(context).colorScheme.onSurfaceVariant),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text('Read only. You can write here when you are asked something.',
                          style: TextStyle(color: Theme.of(context).colorScheme.onSurfaceVariant)),
                    ),
                  ]),
                ),
              )
            else
            SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
                child: Row(children: [
                  IconButton(
                    key: const Key('camera'),
                    tooltip: 'Take a photo',
                    onPressed: session != null && _recordingPath == null ? _takePhoto : null,
                    icon: const Icon(Icons.photo_camera_outlined),
                  ),
                  if (_recordingPath != null)
                    Expanded(
                      child: Container(
                        key: const Key('recording'),
                        height: 48,
                        padding: const EdgeInsets.symmetric(horizontal: 12),
                        alignment: Alignment.centerLeft,
                        child: Text(
                          _cancelRecording
                              ? 'Release to cancel'
                              : '● ${_fmt(DateTime.now().difference(_recordingSince!))}   ← slide to cancel',
                          style: TextStyle(color: _cancelRecording ? Theme.of(context).colorScheme.error : Colors.redAccent),
                        ),
                      ),
                    )
                  else
                  Expanded(
                    // The private keyboard setting can change while this chat is open.
                    child: ListenableBuilder(
                      listenable: _core.settings,
                      builder: (context, _) => TextField(
                        key: const Key('composer'),
                        controller: _text,
                        focusNode: _composerFocus,
                        enableIMEPersonalizedLearning: !_core.settings.privateKeyboard,
                        minLines: 1,
                        maxLines: 5,
                        maxLength: maxSendChars,
                        buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
                        textCapitalization: TextCapitalization.sentences,
                        decoration: const InputDecoration(hintText: 'Message', border: OutlineInputBorder()),
                        onChanged: (_) => setState(() {}),
                      ),
                    ),
                  ),
                  const SizedBox(width: 8),
                  if (_text.text.trim().isEmpty && _core.voiceRecorder != null && session != null)
                    GestureDetector(
                      key: const Key('mic'),
                      onLongPressStart: (_) => _startRecording(),
                      onLongPressMoveUpdate: (d) {
                        final cancel = d.offsetFromOrigin.dx < -80;
                        if (cancel != _cancelRecording) setState(() => _cancelRecording = cancel);
                      },
                      onLongPressEnd: (_) => _stopRecording(),
                      // Not a Tooltip: its own long press would win over the recording gesture.
                      child: Semantics(
                        label: 'Hold to record a voice message',
                        button: true,
                        child: CircleAvatar(
                          radius: 24,
                          backgroundColor: _recordingPath != null ? Colors.redAccent : Theme.of(context).colorScheme.primary,
                          child: Icon(Icons.mic, color: Theme.of(context).colorScheme.onPrimary),
                        ),
                      ),
                    )
                  else
                    IconButton.filled(
                      key: const Key('send'),
                      tooltip: 'Send',
                      onPressed: sendable(_text.text) && session != null ? _send : null,
                      icon: const Icon(Icons.send),
                    ),
                ]),
              ),
            ),
          ]),
        );
      },
    );
  }
}

String _fmt(Duration d) => '${d.inMinutes}:${(d.inSeconds % 60).toString().padLeft(2, '0')}';

/// A voice message or photo in a bubble: the photo itself when this phone sent it, else an icon.
class MediaHeader extends StatelessWidget {
  const MediaHeader({super.key, required this.kind, this.localPath, required this.color});
  final String kind;
  final String? localPath;
  final Color color;

  @override
  Widget build(BuildContext context) {
    final path = localPath;
    if (kind == 'photo' && path != null && File(path).existsSync()) {
      return Padding(
        padding: const EdgeInsets.only(bottom: 4),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: Image.file(File(path), key: const Key('media-photo'), width: 220, fit: BoxFit.cover, cacheWidth: 440),
        ),
      );
    }
    return Row(mainAxisSize: MainAxisSize.min, children: [
      Icon(kind == 'voice' ? Icons.mic : Icons.photo_camera, size: 18, color: color, key: Key('media-$kind')),
      const SizedBox(width: 6),
      Text(kind == 'voice' ? 'Voice message' : 'Photo', style: TextStyle(color: color, fontWeight: FontWeight.w600)),
    ]);
  }
}

MarkdownStyleSheet _markdownStyle(BuildContext context, Color color) {
  final t = Theme.of(context).textTheme;
  final base = (t.bodyMedium ?? const TextStyle()).copyWith(color: color);
  return MarkdownStyleSheet(
    p: base,
    a: base.copyWith(decoration: TextDecoration.underline),
    em: base.copyWith(fontStyle: FontStyle.italic),
    strong: base.copyWith(fontWeight: FontWeight.bold),
    code: base.copyWith(fontFamily: 'monospace'),
    h1: base.copyWith(fontSize: 20, fontWeight: FontWeight.bold),
    h2: base.copyWith(fontSize: 18, fontWeight: FontWeight.bold),
    h3: base.copyWith(fontSize: 16, fontWeight: FontWeight.bold),
    listBullet: base,
    blockquote: base.copyWith(fontStyle: FontStyle.italic),
    blockquoteDecoration: BoxDecoration(border: Border(left: BorderSide(color: color.withValues(alpha: 0.5), width: 3))),
    blockquotePadding: const EdgeInsets.only(left: 8),
    codeblockDecoration: BoxDecoration(color: color.withValues(alpha: 0.08), borderRadius: BorderRadius.circular(6)),
  );
}

class _Bubble extends StatelessWidget {
  const _Bubble({required this.mine, required this.child, this.leading});
  final bool mine;
  final Widget child;
  final Widget? leading;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final bubble = Flexible(
      child: Container(
        margin: const EdgeInsets.symmetric(vertical: 3),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        decoration: BoxDecoration(
          color: mine ? scheme.primaryContainer : scheme.surfaceContainerHighest,
          borderRadius: BorderRadius.circular(14),
        ),
        child: child,
      ),
    );
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 10),
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.end,
        mainAxisAlignment: mine ? MainAxisAlignment.end : MainAxisAlignment.start,
        children: mine
            ? [const SizedBox(width: 40), bubble]
            : [
                if (leading != null) ...[leading!, const SizedBox(width: 6)],
                bubble,
                const SizedBox(width: 40),
              ],
      ),
    );
  }
}

class MessageBubble extends StatelessWidget {
  const MessageBubble({super.key, required this.message, this.characterRef, this.thread});
  final Message message;
  final String? characterRef;

  /// The thread it is in: a group chat's cast names who said it (`Message.as`).
  final SessionThread? thread;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final mine = message.role == MessageRole.user;
    final color = mine ? scheme.onPrimaryContainer : scheme.onSurface;
    final emote = message.kind == MessageKind.emote;
    final buttons = message.buttons ?? const <MessageButton>[];
    final media = mine ? MediaRef.parse(message.content) : null;
    final cm = message.clientMessageId;
    final text = media == null ? message.content : media.rest;
    final as = mine ? null : message.as;
    final member = as == null ? null : (castMemberOf(thread, as) ?? CastMember(id: as, name: as));
    return _Bubble(
      mine: mine,
      leading: member != null
          ? CastAvatar(member: member, radius: 14)
          : (characterRef == null || mine ? null : CharacterAvatar(characterRef: characterRef!, radius: 14)),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (member != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 2),
            child: Text(
              member.name,
              key: Key('speaker-${message.id}'),
              style: TextStyle(fontWeight: FontWeight.w600, fontSize: 12, color: castColor(member.color) ?? scheme.primary),
            ),
          ),
        if (media != null) MediaHeader(kind: media.kind, localPath: cm == null ? null : core.localMedia(cm), color: color),
        if (message.attachments?.isNotEmpty ?? false)
          MessageAttachments(
            attachments: message.attachments!,
            fetch: (blob) => core.blobs.get(blob, timeout: attachmentFetchTimeout),
            newPlayer: core.audio.newPlayer,
            color: color,
          ),
        if (emote)
          Text(text, style: TextStyle(color: color, fontStyle: FontStyle.italic))
        else if (text.isNotEmpty)
          MarkdownBody(data: text, styleSheet: _markdownStyle(context, color), softLineBreak: true),
        if (message.truncated == true)
          Text('(shortened; the full message is on the server)', style: TextStyle(color: color.withValues(alpha: 0.7), fontSize: 12)),
        if (message.error != null) Text(message.error!.message, style: TextStyle(color: scheme.error, fontSize: 12)),
        if (buttons.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Wrap(spacing: 6, runSpacing: 4, children: [
              for (final b in buttons)
                if (tappedButton(buttons, b))
                  // The server leaves only the button the user tapped, as "✓ label".
                  FilledButton.tonal(
                    key: Key('button-${message.id}-${b.id}'),
                    onPressed: null,
                    style: FilledButton.styleFrom(disabledBackgroundColor: scheme.secondaryContainer, disabledForegroundColor: scheme.onSecondaryContainer),
                    child: Text(b.label, softWrap: true, textAlign: TextAlign.center),
                  )
                else
                OutlinedButton(
                  key: Key('button-${message.id}-${b.id}'),
                  onPressed: () async {
                    final messenger = ScaffoldMessenger.of(context);
                    await core.pressButton(message.id, b.id, open: b.open);
                    if (!core.online) messenger.showSnackBar(const SnackBar(content: Text('Queued until the server is reachable.')));
                  },
                  // Labels are up to 40 characters: a long one wraps, nothing is cut.
                  child: Text(b.label, softWrap: true, textAlign: TextAlign.center),
                ),
            ]),
          ),
      ]),
    );
  }
}

/// A button the user already tapped: after a tap the server sends that one alone, labelled "✓ …".
bool tappedButton(List<MessageButton> buttons, MessageButton b) => buttons.length == 1 && b.label.startsWith('✓ ');

class StreamingBubble extends StatelessWidget {
  const StreamingBubble({super.key, required this.text, this.characterRef});
  final String text;
  final String? characterRef;

  @override
  Widget build(BuildContext context) {
    final color = Theme.of(context).colorScheme.onSurface;
    return _Bubble(
      mine: false,
      leading: characterRef == null ? null : CharacterAvatar(characterRef: characterRef!, radius: 14),
      child: MarkdownBody(data: text.isEmpty ? '…' : '$text ▍', styleSheet: _markdownStyle(context, color)),
    );
  }
}

/// Animated three-dot indicator shown while a character is thinking or acting before text streams.
class TypingBubble extends StatefulWidget {
  const TypingBubble({super.key, this.characterRef, required this.characterName, this.member});
  final String? characterRef;
  final String characterName;

  /// In a group chat: the cast member writing (their picture instead of the character's).
  final CastMember? member;

  @override
  State<TypingBubble> createState() => _TypingBubbleState();
}

class _TypingBubbleState extends State<TypingBubble> with SingleTickerProviderStateMixin {
  late final AnimationController _controller = AnimationController(vsync: this, duration: const Duration(milliseconds: 1200));

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (MediaQuery.disableAnimationsOf(context)) {
      _controller.stop();
    } else if (!_controller.isAnimating) {
      unawaited(_controller.repeat());
    }
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  static double _dotPhase(double t, int index) {
    final shifted = (t - index * 0.16) % 1.0;
    const active = 0.5;
    if (shifted >= active) return 0;
    return math.sin((shifted / active) * math.pi);
  }

  @override
  Widget build(BuildContext context) {
    final reduceMotion = MediaQuery.disableAnimationsOf(context);
    final dotColor = Theme.of(context).colorScheme.onSurfaceVariant;
    return Semantics(
      label: '${widget.characterName} is typing',
      liveRegion: true,
      child: _Bubble(
        mine: false,
        leading: widget.member != null
            ? CastAvatar(member: widget.member!, radius: 14)
            : (widget.characterRef == null ? null : CharacterAvatar(characterRef: widget.characterRef!, radius: 14)),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 4, horizontal: 2),
          child: AnimatedBuilder(
            animation: _controller,
            builder: (context, _) => Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                for (var i = 0; i < 3; i++) ...[
                  if (i > 0) const SizedBox(width: 5),
                  _buildDot(dotColor, reduceMotion ? 0.5 : _dotPhase(_controller.value, i)),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildDot(Color color, double phase) => Transform.translate(
        offset: Offset(0, -3.5 * phase),
        child: Opacity(
          opacity: 0.35 + 0.65 * phase,
          child: Container(
            width: 7,
            height: 7,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
        ),
      );
}

class PendingBubble extends StatelessWidget {
  const PendingBubble({super.key, required this.pending, required this.online, this.onForget});
  final PendingSend pending;
  final bool online;

  /// A refused send: a tap forgets it.
  final VoidCallback? onForget;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final refused = pending.refused;
    final status = refused != null ? 'Not sent: $refused' : (pending.delivered ? 'Sent' : (online ? 'Sending…' : 'Waiting for the server'));
    final bubble = Opacity(
      opacity: 0.75,
      child: _Bubble(
        mine: true,
        child: Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          if (pending.mediaKind != null) MediaHeader(kind: pending.mediaKind!, localPath: pending.mediaPath, color: scheme.onPrimaryContainer),
          Text(pending.text, style: TextStyle(color: scheme.onPrimaryContainer)),
          const SizedBox(height: 2),
          Row(mainAxisSize: MainAxisSize.min, children: [
            Icon(refused != null ? Icons.block : (pending.delivered ? Icons.done : Icons.schedule), size: 12, color: scheme.onPrimaryContainer),
            const SizedBox(width: 4),
            Text(status, key: const Key('pending-status'), style: TextStyle(fontSize: 11, color: scheme.onPrimaryContainer)),
          ]),
        ]),
      ),
    );
    return onForget == null ? bubble : InkWell(key: const Key('pending-forget'), onTap: onForget, child: bubble);
  }
}
