import 'package:material_ui/material_ui.dart';

import '../core/companion.dart';
import '../lock/lock_model.dart';
import 'common.dart';
import 'widget_page_screen.dart';
import 'lock_screen.dart';

/// Per-character settings page opened from inside a character's conversation:
/// - "Allow `<Character>` to use this lock" (works whether locked or unlocked) + Lock entry point
/// - Per-character permissions for phone abilities
class CharacterSettingsScreen extends StatelessWidget {
  const CharacterSettingsScreen({super.key, required this.characterRef});
  final String characterRef;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return ListenableBuilder(
      listenable: Listenable.merge([core, core.settings, core.lock, core.chat]),
      builder: (context, _) {
        final name = core.chat.character(characterRef)?.name ?? characterRef;
        final s = core.settings;
        final lockAllowed = s.lockAllowedFor(characterRef);
        final preset = core.lock.characterSettings[characterRef];
        final proposal = core.lock.proposal;
        final hasOverrides = s.characterPermissions.containsKey(characterRef);

        return Scaffold(
          appBar: companionAppBar(
            context,
            title: Text('$name · Settings'),
          ),
          body: ListView(
            key: const Key('character-settings-list'),
            padding: const EdgeInsets.only(bottom: 32),
            children: [
              ListTile(
                leading: CharacterAvatar(characterRef: characterRef, radius: 22),
                title: Text(name, style: Theme.of(context).textTheme.titleMedium),
                subtitle: Text(characterRef, style: Theme.of(context).textTheme.bodySmall),
              ),
              const Divider(height: 1),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
                child: Text('Combination lock', style: Theme.of(context).textTheme.titleSmall),
              ),
              SwitchListTile(
                key: const Key('char-setting-lock'),
                title: Text('Allow $name to use this lock'),
                subtitle: Text(
                  '$name can suggest using the lock, decide its settings, get notified when it is locked, and control it.',
                ),
                value: lockAllowed,
                onChanged: s.characterPermissionLocked('lock') ? null : (v) => core.setCharacterPermission(characterRef, 'lock', v),
              ),
              if (preset != null)
                ListTile(
                  key: const Key('char-lock-preset'),
                  leading: const Icon(Icons.tune_outlined),
                  title: Text("$name's lock settings"),
                  subtitle: Text(_presetSummary(preset)),
                ),
              if (proposal != null && proposal.characterRef == characterRef)
                Card(
                  key: const Key('char-lock-proposal'),
                  margin: const EdgeInsets.fromLTRB(16, 4, 16, 8),
                  child: ListTile(
                    leading: const Icon(Icons.lock_clock_outlined),
                    title: Text('$name suggested using the lock'),
                    subtitle: proposal.message != null ? Text('"${proposal.message}"') : null,
                    trailing: FilledButton(
                      onPressed: () => Navigator.of(context).push(
                        MaterialPageRoute<void>(builder: (_) => LockScreen(characterRef: characterRef)),
                      ),
                      child: const Text('Review'),
                    ),
                  ),
                ),
              if (core.widgetPages case final pages? when pages.visible.any((p) => p.characterRef == characterRef))
                ListTile(
                  key: const Key('open-character-widgets'),
                  leading: const Icon(Icons.widgets_outlined),
                  title: Text("$name's widgets"),
                  subtitle: const Text('Pages to open full screen'),
                  trailing: const Icon(Icons.chevron_right),
                  onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => WidgetPagesScreen(characterRef: characterRef))),
                ),
              ListTile(
                key: const Key('open-character-lock'),
                leading: const Icon(Icons.lock_outline),
                title: const Text('Open lock'),
                subtitle: Text(_lockSummary(core)),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => Navigator.of(context).push(
                  MaterialPageRoute<void>(builder: (_) => LockScreen(characterRef: characterRef)),
                ),
              ),
              const Divider(height: 1),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 14, 16, 4),
                child: Row(children: [
                  Expanded(child: Text('Permissions', style: Theme.of(context).textTheme.titleSmall)),
                  if (hasOverrides && !s.overridesLocked)
                    TextButton(
                      key: const Key('char-perms-reset'),
                      onPressed: () => core.clearCharacterPermissions(characterRef),
                      child: const Text('Reset to defaults'),
                    ),
                ]),
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'notifications',
                title: 'Notifications',
                subtitle: 'Show notifications with buttons on this phone.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'calendar',
                title: 'Calendar',
                subtitle: 'Sync events to the calendar on this phone.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'audio',
                title: 'Audio & voice',
                subtitle: 'Play sounds, music, and speech on this phone.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'capture',
                title: 'Photo & video requests',
                subtitle: 'Ask for a photo or video from the camera.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'record',
                title: 'Voice requests',
                subtitle: 'Ask for a voice recording from the microphone.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'location',
                title: 'Location & geofences',
                subtitle: 'Read location and place arrival/departure events.',
              ),
              if (core.healthAvailable)
                _PermTile(
                  characterRef: characterRef,
                  ability: 'health',
                  title: 'Health data',
                  subtitle: 'Read steps, workouts and sleep from Health Connect.',
                ),
              _PermTile(
                characterRef: characterRef,
                ability: 'vibrate',
                title: 'Vibration patterns',
                subtitle: 'Vibrate the phone.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'alarm',
                title: 'Alarms',
                subtitle: 'Set alarms on this phone.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'focus',
                title: 'Do Not Disturb',
                subtitle: 'Turn Do Not Disturb on or off.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'wallpaper',
                title: 'Wallpaper',
                subtitle: 'Change the phone wallpaper.',
              ),
              if (core.mediaRemote != null)
                _PermTile(
                  characterRef: characterRef,
                  ability: 'media-control',
                  title: 'Music players',
                  subtitle: 'Control the music playing on this phone.',
                ),
              if (core.homeWidget != null)
                _PermTile(
                  characterRef: characterRef,
                  ability: 'widget',
                  title: 'Home screen widget',
                  subtitle: 'Show a picture and a line on the Companion widget.',
                ),
              _PermTile(
                characterRef: characterRef,
                ability: 'overlay',
                title: 'Screen overlays',
                subtitle: 'Flash or show overlays above other apps.',
              ),
              _PermTile(
                characterRef: characterRef,
                ability: 'toys',
                title: 'Bluetooth toys',
                subtitle: 'Control toys paired with this phone.',
              ),
              if (core.extras != null) ...[
                _PermTile(characterRef: characterRef, ability: 'usage', title: 'App usage', subtitle: 'See which apps you use, and when watched ones open.'),
                _PermTile(characterRef: characterRef, ability: 'alert', title: 'Full-screen alerts', subtitle: 'Alerts with buttons, over the lock screen too.'),
                _PermTile(characterRef: characterRef, ability: 'system-settings', title: 'System settings', subtitle: 'Brightness, screen timeout, ringtone and notification sound.'),
                _PermTile(characterRef: characterRef, ability: 'torch', title: 'Torch', subtitle: 'Blink the camera light.'),
                _PermTile(characterRef: characterRef, ability: 'screenshot', title: 'Screenshots', subtitle: 'Ask for a screenshot (Android asks you each time).'),
                _PermTile(characterRef: characterRef, ability: 'app-block', title: 'App blocking', subtitle: 'Keep you out of chosen apps for a while.'),
              ],
            ],
          ),
        );
      },
    );
  }
}

String _presetSummary(LockPreset p) {
  final parts = <String>[];
  if (p.unlockAt != null) {
    parts.add(p.hidden ? 'Unlock time hidden' : 'Unlocks ${lockDateTime(p.unlockAt!)}');
  } else if (p.initialMs != null) {
    parts.add(p.hidden ? 'Initial time hidden' : 'Initial: ${lockDuration(p.initialMs!)}');
    if (p.minMs != p.maxMs) parts.add('Range: ${lockDuration(p.minMs)} – ${lockDuration(p.maxMs)}');
  } else {
    parts.add(p.minMs == p.maxMs ? lockDuration(p.minMs) : '${lockDuration(p.minMs)} – ${lockDuration(p.maxMs)}');
  }
  parts.add(p.hidden ? 'Timer hidden' : 'Timer visible');
  if (p.requireKeyholder) parts.add('Wait for keyholder');
  return parts.join(' · ');
}

String _lockSummary(Companion core) {
  final lock = core.lock;
  final s = lock.session;
  if (s != null) {
    final now = lock.now();
    return switch (s.state(now)) {
      LockPhase.unlockable => 'Ready to unlock',
      LockPhase.waiting => 'Waiting for keyholder to release',
      LockPhase.hygiene => 'Open for hygiene',
      LockPhase.locked => s.hidden ? 'Locked · time hidden' : 'Locked · ${lockDuration(s.effectiveEndsAt(now) - now)} left',
    };
  }
  if (lock.setup != null) return 'Setting up combination';
  if (lock.config case final c?) return 'Unlocked · ${c.name} (${c.digits} digits)';
  return 'Not set up yet';
}

class _PermTile extends StatelessWidget {
  const _PermTile({
    required this.characterRef,
    required this.ability,
    required this.title,
    required this.subtitle,
  });

  final String characterRef;
  final String ability;
  final String title;
  final String subtitle;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final allowed = core.settings.abilityAllowedFor(characterRef, ability);
    final locked = core.settings.characterPermissionLocked(ability);
    return SwitchListTile(
      key: Key('char-perm-$ability'),
      title: Text(title),
      subtitle: locked ? Column(crossAxisAlignment: CrossAxisAlignment.start, children: [Text(subtitle), const ManagedNote()]) : Text(subtitle),
      value: allowed,
      onChanged: locked ? null : (v) async {
        final messenger = ScaffoldMessenger.of(context);
        final ok = await core.setCharacterPermission(characterRef, ability, v);
        if (!ok && v && context.mounted) {
          messenger.showSnackBar(SnackBar(content: Text('Could not enable $title.')));
        }
      },
    );
  }
}
