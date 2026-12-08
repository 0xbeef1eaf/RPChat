import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/companion.dart';
import '../protocol/connection.dart';

/// [onChanged], or null (the control greyed out) while the desktop's system policy pins [key].
ValueChanged<T>? unlessPinned<T>(Companion core, String key, ValueChanged<T>? onChanged) => core.settings.isPinned(key) ? null : onChanged;

/// The line under a control the desktop's system policy holds.
class ManagedNote extends StatelessWidget {
  const ManagedNote({super.key, this.text});
  final String? text;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Text(text ?? 'Set by ${core.policy.byLine}.', style: TextStyle(color: Theme.of(context).colorScheme.tertiary));
  }
}

/// Gives every screen the [Companion].
class CompanionScope extends InheritedWidget {
  const CompanionScope({super.key, required this.core, required super.child});
  final Companion core;

  static Companion of(BuildContext context) => context.dependOnInheritedWidgetOfExactType<CompanionScope>()!.core;

  @override
  bool updateShouldNotify(CompanionScope oldWidget) => core != oldWidget.core;
}

/// The Stop button. In every app bar, always enabled; queued when offline.
class StopButton extends StatelessWidget {
  const StopButton({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final scheme = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 6),
      child: FilledButton.icon(
        key: const Key('stop-button'),
        style: FilledButton.styleFrom(backgroundColor: scheme.error, foregroundColor: scheme.onError, visualDensity: VisualDensity.compact),
        onPressed: core.paired
            ? () async {
                final messenger = ScaffoldMessenger.of(context);
                await core.safeStop(SafeStopSource.app);
                messenger.showSnackBar(SnackBar(
                  content: Text(core.online ? 'Stop sent.' : 'Stop queued. It is delivered as soon as the desktop is reachable.'),
                ));
              }
            : null,
        icon: const Icon(Icons.stop_circle_outlined),
        label: const Text('Stop'),
      ),
    );
  }
}

/// A small dot and word for the connection.
class ConnectionIndicator extends StatelessWidget {
  const ConnectionIndicator({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: core,
      builder: (context, _) {
        final (color, label) = switch (core.phase) {
          ConnectionPhase.online => (Colors.green, 'Connected'),
          ConnectionPhase.connecting || ConnectionPhase.handshaking || ConnectionPhase.waitingWelcome => (Colors.amber, 'Connecting'),
          ConnectionPhase.backoff => (Colors.orange, 'Offline'),
          _ => (Colors.grey, 'Offline'),
        };
        return Tooltip(
          message: core.queuedCount > 0 ? '$label · ${core.queuedCount} waiting to send' : label,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 4),
            child: Icon(Icons.circle, size: 12, color: color, semanticLabel: label),
          ),
        );
      },
    );
  }
}

/// Shown while the phone is paired but not connected: why, and a Reconnect button.
class ReconnectBanner extends StatelessWidget {
  const ReconnectBanner({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: core,
      builder: (context, _) {
        if (!core.paired || core.online) return const SizedBox.shrink();
        final connecting = switch (core.phase) {
          ConnectionPhase.connecting || ConnectionPhase.handshaking || ConnectionPhase.waitingWelcome => true,
          _ => false,
        };
        return MaterialBanner(
          key: const Key('reconnect-banner'),
          leading: Icon(connecting ? Icons.sync : Icons.cloud_off_outlined),
          content: Text([
            connecting ? 'Connecting to the desktop…' : 'Not connected to the desktop.',
            ?core.notice,
          ].join('\n')),
          actions: [
            TextButton(
              key: const Key('reconnect-button'),
              onPressed: connecting ? null : () => unawaited(core.reconnect()),
              child: const Text('Reconnect'),
            ),
          ],
        );
      },
    );
  }
}

/// A character's default avatar from the blob cache, or their initial.
class CharacterAvatar extends StatelessWidget {
  const CharacterAvatar({super.key, required this.characterRef, this.radius = 20});
  final String characterRef;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: core.blobs,
      builder: (context, _) {
        final c = core.chat.character(characterRef);
        final name = c?.name ?? characterRef;
        final id = c?.avatar;
        final File? f = id == null ? null : core.blobs.cached(id);
        return CircleAvatar(
          radius: radius,
          backgroundImage: f == null ? null : FileImage(f),
          child: f == null ? Text(name.isEmpty ? '?' : name.characters.first.toUpperCase()) : null,
        );
      },
    );
  }
}

/// The standard app bar: title, connection, Stop, and optional actions.
AppBar companionAppBar(BuildContext context, {required Widget title, List<Widget> actions = const []}) => AppBar(
      title: title,
      actions: [const ConnectionIndicator(), ...actions, const StopButton()],
    );
