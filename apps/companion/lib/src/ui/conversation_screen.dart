import 'dart:convert';

import 'package:flutter_markdown_plus/flutter_markdown_plus.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../chat/chat_model.dart';
import 'common.dart';

/// The longest message: `send.text` allows 32000 characters, and the whole frame must fit in
/// 65519 bytes of UTF-8, so the byte size is checked too.
const maxSendChars = 32000;
const maxSendBytes = 60000;

bool sendable(String text) {
  final t = text.trim();
  return t.isNotEmpty && t.length <= maxSendChars && utf8.encode(t).length <= maxSendBytes;
}

class ConversationScreen extends StatefulWidget {
  const ConversationScreen({super.key, required this.sessionId});
  final String sessionId;

  @override
  State<ConversationScreen> createState() => _ConversationScreenState();
}

class _ConversationScreenState extends State<ConversationScreen> {
  final _text = TextEditingController();
  late final _core = CompanionScope.of(context);

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _core.setVisibleChat(widget.sessionId);
  }

  @override
  void dispose() {
    _core.setVisibleChat(null);
    _text.dispose();
    super.dispose();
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
      listenable: Listenable.merge([chat, _core]),
      builder: (context, _) {
        final session = chat.session(widget.sessionId);
        final ref = session?.characterRef;
        final character = ref == null ? 'Conversation' : (chat.character(ref)?.name ?? ref);
        // In a thread, its title follows the character's name.
        final thread = session?.thread;
        final name = thread == null ? character : '$character · ${thread.icon == null ? '' : '${thread.icon} '}${thread.title}';
        final items = <Widget>[
          for (final m in chat.messages(widget.sessionId))
            if (m.role != MessageRole.system || m.content.isNotEmpty) MessageBubble(message: m, characterRef: ref),
          for (final e in chat.streams(widget.sessionId).entries) StreamingBubble(key: ValueKey('stream-${e.key}'), text: e.value),
          for (final p in chat.pending(widget.sessionId)) PendingBubble(pending: p, online: _core.online),
        ];
        return Scaffold(
          appBar: companionAppBar(
            context,
            title: Row(children: [
              if (ref != null) CharacterAvatar(characterRef: ref, radius: 16),
              const SizedBox(width: 10),
              Expanded(child: Text(name, overflow: TextOverflow.ellipsis)),
            ]),
          ),
          body: Column(children: [
            Expanded(
              child: ListView.builder(
                reverse: true,
                padding: const EdgeInsets.symmetric(vertical: 8),
                itemCount: items.length,
                itemBuilder: (_, i) => items[items.length - 1 - i],
              ),
            ),
            SafeArea(
              top: false,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
                child: Row(children: [
                  Expanded(
                    child: TextField(
                      key: const Key('composer'),
                      controller: _text,
                      minLines: 1,
                      maxLines: 5,
                      maxLength: maxSendChars,
                      buildCounter: (_, {required currentLength, required isFocused, maxLength}) => null,
                      textCapitalization: TextCapitalization.sentences,
                      decoration: const InputDecoration(hintText: 'Message', border: OutlineInputBorder()),
                      onChanged: (_) => setState(() {}),
                    ),
                  ),
                  const SizedBox(width: 8),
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
  const MessageBubble({super.key, required this.message, this.characterRef});
  final Message message;
  final String? characterRef;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    final mine = message.role == MessageRole.user;
    final color = mine ? scheme.onPrimaryContainer : scheme.onSurface;
    final emote = message.kind == MessageKind.emote;
    final buttons = message.buttons ?? const <MessageButton>[];
    return _Bubble(
      mine: mine,
      leading: characterRef == null || mine ? null : CharacterAvatar(characterRef: characterRef!, radius: 14),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (emote)
          Text(message.content, style: TextStyle(color: color, fontStyle: FontStyle.italic))
        else
          MarkdownBody(data: message.content, styleSheet: _markdownStyle(context, color), softLineBreak: true),
        if (message.truncated == true)
          Text('(shortened; the full message is on the desktop)', style: TextStyle(color: color.withValues(alpha: 0.7), fontSize: 12)),
        if (message.error != null) Text(message.error!.message, style: TextStyle(color: scheme.error, fontSize: 12)),
        if (buttons.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 6),
            child: Wrap(spacing: 6, runSpacing: 4, children: [
              for (final b in buttons)
                OutlinedButton(
                  key: Key('button-${message.id}-${b.id}'),
                  onPressed: () async {
                    final messenger = ScaffoldMessenger.of(context);
                    await core.pressButton(message.id, b.id);
                    if (!core.online) messenger.showSnackBar(const SnackBar(content: Text('Queued until the desktop is reachable.')));
                  },
                  child: Text(b.label),
                ),
            ]),
          ),
      ]),
    );
  }
}

class StreamingBubble extends StatelessWidget {
  const StreamingBubble({super.key, required this.text});
  final String text;

  @override
  Widget build(BuildContext context) {
    final color = Theme.of(context).colorScheme.onSurface;
    return _Bubble(
      mine: false,
      child: MarkdownBody(data: text.isEmpty ? '…' : '$text ▍', styleSheet: _markdownStyle(context, color)),
    );
  }
}

class PendingBubble extends StatelessWidget {
  const PendingBubble({super.key, required this.pending, required this.online});
  final PendingSend pending;
  final bool online;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final status = pending.delivered ? 'Sent' : (online ? 'Sending…' : 'Waiting for the desktop');
    return Opacity(
      opacity: 0.75,
      child: _Bubble(
        mine: true,
        child: Column(crossAxisAlignment: CrossAxisAlignment.end, children: [
          Text(pending.text, style: TextStyle(color: scheme.onPrimaryContainer)),
          const SizedBox(height: 2),
          Row(mainAxisSize: MainAxisSize.min, children: [
            Icon(pending.delivered ? Icons.done : Icons.schedule, size: 12, color: scheme.onPrimaryContainer),
            const SizedBox(width: 4),
            Text(status, key: const Key('pending-status'), style: TextStyle(fontSize: 11, color: scheme.onPrimaryContainer)),
          ]),
        ]),
      ),
    );
  }
}
