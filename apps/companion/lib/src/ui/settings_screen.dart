import 'package:local_auth/local_auth.dart';
import 'package:material_ui/material_ui.dart';

import '../sensors/phone_sensors.dart';
import 'common.dart';
import 'location_settings.dart';
import 'lock_screen.dart';
import 'phone_actions_settings.dart';
import 'toys_screen.dart';

String _drivingText(bool on, DrivingMode mode) {
  const base = 'While you drive, the phone refuses toys, vibration, overlays and audio.';
  if (!on) return base;
  return switch (mode) {
    DrivingMode.activity => '$base Uses activity recognition.',
    DrivingMode.speed => '$base Uses your speed while the app is open.',
    DrivingMode.noPermission => 'Needs activity recognition or location. Allow one in Android settings.',
    DrivingMode.off => base,
  };
}

class SettingsScreen extends StatelessWidget {
  const SettingsScreen({super.key});

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    return Scaffold(
      appBar: companionAppBar(context, title: const Text('Settings')),
      body: ListenableBuilder(
        listenable: Listenable.merge([core, core.settings]),
        builder: (context, _) {
          final s = core.settings;
          return ListView(children: [
            if (core.isIos)
              ListTile(
                key: const Key('setting-push'),
                title: const Text('Push'),
                subtitle: Text(core.pushToken == null
                    ? 'Off: this phone has no push token yet. Allow notifications for Companion in iOS Settings, then open the app again.'
                    : 'On. While the app is closed, your desktop sends "New message" and the app fetches the text.'),
              )
            else
              SwitchListTile(
                key: const Key('setting-service'),
                title: const Text('Stay connected in the background'),
                subtitle: const Text('Keeps a quiet "Connected" notification so messages arrive while the app is closed.'),
                value: s.serviceEnabled,
                onChanged: core.setServiceEnabled,
              ),
            SwitchListTile(
              key: const Key('setting-desktop-notifications'),
              title: const Text('Notifications from the desktop'),
              subtitle: const Text('Characters can send notifications with buttons to this phone.'),
              value: s.desktopNotifications,
              onChanged: core.setDesktopNotifications,
            ),
            const LocationSettings(),
            SwitchListTile(
              key: const Key('setting-todo-reminders'),
              title: const Text('To-do reminders'),
              subtitle: const Text('A notification when a to-do item is due. It shows the discreet title when the character set one.'),
              value: s.todoReminders,
              onChanged: core.setTodoReminders,
            ),
            SwitchListTile(
              key: const Key('setting-driving'),
              title: const Text('Tell the desktop when I drive'),
              subtitle: Text(_drivingText(s.drivingDetection, core.drivingMode)),
              value: s.drivingDetection,
              onChanged: core.setDrivingDetection,
            ),
            if (core.healthAvailable)
              SwitchListTile(
                key: const Key('setting-health'),
                title: const Text('Health data'),
                subtitle: const Text('Characters can read your steps and workouts from Health Connect.'),
                value: s.health,
                onChanged: (on) async {
                  final messenger = ScaffoldMessenger.of(context);
                  if (!await core.setHealth(on) && on) {
                    messenger.showSnackBar(const SnackBar(content: Text('Health Connect did not give access.')));
                  }
                },
              ),
            SwitchListTile(
              key: const Key('setting-calendar'),
              title: const Text('Calendars from the desktop'),
              subtitle: const Text("Characters can show their plans and your week in the Calendar screen."),
              value: s.calendar,
              onChanged: core.setCalendarEnabled,
            ),
            SwitchListTile(
              key: const Key('setting-phone-audio'),
              title: const Text('Audio from the desktop'),
              subtitle: const Text('Characters can play sounds, music and their voice on this phone. Headphones only, unless you allow the speaker.'),
              value: s.phoneAudio,
              onChanged: core.setPhoneAudio,
            ),
            SwitchListTile(
              key: const Key('setting-audio-speaker'),
              title: const Text('Allow the speaker'),
              subtitle: const Text('Play desktop audio out loud when no headphones are connected. Never in silent or vibrate mode.'),
              value: s.audioSpeaker,
              onChanged: s.phoneAudio ? (on) => s.update(audioSpeaker: on) : null,
            ),
            ListTile(
              key: const Key('setting-audio-cap'),
              title: Text('Volume cap: ${(s.audioVolumeCap * 100).round()}%'),
              subtitle: Slider(
                value: s.audioVolumeCap,
                min: 0.1,
                max: 1,
                divisions: 9,
                onChanged: s.phoneAudio ? (v) => s.update(audioVolumeCap: v) : null,
              ),
            ),
            SwitchListTile(
              key: const Key('setting-camera-captures'),
              title: const Text('Photo requests'),
              subtitle: const Text("Characters can ask for a photo or video from this app's camera. You always take it and confirm it."),
              value: s.cameraCaptures,
              onChanged: core.setCameraCaptures,
            ),
            SwitchListTile(
              key: const Key('setting-lock'),
              title: const Text('App lock'),
              subtitle: const Text('Ask for your fingerprint, face or phone PIN when the app opens.'),
              value: s.appLock,
              onChanged: (on) async {
                final messenger = ScaffoldMessenger.of(context);
                if (on) {
                  final auth = LocalAuthentication();
                  final ok = await auth.isDeviceSupported() &&
                      await auth.authenticate(localizedReason: 'Confirm to turn on the app lock');
                  if (!ok) {
                    messenger.showSnackBar(const SnackBar(content: Text('Set a screen lock on the phone first.')));
                    return;
                  }
                }
                await s.update(appLock: on);
              },
            ),
            SwitchListTile(
              key: const Key('setting-private-keyboard'),
              title: const Text('Private keyboard'),
              subtitle: const Text("Ask the keyboard not to learn or suggest from what you type here (Gboard's incognito mode). Keyboards that ignore the request still learn."),
              value: s.privateKeyboard,
              onChanged: (on) => s.update(privateKeyboard: on),
            ),
            const Divider(),
            PhoneActionsSettings(core: core),
            ToysSettingsTile(core: core),
            ListTile(
              key: const Key('setting-combination-lock'),
              leading: const Icon(Icons.lock_outline),
              title: const Text('Combination lock'),
              subtitle: const Text('Set up your lock, manage an active session, or use emergency release.'),
              trailing: const Icon(Icons.chevron_right),
              onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => const LockScreen())),
            ),
            const Divider(),
            ListTile(
              title: const Text('Desktop'),
              subtitle: Text(core.pairing?.name ?? 'Not paired'),
            ),
            ListTile(
              title: const Text('Waiting to send'),
              subtitle: Text('${core.queuedCount}'),
            ),
            ListTile(
              title: const Text('This phone'),
              subtitle: Text(core.identity.deviceId),
            ),
            if (core.paired)
              ListTile(
                key: const Key('unpair'),
                leading: Icon(Icons.link_off, color: Theme.of(context).colorScheme.error),
                title: const Text('Unpair'),
                subtitle: const Text('Forget the desktop and delete the chats on this phone.'),
                onTap: () async {
                  final nav = Navigator.of(context);
                  final yes = await showDialog<bool>(
                    context: context,
                    builder: (c) => AlertDialog(
                      title: const Text('Unpair this phone?'),
                      content: const Text('Chats on this phone are deleted. Revoke the phone on the desktop too.'),
                      actions: [
                        TextButton(onPressed: () => Navigator.pop(c, false), child: const Text('Cancel')),
                        TextButton(onPressed: () => Navigator.pop(c, true), child: const Text('Unpair')),
                      ],
                    ),
                  );
                  if (yes == true) {
                    await core.unpair();
                    nav.popUntil((r) => r.isFirst);
                  }
                },
              ),
          ]);
        },
      ),
    );
  }
}
