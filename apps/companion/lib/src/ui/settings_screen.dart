import 'package:local_auth/local_auth.dart';
import 'package:material_ui/material_ui.dart';

import '../device/app_updater.dart';
import '../sensors/phone_sensors.dart';
import 'common.dart';
import 'location_settings.dart';
import 'lock_screen.dart';
import 'phone_actions_settings.dart';
import 'policy_card.dart';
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

String _mediaText(bool on, MediaMode mode) {
  const base = 'Tell the server what music, videos or podcasts are playing on this phone.';
  if (!on) return base;
  return switch (mode) {
    MediaMode.active => '$base Reads active media sessions.',
    MediaMode.noPermission => 'Needs notification access to read active media sessions.',
    MediaMode.off => base,
  };
}

String _phoneNotificationsText(bool on, NotificationForwardMode mode) {
  const base = 'Forward notifications from other apps on this phone to characters on the server.';
  if (!on) return base;
  return switch (mode) {
    NotificationForwardMode.active => '$base Characters receive them as events and can read active notifications.',
    NotificationForwardMode.noPermission => 'Needs notification access in Android settings.',
    NotificationForwardMode.off => base,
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
        listenable: Listenable.merge([core, core.settings, core.updater]),
        builder: (context, _) {
          final s = core.settings;
          return ListView(children: [
            if (core.policy.active || core.deviceOwnerState.owner) const PolicyCard(),
            if (core.isIos)
              ListTile(
                key: const Key('setting-push'),
                title: const Text('Push'),
                subtitle: Text(core.pushToken == null
                    ? 'Off: this phone has no push token yet. Allow notifications for Companion in iOS Settings, then open the app again.'
                    : 'On. While the app is closed, your server sends "New message" and the app fetches the text.'),
              )
            else
              SwitchListTile(
                key: const Key('setting-service'),
                title: const Text('Stay connected in the background'),
                subtitle: const Text('Keeps a quiet "Connected" notification so messages arrive while the app is closed.'),
                value: s.serviceEnabled,
                onChanged: unlessPinned(core, 'serviceEnabled', core.setServiceEnabled),
              ),
            SwitchListTile(
              key: const Key('setting-desktop-notifications'),
              title: const Text('Notifications from the server'),
              subtitle: const Text('Characters can send notifications with buttons to this phone.'),
              value: s.desktopNotifications,
              onChanged: unlessPinned(core, 'desktopNotifications', core.setDesktopNotifications),
            ),
            const LocationSettings(),
            SwitchListTile(
              key: const Key('setting-todo-reminders'),
              title: const Text('To-do reminders'),
              subtitle: const Text('A notification when a to-do item is due. It shows the discreet title when the character set one.'),
              value: s.todoReminders,
              onChanged: unlessPinned(core, 'todoReminders', core.setTodoReminders),
            ),
            SwitchListTile(
              key: const Key('setting-driving'),
              title: const Text('Tell the server when I drive'),
              subtitle: Text(_drivingText(s.drivingDetection, core.drivingMode)),
              value: s.drivingDetection,
              onChanged: unlessPinned(core, 'drivingDetection', core.setDrivingDetection),
            ),
            if (!core.isIos) ...[
              SwitchListTile(
                key: const Key('setting-media-playback'),
                title: const Text('Report media playback'),
                subtitle: Text(_mediaText(s.mediaPlayback, core.mediaMode)),
                value: s.mediaPlayback,
                onChanged: unlessPinned(core, 'mediaPlayback', core.setMediaPlayback),
              ),
              if (s.mediaPlayback && core.mediaMode == MediaMode.noPermission)
                ListTile(
                  key: const Key('setting-media-permission'),
                  dense: true,
                  contentPadding: const EdgeInsets.only(left: 72, right: 16),
                  title: Text(
                    'Allow notification access for Companion so it can see what is playing.',
                    style: TextStyle(color: Theme.of(context).colorScheme.error),
                  ),
                  trailing: TextButton(onPressed: core.openMediaSettings, child: const Text('Open settings')),
                ),
              SwitchListTile(
                key: const Key('setting-phone-notifications'),
                title: const Text('Forward phone notifications'),
                subtitle: Text(_phoneNotificationsText(s.phoneNotifications, core.phoneNotificationMode)),
                value: s.phoneNotifications,
                onChanged: unlessPinned(core, 'phoneNotifications', core.setPhoneNotifications),
              ),
              if (s.phoneNotifications && core.phoneNotificationMode == NotificationForwardMode.noPermission)
                ListTile(
                  key: const Key('setting-phone-notifications-permission'),
                  dense: true,
                  contentPadding: const EdgeInsets.only(left: 72, right: 16),
                  title: Text(
                    'Allow notification access for Companion so it can forward notifications from other apps.',
                    style: TextStyle(color: Theme.of(context).colorScheme.error),
                  ),
                  trailing: TextButton(onPressed: core.openNotificationAccessSettings, child: const Text('Open settings')),
                ),
            ],
            if (core.healthAvailable)
              SwitchListTile(
                key: const Key('setting-health'),
                title: const Text('Health data'),
                subtitle: const Text('Characters can read your steps, workouts and sleep from Health Connect.'),
                value: s.health,
                onChanged: s.isPinned('health') ? null : (on) async {
                  final messenger = ScaffoldMessenger.of(context);
                  if (!await core.setHealth(on) && on) {
                    messenger.showSnackBar(const SnackBar(content: Text('Health Connect did not give access.')));
                  }
                },
              ),
            SwitchListTile(
              key: const Key('setting-calendar'),
              title: const Text('Calendars from the server'),
              subtitle: const Text("Characters can show their plans and your week in the Calendar screen."),
              value: s.calendar,
              onChanged: unlessPinned(core, 'calendar', core.setCalendarEnabled),
            ),
            SwitchListTile(
              key: const Key('setting-phone-audio'),
              title: const Text('Audio from the server'),
              subtitle: const Text('Characters can play sounds, music and their voice on this phone. Headphones only, unless you allow the speaker.'),
              value: s.phoneAudio,
              onChanged: unlessPinned(core, 'phoneAudio', core.setPhoneAudio),
            ),
            SwitchListTile(
              key: const Key('setting-audio-speaker'),
              title: const Text('Allow the speaker'),
              subtitle: const Text('Play audio out loud when no headphones are connected. Never in silent or vibrate mode.'),
              value: s.audioSpeaker,
              onChanged: s.phoneAudio ? unlessPinned(core, 'audioSpeaker', (on) => s.update(audioSpeaker: on)) : null,
            ),
            ListTile(
              key: const Key('setting-audio-cap'),
              title: Text('Volume cap: ${(s.audioVolumeCap * 100).round()}%'),
              subtitle: Slider(
                value: s.audioVolumeCap,
                min: 0.1,
                max: 1,
                divisions: 9,
                onChanged: s.phoneAudio ? unlessPinned(core, 'audioVolumeCap', (v) => s.update(audioVolumeCap: v)) : null,
              ),
            ),
            SwitchListTile(
              key: const Key('setting-camera-captures'),
              title: const Text('Photo requests'),
              subtitle: const Text("Characters can ask for a photo or video from this app's camera. You always take it and confirm it."),
              value: s.cameraCaptures,
              onChanged: unlessPinned(core, 'cameraCaptures', core.setCameraCaptures),
            ),
            SwitchListTile(
              key: const Key('setting-voice-requests'),
              title: const Text('Voice requests'),
              subtitle: const Text('Characters can ask for a voice recording from this phone. You always record it and confirm it.'),
              value: s.voiceRequests,
              onChanged: unlessPinned(core, 'voiceRequests', core.setVoiceRequests),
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
              onChanged: unlessPinned(core, 'privateKeyboard', (on) => s.update(privateKeyboard: on)),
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
            if (!core.isIos) _AppUpdateTile(updater: core.updater),
            ListTile(
              title: const Text('Server'),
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
            if (core.paired && !core.canUnpair)
              const ListTile(
                key: Key('unpair-locked'),
                leading: Icon(Icons.link_off),
                enabled: false,
                title: Text('Unpair'),
                subtitle: ManagedNote(text: 'Unpairing is disabled by the server\'s system policy.'),
              )
            else if (core.paired)
              ListTile(
                key: const Key('unpair'),
                leading: Icon(Icons.link_off, color: Theme.of(context).colorScheme.error),
                title: const Text('Unpair'),
                subtitle: const Text('Forget the server and delete the chats on this phone.'),
                onTap: () async {
                  final nav = Navigator.of(context);
                  final yes = await showDialog<bool>(
                    context: context,
                    builder: (c) => AlertDialog(
                      title: const Text('Unpair this phone?'),
                      content: const Text('Chats on this phone are deleted. Revoke the phone on the server too.'),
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

class _AppUpdateTile extends StatelessWidget {
  const _AppUpdateTile({required this.updater});
  final AppUpdater updater;

  @override
  Widget build(BuildContext context) {
    final st = updater.status;
    final subtitle = switch (st.state) {
      AppUpdateState.unsupported => 'Installed v${st.currentVersion}',
      AppUpdateState.idle => 'Installed v${st.currentVersion} · managed by server',
      AppUpdateState.checking => 'Checking for updates…',
      AppUpdateState.upToDate => 'Up to date (v${st.currentVersion})',
      AppUpdateState.available => 'v${st.latestVersion ?? '?'} available (installed v${st.currentVersion})',
      AppUpdateState.downloading =>
        'Downloading v${st.latestVersion ?? ''}… ${((st.progress ?? 0) * 100).round()}%',
      AppUpdateState.verifying => 'Verifying SHA-256 checksum…',
      AppUpdateState.installing => st.capabilities.isDeviceOwner
          ? 'Installing update silently…'
          : 'Opening Android installer…',
      AppUpdateState.needsPermission =>
        st.error ?? 'Allow "Install unknown apps" to install updates.',
      AppUpdateState.error => st.error ?? 'Update failed',
    };

    Widget? trailing;
    if (st.state == AppUpdateState.needsPermission) {
      trailing = TextButton(
        onPressed: () async {
          await updater.openInstallSettings();
        },
        child: const Text('Allow'),
      );
    } else if (st.state == AppUpdateState.available) {
      trailing = TextButton(
        onPressed: () => updater.downloadAndInstall(),
        child: const Text('Install'),
      );
    } else if (st.state == AppUpdateState.idle ||
        st.state == AppUpdateState.upToDate ||
        st.state == AppUpdateState.error) {
      trailing = TextButton(
        onPressed: () => updater.checkNow(),
        child: const Text('Check'),
      );
    }

    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        ListTile(
          key: const Key('setting-app-update'),
          leading: const Icon(Icons.system_update_outlined),
          title: const Text('App updates'),
          subtitle: Text(subtitle),
          trailing: trailing,
        ),
        if (st.state == AppUpdateState.downloading && st.progress != null)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: LinearProgressIndicator(value: st.progress),
          ),
      ],
    );
  }
}
