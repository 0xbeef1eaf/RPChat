import 'package:material_ui/material_ui.dart';

import 'common.dart';
import 'conversation_screen.dart';
import 'settings_screen.dart';

/// Every character the desktop has, each with its sessions.
class HomeScreen extends StatelessWidget {
  const HomeScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Scaffold(
      appBar: companionAppBar(context, title: const Text('Chats'), actions: [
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
            if (core.notice != null)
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
                          core.online ? 'No characters on the desktop yet.' : 'Chats appear here once the desktop is reachable.',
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
    return ExpansionTile(
      key: PageStorageKey(characterRef),
      leading: CharacterAvatar(characterRef: characterRef),
      title: Text(name),
      subtitle: Text(
        sessions.isEmpty ? 'No conversations yet' : (sessions.first.lastMessagePreview ?? sessions.first.title),
        maxLines: 1,
        overflow: TextOverflow.ellipsis,
      ),
      initiallyExpanded: sessions.length == 1,
      children: [
        for (final s in sessions)
          ListTile(
            contentPadding: const EdgeInsets.only(left: 72, right: 16),
            title: Text(s.title.isEmpty ? 'Conversation' : s.title, maxLines: 1, overflow: TextOverflow.ellipsis),
            subtitle: s.lastMessagePreview == null ? null : Text(s.lastMessagePreview!, maxLines: 2, overflow: TextOverflow.ellipsis),
            trailing: Text('${s.messageCount}', style: Theme.of(context).textTheme.labelSmall),
            onTap: () => openConversation(context, s.id),
          ),
      ],
    );
  }
}

void openConversation(BuildContext context, String sessionId) {
  Navigator.of(context).push(MaterialPageRoute<void>(
    settings: RouteSettings(name: 'session:$sessionId'),
    builder: (_) => ConversationScreen(sessionId: sessionId),
  ));
}
