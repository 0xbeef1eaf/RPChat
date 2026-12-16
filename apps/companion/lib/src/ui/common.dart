import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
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

/// The Stop button. In every app bar, always enabled; queued when offline. Gone while the policy
/// takes Stop away (`allowStop: false`).
class StopButton extends StatelessWidget {
  const StopButton({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(listenable: core, builder: (context, _) => core.canStop ? _button(context, core) : const SizedBox.shrink());
  }

  Widget _button(BuildContext context, Companion core) {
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
                  content: Text(core.online ? 'Stop sent.' : 'Stop queued. It is delivered as soon as the server is reachable.'),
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

/// Shown when the phone's built-in app-local Tailscale node needs one-time browser login.
class TailnetAuthCard extends StatelessWidget {
  const TailnetAuthCard({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: core,
      builder: (context, _) {
        final url = core.tailnetAuthUrl;
        if (url == null || url.isEmpty) return const SizedBox.shrink();
        final scheme = Theme.of(context).colorScheme;
        return Card(
          key: const Key('tailnet-auth-card'),
          color: scheme.secondaryContainer,
          margin: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Text(
                  'Sign in to Tailscale',
                  style: Theme.of(context).textTheme.titleMedium?.copyWith(color: scheme.onSecondaryContainer),
                ),
                const SizedBox(height: 6),
                Text(
                  'This app runs its own isolated Tailscale node (no Tailscale VPN app required). Sign in once to join your tailnet:',
                  style: TextStyle(color: scheme.onSecondaryContainer),
                ),
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    FilledButton.icon(
                      key: const Key('tailnet-auth-open'),
                      onPressed: () => unawaited(core.openTailnetAuthUrl()),
                      icon: const Icon(Icons.open_in_browser),
                      label: const Text('Sign in to Tailscale'),
                    ),
                    OutlinedButton.icon(
                      key: const Key('tailnet-auth-copy'),
                      onPressed: () {
                        unawaited(Clipboard.setData(ClipboardData(text: url)));
                        ScaffoldMessenger.of(context).showSnackBar(
                          const SnackBar(content: Text('Copied Tailscale sign-in link.')),
                        );
                      },
                      icon: const Icon(Icons.copy),
                      label: const Text('Copy link'),
                    ),
                  ],
                ),
              ],
            ),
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
        final authUrl = core.tailnetAuthUrl;
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (authUrl != null && authUrl.isNotEmpty) const TailnetAuthCard(),
            MaterialBanner(
              key: const Key('reconnect-banner'),
              leading: Icon(connecting ? Icons.sync : Icons.cloud_off_outlined),
              content: Text([
                connecting ? 'Connecting to the server…' : 'Not connected to the server.',
                ?core.notice,
              ].join('\n')),
              actions: [
                TextButton(
                  key: const Key('reconnect-button'),
                  onPressed: connecting ? null : () => unawaited(core.reconnect()),
                  child: const Text('Reconnect'),
                ),
              ],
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

/// A group-chat cast member's picture (fetched from the server once), or their initial on a circle in
/// their colour.
class CastAvatar extends StatelessWidget {
  const CastAvatar({super.key, required this.member, this.radius = 20});
  final CastMember member;
  final double radius;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: core.blobs,
      builder: (context, _) {
        final id = member.avatar;
        final File? f = id == null ? null : core.blobs.cached(id);
        if (id != null && f == null) unawaited(core.blobs.prefetch(id));
        final color = castColor(member.color);
        return CircleAvatar(
          radius: radius,
          backgroundColor: f == null ? color : null,
          backgroundImage: f == null ? null : FileImage(f),
          child: f == null
              ? Text(member.name.isEmpty ? '?' : member.name.characters.first.toUpperCase(), style: color == null ? null : const TextStyle(color: Colors.white))
              : null,
        );
      },
    );
  }
}

/// A cast member's `#rrggbb` colour, or null.
Color? castColor(String? hex) {
  if (hex == null || hex.length != 7 || !hex.startsWith('#')) return null;
  final v = int.tryParse(hex.substring(1), radix: 16);
  return v == null ? null : Color(0xFF000000 | v);
}

/// The standard app bar: title, connection, Stop, and optional actions.
AppBar companionAppBar(BuildContext context, {required Widget title, List<Widget> actions = const []}) => AppBar(
      title: title,
      actions: [const ConnectionIndicator(), ...actions, const StopButton()],
    );
