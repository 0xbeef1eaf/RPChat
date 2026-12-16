/// Settings → "What the desktop may do on this phone": a switch per ability, the vibration cap,
/// and shortcuts to the system screens that grant Do Not Disturb and overlay access.
library;

import 'package:material_ui/material_ui.dart';

import '../abilities/vibrate.dart';
import '../core/companion.dart';
import 'common.dart';

/// Explains why the wallpaper needs "All files access", then opens the system screen for it.
Future<void> askWallpaperFileAccess(BuildContext context, Companion core) async {
  final go = await showDialog<bool>(
    context: context,
    builder: (context) => AlertDialog(
      title: const Text('Save your wallpaper first'),
      content: const Text('Android only lets the app read your current wallpaper with "All files access". '
          'It is used only to save your own wallpaper before a change and put it back afterwards. '
          'Without it the app does not change your wallpaper.'),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Not now')),
        FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('Open settings')),
      ],
    ),
  );
  if (go == true) await core.phone.openWallpaperFileAccess();
}

class PhoneActionsSettings extends StatelessWidget {
  const PhoneActionsSettings({super.key, required this.core});

  final Companion core;

  @override
  Widget build(BuildContext context) {
    final s = core.settings;
    final caps = core.phoneCaps;
    final cs = Theme.of(context).colorScheme;
    Widget needs(String text, VoidCallback open) => ListTile(
          dense: true,
          contentPadding: const EdgeInsets.only(left: 72, right: 16),
          title: Text(text, style: TextStyle(color: cs.error)),
          trailing: TextButton(onPressed: open, child: const Text('Open settings')),
        );
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      const ListTile(
        title: Text('What the server may do on this phone'),
        subtitle: Text('Each one is off until you turn it on. Nothing here runs while you are driving. Stop undoes all of it.'),
      ),
      SwitchListTile(
        key: const Key('setting-vibrate'),
        secondary: const Icon(Icons.vibration),
        title: const Text('Vibration patterns'),
        subtitle: Text(caps.hasVibrator ? 'Short patterns on the phone\'s vibrator.' : 'This phone has no vibrator.'),
        value: s.phoneVibrate,
        onChanged: caps.hasVibrator ? unlessPinned(core, 'phoneVibrate', (on) => core.setPhoneAbilities(vibrate: on)) : null,
      ),
      if (s.phoneVibrate)
        ListTile(
          key: const Key('setting-vibrate-cap'),
          contentPadding: const EdgeInsets.only(left: 72, right: 16),
          title: const Text('Longest vibration'),
          trailing: DropdownButton<int>(
            value: vibrateCapChoices.contains(s.vibrateMaxMs) ? s.vibrateMaxMs : 60000,
            items: [for (final ms in vibrateCapChoices) DropdownMenuItem(value: ms, child: Text('${ms ~/ 1000} s'))],
            onChanged: unlessPinned(core, 'vibrateMaxMs', (ms) => core.setPhoneAbilities(vibrateMaxMs: ms)),
          ),
        ),
      SwitchListTile(
        key: const Key('setting-alarms'),
        secondary: const Icon(Icons.alarm),
        title: const Text('Alarms'),
        subtitle: const Text('One-off alarms, up to a week ahead. They ring from this app.'),
        value: s.phoneAlarms,
        onChanged: unlessPinned(core, 'phoneAlarms', (on) => core.setPhoneAbilities(alarms: on)),
      ),
      SwitchListTile(
        key: const Key('setting-focus'),
        secondary: const Icon(Icons.do_not_disturb_on_outlined),
        title: const Text('Do Not Disturb'),
        subtitle: const Text('Turns on "priority only" for a while, then turns it back off.'),
        value: s.phoneFocus,
        onChanged: unlessPinned(core, 'phoneFocus', (on) => core.setPhoneAbilities(focus: on)),
      ),
      if (s.phoneFocus && !caps.policyAccess) needs('Allow Do Not Disturb access for Companion.', () => core.phone.openPolicySettings()),
      SwitchListTile(
        key: const Key('setting-wallpaper'),
        secondary: const Icon(Icons.wallpaper),
        title: const Text('Wallpaper'),
        subtitle: const Text('Your wallpaper is saved first and put back on restore or Stop.'),
        value: s.phoneWallpaper,
        onChanged: caps.wallpaper
            ? unlessPinned(core, 'phoneWallpaper', (on) async {
                await core.setPhoneAbilities(wallpaper: on);
                if (on && !core.phoneCaps.wallpaperFileAccess && context.mounted) await askWallpaperFileAccess(context, core);
              })
            : null,
      ),
      if (s.phoneWallpaper && !caps.wallpaperFileAccess)
        needs('Allow "All files access" so your own wallpaper can be saved and put back. Until then it is not changed.', () => core.phone.openWallpaperFileAccess()),
      if (s.phoneWallpaper)
        SwitchListTile(
          key: const Key('setting-wallpaper-lock'),
          contentPadding: const EdgeInsets.only(left: 72, right: 16),
          title: const Text('Lock screen too'),
          subtitle: const Text('Anyone near the phone sees the lock screen.'),
          value: s.wallpaperLockScreen,
          onChanged: unlessPinned(core, 'wallpaperLockScreen', (on) => core.setPhoneAbilities(wallpaperLockScreen: on)),
        ),
      SwitchListTile(
        key: const Key('setting-overlay'),
        secondary: const Icon(Icons.flash_on_outlined),
        title: const Text('Overlays'),
        subtitle: const Text('Pictures, muted clips or words over other apps, and a small video you can drag and close. Never during a call.'),
        value: s.phoneOverlay,
        onChanged: unlessPinned(core, 'phoneOverlay', (on) => core.setPhoneAbilities(overlay: on)),
      ),
      if (s.phoneOverlay && !caps.canDrawOverlays) needs('Allow "Display over other apps" for Companion.', () => core.phone.openOverlaySettings()),
      if (core.mediaRemote != null)
        SwitchListTile(
          key: const Key('setting-media-control'),
          secondary: const Icon(Icons.queue_music),
          title: const Text('Control music players'),
          subtitle: const Text('Play, pause, skip and set the volume of the music playing here, and open music links. Never during a call. Needs notification access.'),
          value: s.phoneMediaControl,
          onChanged: unlessPinned(core, 'phoneMediaControl', (on) => core.setPhoneAbilities(mediaControl: on)),
        ),
      if (core.homeWidget != null) ...[
        SwitchListTile(
          key: const Key('setting-widget'),
          secondary: const Icon(Icons.widgets_outlined),
          title: const Text('Home screen widget'),
          subtitle: const Text('Characters may put a picture and a line on the Companion widget, once you place it from your launcher.'),
          value: s.phoneWidget,
          onChanged: unlessPinned(core, 'phoneWidget', (on) => core.setPhoneAbilities(widget: on)),
        ),
        if (s.phoneWidget)
          SwitchListTile(
            key: const Key('setting-neutral-widget'),
            contentPadding: const EdgeInsets.only(left: 72, right: 16),
            title: const Text('Neutral widget'),
            subtitle: const Text('Anyone can see your home screen: show a neutral card instead of pictures and words.'),
            value: s.neutralWidget,
            onChanged: unlessPinned(core, 'neutralWidget', (on) => core.setPhoneAbilities(neutralWidget: on)),
          ),
      ],
    ]);
  }
}
