import 'dart:async';
import 'dart:convert';
import 'dart:io' hide Platform;

import 'package:companion/src/toys/ble.dart';
import 'package:companion/src/audio/audio_platform.dart';
import 'package:companion/src/chat/blob_cache.dart';
import 'package:companion/src/core/companion.dart';
import 'package:companion/src/core/companion_policy.dart';
import 'package:companion/src/core/permission_gaps.dart';
import 'package:companion/src/device/device_bridge.dart';
import 'package:companion/src/device/device_owner.dart';
import 'package:companion/src/location/location_service.dart';
import 'package:companion/src/health/health_source.dart';
import 'package:companion/src/device/phone_actions.dart';
import 'package:companion/src/device/phone_extras.dart';
import 'package:flutter/services.dart' show PlatformException;
import 'package:companion/src/media/media.dart';
import 'package:companion/src/notify/notices.dart';
import 'package:companion/src/pairing/pairing.dart';
import 'package:companion/src/protocol/connection.dart';
import 'package:companion/src/sensors/phone_sensors.dart';
import 'package:companion/src/sensors/sensor_bridge.dart';
import 'package:companion/src/sensors/speed_source.dart';
import 'package:companion/src/store/store.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'fake_desktop.dart';

class FakeNotifier implements Notifier {
  final List<MessageNotice> messages = [];
  final List<DesktopNotice> desktop = [];
  final List<String> cancelled = [];
  final List<String> cancelledCharacters = [];
  bool allowed = true;
  void Function(NoticeTap)? onTap;
  NoticeTap? launch;

  @override
  Future<void> init(void Function(NoticeTap tap) onTap) async => this.onTap = onTap;
  @override
  Future<bool> permitted() async => allowed;
  @override
  Future<bool> requestPermission() async => allowed;
  @override
  Future<void> showMessage(MessageNotice n) async => messages.add(n);
  @override
  Future<void> showDesktop(DesktopNotice n) async => desktop.add(n);
  @override
  Future<void> cancelSession(String sessionId) async => cancelled.add(sessionId);
  @override
  Future<void> cancelCharacter(String characterRef) async => cancelledCharacters.add(characterRef);
  @override
  Future<NoticeTap?> launchTap() async => launch;
}

class FakeDevice implements DeviceBridge {
  final events$ = StreamController<DeviceEvent>.broadcast();
  final List<SafeStopSource> queued = [];
  final List<bool> service = [];
  final List<String> status = [];

  /// iOS: the platform it reports, the token it hands out, and the pushDone calls.
  Platform platform = Platform.android;
  PushToken? push;
  final List<({bool synced, bool shown})> pushDones = [];

  @override
  Stream<DeviceEvent> get events => events$.stream;
  @override
  Future<DeviceInfo> info() async =>
      platform == Platform.ios ? const DeviceInfo(model: 'iPhone', appVersion: '0.1.0', platform: Platform.ios) : const DeviceInfo(model: 'Pixel 9', appVersion: '0.1.0');
  @override
  Future<DeviceState> state() async => const DeviceState(screenOn: true, battery: Battery(level: 0.5, charging: false));
  @override
  Future<List<SafeStopSource>> takeQueuedStops() async {
    final l = [...queued];
    queued.clear();
    return l;
  }

  @override
  Future<void> setServiceRunning(bool on) async => service.add(on);
  @override
  Future<void> setServiceStatus(String text) async => status.add(text);

  /// Every setStopAllowed call, in order.
  final List<bool> stopAllowed = [];
  @override
  Future<void> setStopAllowed(bool allowed) async => stopAllowed.add(allowed);
  @override
  Future<PushToken?> pushToken() async => push;
  @override
  Future<void> pushDone({required bool synced, required bool shown}) async => pushDones.add((synced: synced, shown: shown));
}

/// The Kotlin side of the phone actions, recorded.
class FakePhone implements PhoneActions {
  PhoneCaps capsNow = const PhoneCaps(
      hasVibrator: true, amplitudeControl: true, policyAccess: true, canDrawOverlays: true, exactAlarms: true, wallpaper: true, wallpaperFileAccess: true);
  final List<(List<int>, List<int>)> vibrations = [];
  int cancelledVibrations = 0;
  final Map<int, (int, String)> alarms = {};
  int silenced = 0;
  int filter = InterruptionFilter.all;
  final List<int> filters = [];
  final List<(String, String)> wallpapers = [];
  final Map<String, String> wallpaperOf = {'home': 'original-home', 'lock': 'original-lock'};
  final Map<String, String> saved = {};
  bool canSaveWallpaper = true;
  final List<String> restored = [];
  bool calling = false;
  final List<Map<String, Object?>> overlays = [];
  int hidden = 0;

  @override
  Future<PhoneCaps> caps() async => capsNow;
  @override
  Future<void> vibrate(List<int> timings, List<int> amplitudes) async => vibrations.add((timings, amplitudes));
  @override
  Future<void> cancelVibration() async => cancelledVibrations++;
  @override
  Future<void> setAlarm({required int id, required int atMs, required String label}) async => alarms[id] = (atMs, label);
  @override
  Future<void> cancelAlarm(int id) async => alarms.remove(id);
  @override
  Future<void> silenceAlarm() async => silenced++;
  @override
  Future<int> interruptionFilter() async => filter;
  @override
  Future<void> setInterruptionFilter(int f) async {
    filter = f;
    filters.add(f);
  }

  @override
  Future<void> openPolicySettings() async {}
  /// How often the overlay settings were opened; [grantOnOpen] grants it there, like a user would.
  int overlaySettingsOpened = 0;
  bool grantOnOpen = false;
  @override
  Future<void> openOverlaySettings() async {
    overlaySettingsOpened++;
    if (grantOnOpen) {
      capsNow = PhoneCaps(
          hasVibrator: capsNow.hasVibrator,
          amplitudeControl: capsNow.amplitudeControl,
          policyAccess: capsNow.policyAccess,
          canDrawOverlays: true,
          exactAlarms: capsNow.exactAlarms,
          wallpaper: capsNow.wallpaper,
          wallpaperFileAccess: capsNow.wallpaperFileAccess);
    }
  }
  @override
  Future<bool> saveWallpaper(String screen) async {
    if (!canSaveWallpaper) return false;
    saved[screen] = wallpaperOf[screen]!;
    return true;
  }

  @override
  Future<void> setWallpaper(String path, String screen) async {
    wallpapers.add((path, screen));
    for (final s in screen == 'both' ? ['home', 'lock'] : [screen]) {
      wallpaperOf[s] = path;
    }
  }

  @override
  Future<String> restoreWallpaper(String screen) async {
    restored.add(screen);
    final s = saved.remove(screen);
    if (s == null) return 'unknown';
    wallpaperOf[screen] = s;
    return 'saved';
  }

  int wallpaperFileAccessOpened = 0;
  @override
  Future<void> openWallpaperFileAccess() async => wallpaperFileAccessOpened++;

  @override
  Future<bool> inCall() async => calling;
  /// What showOverlay closes to stay at ten windows.
  List<String> evict = const [];
  @override
  Future<List<String>> showOverlay({
    String? id,
    String? characterRef,
    String? imagePath,
    String? videoPath,
    String? text,
    required int durationMs,
    required double opacity,
    OverlayPlacement? placement,
    bool tapToClose = false,
    bool loop = true,
  }) async {
    overlays.add({
      'imagePath': imagePath,
      'text': text,
      'durationMs': durationMs,
      'opacity': opacity,
      'id': ?id,
      'videoPath': ?videoPath,
      if (placement != null) 'placement': placement.toJson(),
      if (tapToClose) 'tapToClose': true,
    });
    return evict;
  }

  final List<Map<String, Object?>> pips = [];
  @override
  Future<void> showPip({required String id, String? characterRef, required String path, required bool muted, required bool loop, OverlayPlacement? placement}) async =>
      pips.add({'id': id, 'path': path, 'muted': muted, 'loop': loop, if (placement != null) 'placement': placement.toJson()});

  final List<({String? id, String? characterRef})> hides = [];
  @override
  Future<void> hideOverlay({String? id, String? characterRef}) async {
    hidden++;
    hides.add((id: id, characterRef: characterRef));
  }

  final overlayClosedController = StreamController<OverlayClosed>.broadcast();
  @override
  Stream<OverlayClosed> get overlayClosed => overlayClosedController.stream;
}

const testTimings = ConnectionTimings(
  connectTimeout: Duration(seconds: 2),
  handshakeTimeout: Duration(seconds: 2),
  welcomeTimeout: Duration(seconds: 2),
  pairingWelcomeTimeout: Duration(seconds: 3),
  pingInterval: Duration(seconds: 20),
  pongTimeout: Duration(seconds: 5),
  slowRetry: Duration(milliseconds: 100),
);

/// A [Companion] wired to fakes and an in-memory desktop.
class Harness {
  Harness._(this.desktop, this.secrets, this.docs, this.notifier, this.device, this.core, this.tmp, this.phone);

  final FakeDesktop desktop;
  final MemorySecretStore secrets;
  final MemoryDocStore docs;
  final FakeNotifier notifier;
  final FakeDevice device;
  final Companion core;
  final Directory tmp;
  final FakePhone phone;

  static Future<Harness> create({
    bool paired = true,
    MemorySecretStore? secrets,
    MemoryDocStore? docs,
    FakeDesktop? desktop,
    LocationService Function(MemoryDocStore docs)? location,
    PushToken? iosPush,
    bool ios = false,
    PhoneSensors? sensors,
    HealthSource? health,
    AudioPlatform? audio,
    VoiceRecorder? voiceRecorder,
    BleTransport? ble,
    DeviceOwner? deviceOwner,
    RuntimePermissions? runtimePermissions,
  }) async {
    final d = desktop ?? await FakeDesktop.create();
    final s = secrets ?? MemorySecretStore();
    final docStore = docs ?? MemoryDocStore();
    final tmp = await Directory.systemTemp.createTemp('companion-test');
    if (paired && await s.read('pairing') == null) {
      final key = await NoiseKeyPair.generate();
      await s.write('static-key', base64.encode(key.privateKey));
      await s.write(
          'pairing',
          jsonEncode(Pairing(desktopKey: toBase64Url(d.key.publicKey), endpoints: const ['ws://desk:47841'], name: 'Desk', pairedAt: 1)
              .toJson()));
      d.paired.add(toBase64Url(key.publicKey));
    }
    final n = FakeNotifier();
    final dev = FakeDevice();
    if (ios || iosPush != null) {
      dev.platform = Platform.ios;
      dev.push = iosPush;
    }
    final phone = FakePhone();
    final core = Companion(
      phone: phone,
      secrets: s,
      docs: docStore,
      blobs: BlobCache(Directory('${tmp.path}/blobs')),
      notifier: n,
      device: dev,
      sensors: sensors,
      health: health,
      transport: FakeTransport(d),
      timings: testTimings,
      location: location?.call(docStore),
      audio: audio,
      mediaDir: Directory('${tmp.path}/media'),
      voiceRecorder: voiceRecorder,
      ble: ble,
      deviceOwner: deviceOwner ?? const NoDeviceOwner(),
      runtimePermissions: runtimePermissions ?? const NoRuntimePermissions(),
    );
    return Harness._(d, s, docStore, n, dev, core, tmp, phone);
  }

  Future<void> online() async {
    if (core.online) return;
    final c = Completer<void>();
    void l() {
      if (core.online && !c.isCompleted) c.complete();
    }

    core.addListener(l);
    await c.future.timeout(const Duration(seconds: 5));
    core.removeListener(l);
  }

  Future<void> settle([int ms = 60]) => Future<void>.delayed(Duration(milliseconds: ms));

  Future<void> dispose() async {
    core.dispose();
    // Background avatar fetches may still be touching the temp folder.
    await core.blobs.close();
    await tmp.delete(recursive: true);
  }
}

Message msg(String id,
        {String session = 's-1',
        MessageRole role = MessageRole.assistant,
        String content = 'Hello there',
        String at = '2026-12-06T10:00:00Z',
        String? clientMessageId,
        List<MessageButton>? buttons,
        List<MessageAttachment>? attachments}) =>
    Message(id: id, sessionId: session, role: role, content: content, createdAt: at, clientMessageId: clientMessageId, buttons: buttons, attachments: attachments);

const session1 = Session(id: 's-1', characterRef: 'p/luna', title: 'Evening', createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T10:00:00Z', messageCount: 1);

/// A thread of Luna's under [session1].
const thread1 = Session(
  id: 's-t1',
  characterRef: 'p/luna',
  title: 'Practice',
  createdAt: '2026-12-06T09:30:00Z',
  updatedAt: '2026-12-06T09:40:00Z',
  messageCount: 1,
  lastMessagePreview: 'Line one?',
  parentId: 's-1',
  thread: SessionThread(id: 'practice', title: 'Practice', icon: '🎯'),
);

class FakeSensorBridge implements SensorBridge {
  final sensorEvents = StreamController<SensorEvent>.broadcast();
  SensorSnapshot snap = const SensorSnapshot(onCall: false, headphones: false);
  bool permitted = true;
  bool grant = true;
  bool updatesWork = true;
  int asked = 0;
  final List<bool> updates = [];
  bool mediaAccess = true;
  int openedMediaSettings = 0;
  final List<bool> mediaUpdates = [];
  bool notificationAccess = true;
  int openedNotificationSettings = 0;
  final List<bool> notificationUpdates = [];
  List<PhoneNotificationEventData> activeNotifs = [];

  void emit(SensorEvent e) => sensorEvents.add(e);

  @override
  Stream<SensorEvent> get events => sensorEvents.stream;
  @override
  Future<SensorSnapshot> snapshot() async => snap;
  @override
  Future<bool> activityPermitted() async => permitted;
  @override
  Future<bool> requestActivityPermission() async {
    asked++;
    permitted = grant;
    return grant;
  }

  @override
  Future<bool> setActivityUpdates(bool on) async {
    updates.add(on);
    return on && updatesWork;
  }

  @override
  Future<bool> mediaPermitted() async => mediaAccess;

  @override
  Future<void> openMediaSettings() async {
    openedMediaSettings++;
  }

  @override
  Future<bool> setMediaUpdates(bool on) async {
    mediaUpdates.add(on);
    return on && mediaAccess;
  }

  @override
  Future<bool> notificationsPermitted() async => notificationAccess;

  @override
  Future<void> openNotificationSettings() async {
    openedNotificationSettings++;
  }

  @override
  Future<bool> setNotificationUpdates(bool on) async {
    notificationUpdates.add(on);
    return on && notificationAccess;
  }

  @override
  Future<List<PhoneNotificationEventData>> activeNotifications() async => [...activeNotifs];
}

class FakeSpeedSource implements SpeedSource {
  StreamController<SpeedSample>? _c;
  bool allowed = true;
  int asked = 0;
  bool get listening => _c != null;

  void emit(double kmh, int at) => _c?.add(SpeedSample(kmh / 3.6, at));

  @override
  Future<bool> permitted({bool ask = false}) async {
    if (ask) asked++;
    return allowed;
  }

  @override
  Stream<SpeedSample> samples() {
    final c = StreamController<SpeedSample>(onCancel: () => _c = null);
    _c = c;
    return c.stream;
  }
}

class FakeHealthSource implements HealthSource {
  bool installed = true;
  bool granted = true;
  bool grantOnRequest = true;

  /// Sleep access, granted with the rest unless set false (as for access given before sleep).
  bool sleepGranted = true;
  int requests = 0;

  /// Steps per hour of the day, so a day split is easy to check.
  int stepsPerHour = 100;
  List<Workout> workoutList = [];
  List<SleepSession> sleepList = [];
  final List<(DateTime, DateTime)> stepCalls = [];

  @override
  Future<bool> available() async => installed;
  @override
  Future<bool> permitted() async => granted;
  @override
  Future<bool> sleepPermitted() async => granted && sleepGranted;
  @override
  Future<bool> requestPermission() async {
    requests++;
    granted = grantOnRequest;
    if (granted) sleepGranted = true;
    return granted;
  }

  @override
  Future<int> steps(DateTime from, DateTime to) async {
    stepCalls.add((from, to));
    return (to.difference(from).inMinutes * stepsPerHour / 60).round();
  }

  @override
  Future<List<Workout>> workouts(DateTime from, DateTime to) async => workoutList;

  @override
  Future<List<SleepSession>> sleep(DateTime from, DateTime to) async => sleepList;
}


/// Android's device-owner side, faked: [owner] says whether the app is provisioned.
class FakeDeviceOwner implements DeviceOwner {
  FakeDeviceOwner({this.owner = true});
  bool owner;
  final List<DeviceOwnerRules> applied = [];
  int releases = 0;
  DeviceOwnerRules _now = DeviceOwnerRules.none;

  DeviceOwnerState _state() => owner
      ? DeviceOwnerState(
          supported: true,
          owner: true,
          uninstallBlocked: _now.blockUninstall,
          forceStopBlocked: _now.blockForceStop,
          permissionsLocked: _now.lockPermissions ? 3 : 0,
          safeBootBlocked: _now.blockSafeBoot,
          factoryResetBlocked: _now.blockFactoryReset,
          debuggingBlocked: _now.blockDebugging,
        )
      : const DeviceOwnerState(supported: true, owner: false);

  @override
  Future<DeviceOwnerState> status() async => _state();

  @override
  Future<DeviceOwnerState> apply(DeviceOwnerRules rules) async {
    applied.add(rules);
    if (owner) _now = rules;
    return _state();
  }

  @override
  Future<DeviceOwnerState> release() async {
    releases++;
    _now = DeviceOwnerRules.none;
    owner = false;
    return _state();
  }
}

/// The camera and microphone permissions, granted or not, counting what was asked.
class FakeRuntimePermissions implements RuntimePermissions {
  bool? cameraGranted;
  bool? microphoneGranted;

  /// What a request grants.
  bool grant = true;
  int cameraRequests = 0;
  int microphoneRequests = 0;
  int appSettingsOpened = 0;

  @override
  Future<bool?> camera() async => cameraGranted;
  @override
  Future<bool> requestCamera() async {
    cameraRequests++;
    cameraGranted = grant;
    return grant;
  }

  @override
  Future<bool?> microphone() async => microphoneGranted;
  @override
  Future<bool> requestMicrophone() async {
    microphoneRequests++;
    microphoneGranted = grant;
    return grant;
  }

  @override
  Future<bool> requestExactAlarms() async => false;
  @override
  Future<void> openAppSettings() async => appSettingsOpened++;
}

/// The Kotlin side of usage, alerts, system settings, torch, screenshots and app blocking, recorded.
class FakeExtras implements PhoneExtras {
  final List<ExtrasScreen> opened = [];
  ForegroundApp? front;
  List<AppUse> uses = const [];
  final List<(List<TorchStep>, int)> torches = [];
  int torchStops = 0;
  ({int value, bool auto}) brightnessNow = (value: 100, auto: true);
  int timeoutNow = 30000;
  final Map<String, String?> soundOf = {'ringtone': 'content://user-ring', 'notification': 'content://user-ping'};
  final List<String> deletedSounds = [];
  int _sounds = 0;
  final List<Map<String, Object?>> alerts = [];
  final List<String?> dismissed = [];
  String? screenshotPath;
  String? screenshotError;
  (List<String>, int, String)? block;
  int blockClears = 0;
  final actions = StreamController<({String id, String actionId})>.broadcast();
  final blocked = StreamController<({String package, String app})>.broadcast();

  @override
  Stream<({String id, String actionId})> get alertActions => actions.stream;
  @override
  Stream<({String package, String app})> get appBlocked => blocked.stream;
  @override
  Future<void> open(ExtrasScreen screen) async => opened.add(screen);
  @override
  Future<ForegroundApp?> foregroundApp() async => front;
  @override
  Future<List<AppUse>> usage(int sinceMs) async => uses;
  @override
  Future<void> torchPlay(List<TorchStep> steps, int repeat) async => torches.add((steps, repeat));
  @override
  Future<void> torchStop() async => torchStops++;
  @override
  Future<({int value, bool auto})> brightness() async => brightnessNow;
  @override
  Future<void> setBrightness({int? value, required bool auto}) async => brightnessNow = (value: value ?? brightnessNow.value, auto: auto);
  @override
  Future<int> screenTimeout() async => timeoutNow;
  @override
  Future<void> setScreenTimeout(int ms) async => timeoutNow = ms;
  @override
  Future<SavedSound> setSound(String kind, String path, String title) async {
    final previous = soundOf[kind];
    final ours = 'content://ours-${_sounds++}';
    soundOf[kind] = ours;
    return (previous: previous, ours: ours);
  }

  @override
  Future<void> restoreSound(String kind, String? previous, String? ours) async {
    if (ours == null || soundOf[kind] == ours) soundOf[kind] = previous;
    if (ours != null) deletedSounds.add(ours);
  }

  @override
  Future<void> showAlert({
    required String id,
    required String title,
    String? text,
    String? imagePath,
    required List<AlertButton> buttons,
    required int timeoutMs,
    required bool ring,
  }) async =>
      alerts.add({'id': id, 'title': title, 'text': text, 'imagePath': imagePath, 'buttons': buttons, 'timeoutMs': timeoutMs, 'ring': ring});
  @override
  Future<void> dismissAlert(String? id) async => dismissed.add(id);
  @override
  Future<String> screenshot() async {
    if (screenshotError != null) throw PlatformException(code: 'FAILED', message: screenshotError);
    return screenshotPath!;
  }

  @override
  Future<void> blockApps(List<String> packages, int untilMs, String message) async => block = (packages, untilMs, message);
  @override
  Future<void> clearAppBlock() async {
    block = null;
    blockClears++;
  }
}
