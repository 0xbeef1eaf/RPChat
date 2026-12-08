/// Settings → "What the desktop may do on this phone": a switch per ability, the vibration cap,
/// and shortcuts to the system screens that grant Do Not Disturb and overlay access.
library;

import 'package:material_ui/material_ui.dart';

import '../abilities/vibrate.dart';
import '../core/companion.dart';
import 'common.dart';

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
        title: Text('What the desktop may do on this phone'),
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
        onChanged: caps.wallpaper ? unlessPinned(core, 'phoneWallpaper', (on) => core.setPhoneAbilities(wallpaper: on)) : null,
      ),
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
        subtitle: const Text('A picture or words over other apps for a few seconds. Never during a call.'),
        value: s.phoneOverlay,
        onChanged: unlessPinned(core, 'phoneOverlay', (on) => core.setPhoneAbilities(overlay: on)),
      ),
      if (s.phoneOverlay && !caps.canDrawOverlays) needs('Allow "Display over other apps" for Companion.', () => core.phone.openOverlaySettings()),
    ]);
  }
}
