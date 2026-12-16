/// Settings → "What the desktop may do on this phone": a switch per ability, the vibration cap,
/// and shortcuts to the system screens that grant Do Not Disturb and overlay access.
library;

import 'package:material_ui/material_ui.dart';

import '../abilities/vibrate.dart';
import '../core/companion.dart';
import '../device/phone_extras.dart';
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

/// The longest one app block may last, as the user may set it.
const appBlockCapChoices = [15 * 60000, 30 * 60000, 3600000, 2 * 3600000, 4 * 3600000, 8 * 3600000];

String _duration(int ms) => ms < 3600000 ? '${ms ~/ 60000} min' : '${ms ~/ 3600000} h';

/// Says what a permission is for, then opens the system screen where it is granted.
Future<void> askExtrasPermission(BuildContext context, Companion core, ExtrasScreen screen, String title, String why) async {
  final extras = core.extras;
  if (extras == null) return;
  final go = await showDialog<bool>(
    context: context,
    builder: (context) => AlertDialog(
      title: Text(title),
      content: Text(why),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(false), child: const Text('Not now')),
        FilledButton(onPressed: () => Navigator.of(context).pop(true), child: const Text('Open settings')),
      ],
    ),
  );
  if (go == true) await extras.open(screen);
}

/// What each permission is for, as the dialog and the "needs" line say it.
const usageWhy = 'Android lists the apps you use only to apps with "Usage access". It is used only to tell characters how long you spent in which apps, and when an app they watch opens.';
const alertsWhy = 'Full-screen alerts need "Full-screen notifications". It is used only for alerts characters send, with their buttons, over the lock screen too.';
const systemSettingsWhy = 'Brightness, the screen timeout and your ringtone need "Modify system settings". Each change is put back afterwards, on restore, or on Stop.';
const appBlockWhy = 'Blocking apps needs Companion\'s accessibility service. It only sees which app comes to the front, to send a blocked one back home. Stop, driving and your time limit always end a block.\n\n'
    'If Android says the setting is restricted: open App info for Companion, ⋮ → "Allow restricted settings", then try again.';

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
      if (core.extras case final extras?) ...[
        SwitchListTile(
          key: const Key('setting-usage'),
          secondary: const Icon(Icons.query_stats),
          title: const Text('App usage'),
          subtitle: const Text('Which apps you used and for how long, and when an app a character watches opens.'),
          value: s.phoneUsage,
          onChanged: unlessPinned(core, 'phoneUsage', (on) async {
            await core.setPhoneAbilities(usage: on);
            if (on && !core.phoneCaps.usageAccess && context.mounted) await askExtrasPermission(context, core, ExtrasScreen.usage, 'Allow usage access', usageWhy);
          }),
        ),
        if (s.phoneUsage && !caps.usageAccess) needs('Allow "Usage access" for Companion: it is used only for app usage.', () => extras.open(ExtrasScreen.usage)),
        SwitchListTile(
          key: const Key('setting-alerts'),
          secondary: const Icon(Icons.notification_important_outlined),
          title: const Text('Full-screen alerts'),
          subtitle: const Text('An alert with buttons that fills the screen, over the lock screen too. It rings unless the phone is silent.'),
          value: s.phoneAlerts,
          onChanged: unlessPinned(core, 'phoneAlerts', (on) async {
            await core.setPhoneAbilities(alerts: on);
            if (on && !core.phoneCaps.fullScreenIntent && context.mounted) await askExtrasPermission(context, core, ExtrasScreen.fullScreen, 'Allow full-screen alerts', alertsWhy);
          }),
        ),
        if (s.phoneAlerts && !caps.fullScreenIntent) needs('Allow "Full-screen notifications" for Companion: it is used only for these alerts.', () => extras.open(ExtrasScreen.fullScreen)),
        SwitchListTile(
          key: const Key('setting-system-settings'),
          secondary: const Icon(Icons.brightness_6_outlined),
          title: const Text('Brightness, screen timeout and ringtone'),
          subtitle: const Text('Brightness for a while, the screen kept on, a character\'s sound as ringtone or notification sound. Each is put back.'),
          value: s.phoneSystemSettings,
          onChanged: unlessPinned(core, 'phoneSystemSettings', (on) async {
            await core.setPhoneAbilities(systemSettings: on);
            if (on && !core.phoneCaps.writeSettings && context.mounted) await askExtrasPermission(context, core, ExtrasScreen.writeSettings, 'Allow modifying system settings', systemSettingsWhy);
          }),
        ),
        if (s.phoneSystemSettings && !caps.writeSettings) needs('Allow "Modify system settings" for Companion: it is used only for these changes.', () => extras.open(ExtrasScreen.writeSettings)),
        SwitchListTile(
          key: const Key('setting-torch'),
          secondary: const Icon(Icons.flashlight_on_outlined),
          title: const Text('Torch'),
          subtitle: Text(caps.torch ? 'Blink the camera light in a pattern, for up to ten minutes.' : 'This phone has no torch.'),
          value: s.phoneTorch,
          onChanged: caps.torch ? unlessPinned(core, 'phoneTorch', (on) => core.setPhoneAbilities(torch: on)) : null,
        ),
        SwitchListTile(
          key: const Key('setting-screenshot'),
          secondary: const Icon(Icons.screenshot_outlined),
          title: const Text('Screenshots'),
          subtitle: const Text('A character may ask for a screenshot. Android asks you every time, and saying no is always fine.'),
          value: s.phoneScreenshot,
          onChanged: unlessPinned(core, 'phoneScreenshot', (on) => core.setPhoneAbilities(screenshot: on)),
        ),
        SwitchListTile(
          key: const Key('setting-app-block'),
          secondary: const Icon(Icons.block),
          title: const Text('App blocking'),
          subtitle: const Text('Keeps you out of chosen apps for a while. Settings and calls are never blocked; Stop ends it.'),
          value: s.phoneAppBlock,
          onChanged: unlessPinned(core, 'phoneAppBlock', (on) async {
            await core.setPhoneAbilities(appBlock: on);
            if (on && !core.phoneCaps.appBlocker && context.mounted) await askExtrasPermission(context, core, ExtrasScreen.accessibility, 'Switch on Companion in Accessibility', appBlockWhy);
          }),
        ),
        if (s.phoneAppBlock && !caps.appBlocker) needs('Switch on Companion under Accessibility: it is used only to block apps.', () => extras.open(ExtrasScreen.accessibility)),
        if (s.phoneAppBlock)
          ListTile(
            key: const Key('setting-app-block-cap'),
            contentPadding: const EdgeInsets.only(left: 72, right: 16),
            title: const Text('Longest block'),
            trailing: DropdownButton<int>(
              value: appBlockCapChoices.contains(s.appBlockMaxMs) ? s.appBlockMaxMs : 3600000,
              items: [for (final ms in appBlockCapChoices) DropdownMenuItem(value: ms, child: Text(_duration(ms)))],
              onChanged: unlessPinned(core, 'appBlockMaxMs', (ms) => core.setPhoneAbilities(appBlockMaxMs: ms)),
            ),
          ),
      ],
    ]);
  }
}
