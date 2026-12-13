import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'calendar_screen.dart';
import 'common.dart';
import 'conversation_screen.dart';
import 'permission_gaps.dart';
import 'settings_screen.dart';
import 'widget_page_screen.dart';

/// Every character the desktop has, each with its sessions.
class HomeScreen extends StatelessWidget {
  const HomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Scaffold(
      appBar: companionAppBar(context, title: const Text('Chats'), actions: [
        if (core.widgetPages case final pages?)
          ListenableBuilder(
            listenable: pages,
            builder: (context, _) => pages.visible.isEmpty
                ? const SizedBox.shrink()
                : IconButton(
                    key: const Key('open-widget-pages'),
                    tooltip: 'Widgets',
                    icon: const Icon(Icons.widgets_outlined),
                    onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const WidgetPagesScreen())),
                  ),
          ),
        IconButton(
          key: const Key('open-calendar'),
          tooltip: 'Calendar',
          icon: const Icon(Icons.calendar_month_outlined),
          onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const CalendarScreen())),
        ),
        IconButton(
          tooltip: 'Settings',
          icon: const Icon(Icons.settings_outlined),
          onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const SettingsScreen())),
        ),
      ]),
      body: ListenableBuilder(
        listenable: Listenable.merge([core, core.chat]),
        builder: (context, _) {
          final refs = core.chat.characterRefs;
          return Column(children: [
            const ReconnectBanner(),
            const PermissionGapBanner(),
            // Offline, the reconnect banner carries the notice.
            if (core.notice != null && (core.online || !core.paired))
              MaterialBanner(
                content: Text(core.notice!),
                actions: [TextButton(onPressed: core.dismissNotice, child: const Text('OK'))],
              ),
            Expanded(
              child: refs.isEmpty
                  ? Center(
                      child: Padding(
                        padding: const EdgeInsets.all(24),
                        child: Text(
                          core.online ? 'No characters on the server yet.' : 'Chats appear here once the server is reachable.',
                          textAlign: TextAlign.center,
                        ),
                      ),
                    )
                  : ListView(children: [for (final r in refs) _CharacterTile(characterRef: r)]),
            ),
          ]);
        },
      ),
    );
  }
}

class _CharacterTile extends StatelessWidget {
  const _CharacterTile({required this.characterRef});
  final String characterRef;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final c = core.chat.character(characterRef);
    final sessions = core.chat.sessionsOf(characterRef);
    final name = c?.name ?? characterRef;
    final typing = core.chat.isCharacterTyping(characterRef);
    final typingStyle = TextStyle(color: Theme.of(context).colorScheme.primary, fontStyle: FontStyle.italic);
    return ExpansionTile(
      key: PageStorageKey(characterRef),
      leading: CharacterAvatar(characterRef: characterRef),
      title: Text(name),
      subtitle: typing
          ? Text('typing…', key: Key('character-typing-$characterRef'), style: typingStyle, maxLines: 1, overflow: TextOverflow.ellipsis)
          : Text(
              sessions.isEmpty ? 'No conversations yet' : (sessions.first.lastMessagePreview ?? sessions.first.title),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
      initiallyExpanded: sessions.length == 1 && core.chat.threadsOf(sessions.first.id).isEmpty,
      children: [
        for (final s in sessions) ...[
          ListTile(
            contentPadding: const EdgeInsets.only(left: 72, right: 16),
            title: Text(s.title.isEmpty ? 'Conversation' : s.title, maxLines: 1, overflow: TextOverflow.ellipsis),
            subtitle: core.chat.isTyping(s.id)
                ? Text('typing…', key: Key('session-typing-${s.id}'), style: typingStyle, maxLines: 1, overflow: TextOverflow.ellipsis)
                : (s.lastMessagePreview == null ? null : Text(s.lastMessagePreview!, maxLines: 2, overflow: TextOverflow.ellipsis)),
            trailing: Text('${s.messageCount}', style: Theme.of(context).textTheme.labelSmall),
            onTap: () => openConversation(context, s.id),
          ),
          for (final t in core.chat.threadsOf(s.id)) _ThreadTile(thread: t),
        ],
      ],
    );
  }
}

/// One of a character's threads, indented under its main conversation.
class _ThreadTile extends StatelessWidget {
  const _ThreadTile({required this.thread});
  final Session thread;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final t = thread.thread!;
    final typing = core.chat.isTyping(thread.id);
    return ListTile(
      key: Key('thread-${thread.id}'),
      dense: true,
      contentPadding: const EdgeInsets.only(left: 96, right: 16),
      leading: SizedBox(width: 24, child: Center(child: Text(t.icon ?? '#'))),
      title: Text(t.title, maxLines: 1, overflow: TextOverflow.ellipsis),
      subtitle: typing
          ? Text(
              'typing…',
              key: Key('thread-typing-${thread.id}'),
              style: TextStyle(color: Theme.of(context).colorScheme.primary, fontStyle: FontStyle.italic),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            )
          : (thread.lastMessagePreview == null ? null : Text(thread.lastMessagePreview!, maxLines: 1, overflow: TextOverflow.ellipsis)),
      trailing: t.muted == true
          ? const Icon(Icons.notifications_off_outlined, size: 18, semanticLabel: 'Muted')
          : Text('${thread.messageCount}', style: Theme.of(context).textTheme.labelSmall),
      onTap: () => openConversation(context, thread.id),
    );
  }
}

void openConversation(BuildContext context, String sessionId) {
  Navigator.of(context).push(MaterialPageRoute<void>(
    settings: RouteSettings(name: 'session:$sessionId'),
    builder: (_) => ConversationScreen(sessionId: sessionId),
  ));
}
