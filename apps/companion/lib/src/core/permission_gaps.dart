/// Where the server policy turns a feature on but Android (or iOS) has not given the app the
/// permission it needs: the policy says "on", the feature still cannot work. Settings and the
/// home screen list each gap with a button that asks for the permission or opens the screen
/// where it is granted, and the policy report tells the server about them.
library;

import 'package:permission_handler/permission_handler.dart' as ph;

import '../device/phone_actions.dart';
import '../location/location_platform.dart';
import '../sensors/phone_sensors.dart';
import 'settings.dart';

/// The runtime permissions nothing else in the app watches: the camera, the microphone and exact alarms, plus the app's own page in the system settings.
abstract interface class RuntimePermissions {
  /// The camera is granted; null when it cannot be told.
  Future<bool?> camera();
  Future<bool> requestCamera();

  /// The microphone is granted; null when it cannot be told.
  Future<bool?> microphone();
  Future<bool> requestMicrophone();
  Future<bool> requestExactAlarms();

  /// The app's page in the system settings, for a permission the user refused for good.
  Future<void> openAppSettings();
}

/// Tests, and platforms without the plugin: nothing is known, nothing is asked.
class NoRuntimePermissions implements RuntimePermissions {
  const NoRuntimePermissions();
  @override
  Future<bool?> camera() async => null;
  @override
  Future<bool> requestCamera() async => false;
  @override
  Future<bool?> microphone() async => null;
  @override
  Future<bool> requestMicrophone() async => false;
  @override
  Future<bool> requestExactAlarms() async => false;
  @override
  Future<void> openAppSettings() async {}
}

class PlatformRuntimePermissions implements RuntimePermissions {
  const PlatformRuntimePermissions();

  @override
  Future<bool?> camera() async => ph.Permission.camera.isGranted;

  @override
  Future<bool> requestCamera() async {
    // The microphone too, for clips; a photo needs the camera only.
    final r = await [ph.Permission.camera, ph.Permission.microphone].request();
    return r[ph.Permission.camera]?.isGranted ?? false;
  }

  @override
  Future<bool?> microphone() async => ph.Permission.microphone.isGranted;

  @override
  Future<bool> requestMicrophone() async => (await ph.Permission.microphone.request()).isGranted;

  @override
  Future<bool> requestExactAlarms() async => (await ph.Permission.scheduleExactAlarm.request()).isGranted;

  @override
  Future<void> openAppSettings() async {
    await ph.openAppSettings();
  }
}

/// What the app last saw of each permission. Null: not known (yet), and never a gap.
class PermissionState {
  const PermissionState({
    this.notifications,
    this.location,
    this.driving,
    this.media,
    this.notificationAccess,
    this.healthInstalled,
    this.health,
    this.healthSleep,
    this.caps,
    this.camera,
    this.microphone,
    this.bluetooth,
  });

  static const unknown = PermissionState();

  final bool? notifications;
  final LocationAccess? location;
  final DrivingMode? driving;
  final MediaMode? media;
  final NotificationForwardMode? notificationAccess;
  final bool? healthInstalled;
  final bool? health;

  /// Sleep sessions may be read too. False for access given before sleep was added: asked again.
  final bool? healthSleep;
  final PhoneCaps? caps;
  final bool? camera;
  final bool? microphone;
  final bool? bluetooth;
}

/// How a gap is fixed.
enum PermissionFix {
  notifications,
  location,
  backgroundLocation,
  activityRecognition,
  notificationAccess,
  health,
  doNotDisturb,
  overlay,
  exactAlarms,
  camera,
  microphone,
  bluetooth,
  usageAccess,
  fullScreenAlerts,
  writeSettings,
  accessibility,
}

/// One feature the policy turns on that cannot work for want of a permission.
class PermissionGap {
  const PermissionGap({required this.setting, required this.title, required this.problem, this.fix, this.fixLabel = 'Allow'});

  /// The pinned setting (a field of [Settings]).
  final String setting;

  /// What the policy turned on, as Settings names it.
  final String title;

  /// One sentence: what is missing.
  final String problem;

  /// Null when the app cannot fix it (the phone lacks the feature).
  final PermissionFix? fix;
  final String fixLabel;

  /// For the policy report: "Title: problem".
  String get line => '$title: $problem';
}

/// Pure: the gaps between what [settings] is pinned to and what [p] says is granted.
List<PermissionGap> policyPermissionGaps(Settings settings, PermissionState p, {bool ios = false}) {
  bool on(String key) => settings.pinnedValue(key) == true;
  final caps = p.caps;
  final gaps = <PermissionGap>[];

  if (p.notifications == false) {
    final needing = [
      if (on('desktopNotifications')) ('desktopNotifications', 'Notifications from the server'),
      if (on('todoReminders')) ('todoReminders', 'To-do reminders'),
      if (!ios && on('serviceEnabled')) ('serviceEnabled', 'Stay connected in the background'),
    ];
    if (needing.isNotEmpty) {
      gaps.add(PermissionGap(
        setting: needing.first.$1,
        title: needing.map((n) => n.$2).join(', '),
        problem: 'Companion is not allowed to show notifications.',
        fix: PermissionFix.notifications,
      ));
    }
  }
  if (on('location')) {
    if (p.location == LocationAccess.denied) {
      gaps.add(const PermissionGap(setting: 'location', title: 'Location', problem: 'Companion has no location access.', fix: PermissionFix.location));
    } else if (p.location == LocationAccess.whileInUse) {
      gaps.add(const PermissionGap(
        setting: 'location',
        title: 'Location',
        problem: 'Geofences need location access "all the time"; Companion only has it while in use.',
        fix: PermissionFix.backgroundLocation,
        fixLabel: 'Allow all the time',
      ));
    }
  }
  if (on('drivingDetection') && p.driving == DrivingMode.noPermission) {
    gaps.add(const PermissionGap(
      setting: 'drivingDetection',
      title: 'Tell the server when I drive',
      problem: 'Needs activity recognition (or location) and Companion has neither.',
      fix: PermissionFix.activityRecognition,
    ));
  }
  if (on('mediaPlayback') && p.media == MediaMode.noPermission) {
    gaps.add(const PermissionGap(
      setting: 'mediaPlayback',
      title: 'Report media playback',
      problem: 'Companion has no notification access, so it cannot see what is playing.',
      fix: PermissionFix.notificationAccess,
      fixLabel: 'Open settings',
    ));
  }
  if (on('phoneNotifications') && p.notificationAccess == NotificationForwardMode.noPermission) {
    gaps.add(const PermissionGap(
      setting: 'phoneNotifications',
      title: 'Forward phone notifications',
      problem: 'Companion has no notification access, so it cannot read other apps\' notifications.',
      fix: PermissionFix.notificationAccess,
      fixLabel: 'Open settings',
    ));
  }
  if (on('health')) {
    if (p.healthInstalled == false) {
      gaps.add(const PermissionGap(setting: 'health', title: 'Health data', problem: 'Health Connect is not installed on this phone.'));
    } else if (p.health == false) {
      gaps.add(const PermissionGap(setting: 'health', title: 'Health data', problem: 'Health Connect has not given Companion access to steps and workouts.', fix: PermissionFix.health));
    } else if (p.health == true && p.healthSleep == false) {
      gaps.add(const PermissionGap(setting: 'health', title: 'Health data', problem: 'Health Connect has not given Companion access to sleep.', fix: PermissionFix.health));
    }
  }
  if (on('phoneFocus') && caps?.policyAccess == false) {
    gaps.add(const PermissionGap(setting: 'phoneFocus', title: 'Do Not Disturb', problem: 'Companion has no Do Not Disturb access.', fix: PermissionFix.doNotDisturb, fixLabel: 'Open settings'));
  }
  if (on('phoneOverlay') && caps?.canDrawOverlays == false) {
    gaps.add(const PermissionGap(setting: 'phoneOverlay', title: 'Overlays', problem: 'Companion may not display over other apps.', fix: PermissionFix.overlay, fixLabel: 'Open settings'));
  }
  if (on('phoneAlarms') && caps?.exactAlarms == false) {
    gaps.add(const PermissionGap(setting: 'phoneAlarms', title: 'Alarms', problem: 'Companion may not set exact alarms.', fix: PermissionFix.exactAlarms));
  }
  if (on('phoneWallpaper') && caps?.wallpaper == false) {
    gaps.add(const PermissionGap(setting: 'phoneWallpaper', title: 'Wallpaper', problem: 'This phone does not let apps change the wallpaper.'));
  }
  if (on('phoneUsage') && caps?.usageAccess == false) {
    gaps.add(const PermissionGap(setting: 'phoneUsage', title: 'App usage', problem: 'Companion has no usage access.', fix: PermissionFix.usageAccess, fixLabel: 'Open settings'));
  }
  if (on('phoneAlerts') && caps?.fullScreenIntent == false) {
    gaps.add(const PermissionGap(setting: 'phoneAlerts', title: 'Full-screen alerts', problem: 'Companion may not show full-screen notifications.', fix: PermissionFix.fullScreenAlerts, fixLabel: 'Open settings'));
  }
  if (on('phoneSystemSettings') && caps?.writeSettings == false) {
    gaps.add(const PermissionGap(setting: 'phoneSystemSettings', title: 'Brightness, screen timeout and ringtone', problem: 'Companion may not modify system settings.', fix: PermissionFix.writeSettings, fixLabel: 'Open settings'));
  }
  if (on('phoneTorch') && caps?.torch == false) {
    gaps.add(const PermissionGap(setting: 'phoneTorch', title: 'Torch', problem: 'This phone has no torch.'));
  }
  if (on('phoneAppBlock') && caps?.appBlocker == false) {
    gaps.add(const PermissionGap(setting: 'phoneAppBlock', title: 'App blocking', problem: 'Companion\'s accessibility service is off.', fix: PermissionFix.accessibility, fixLabel: 'Open settings'));
  }
  if (on('cameraCaptures') && p.camera == false) {
    gaps.add(const PermissionGap(setting: 'cameraCaptures', title: 'Photo requests', problem: 'Companion has no camera access.', fix: PermissionFix.camera));
  }
  if (on('voiceRequests') && p.microphone == false) {
    gaps.add(const PermissionGap(setting: 'voiceRequests', title: 'Voice requests', problem: 'Companion has no microphone access.', fix: PermissionFix.microphone));
  }
  if (on('phoneToys') && p.bluetooth == false) {
    gaps.add(const PermissionGap(setting: 'phoneToys', title: 'Toys', problem: 'Companion has no Bluetooth (nearby devices) access.', fix: PermissionFix.bluetooth));
  }
  return gaps;
}
