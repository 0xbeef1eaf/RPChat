/// The app's core: pairing, the connection, and what each desktop frame does. The UI reads it
/// and calls its methods; it has no widgets of its own, so tests drive it with fakes.
library;

import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../calendar/calendar_model.dart';
import '../calendar/phone_calendar.dart';
import '../chat/blob_cache.dart';
import '../chat/chat_media.dart';
import '../chat/chat_model.dart';
import '../device/app_updater.dart';
import '../device/device_bridge.dart';
import '../device/device_owner.dart';
import '../location/geofence_platform.dart';
import '../location/location_platform.dart';
import '../location/location_service.dart';
import '../lock/lock_model.dart';
import '../lock/memory_clear.dart';
import '../health/health_source.dart';
import '../device/home_widget.dart';
import '../device/media_remote.dart';
import '../device/phone_actions.dart';
import '../device/phone_extras.dart';
import '../media/capture_service.dart';
import '../media/media.dart';
import '../media/uploader.dart';
import '../notify/notices.dart';
import '../pairing/pairing.dart';
import '../protocol/connection.dart';
import '../protocol/outbox.dart';
import '../protocol/tailnet.dart';
import '../protocol/transport.dart';
import '../sensors/phone_sensors.dart';
import 'companion_policy.dart';
import 'permission_gaps.dart';
import '../store/store.dart';
import '../todo/todo_model.dart';
import '../toys/ble.dart';
import '../toys/toy_manager.dart';
import '../abilities/audio.dart';
import '../abilities/usage.dart';
import '../abilities/torch.dart';
import '../abilities/system_settings.dart';
import '../abilities/app_block.dart';
import '../abilities/alert.dart';
import '../abilities/capture.dart';
import '../abilities/record.dart';
import '../abilities/focus.dart';
import '../abilities/overlay.dart';
import '../abilities/registry.dart';
import '../abilities/toys.dart';
import '../abilities/vibrate.dart';
import '../abilities/voice_call.dart';
import '../abilities/widget.dart';
import '../abilities/widget_pages.dart';
import '../widget_page/asset_http.dart';
import '../widget_page/page_server.dart';
import '../audio/audio_cache.dart';
import '../audio/audio_platform.dart';
import 'calls.dart';
import 'driving_guard.dart';
import 'ids.dart';
import 'presence.dart';
import 'settings.dart';

const _outboxDoc = 'outbox';
const _mediaOutDoc = 'media-out';
const _mediaLocalDoc = 'media-local';

/// A voice message or photo waiting to be uploaded and sent (`send.media`).
class _MediaOut {
  _MediaOut({required this.clientMessageId, required this.sessionId, required this.kind, required this.uploadId, required this.path, required this.mime, this.durationMs, this.caption, this.capture, this.attempts = 0});

  final String clientMessageId;
  final String sessionId;
  final MediaKind kind;
  String uploadId;
  final String path;
  final String mime;
  final int? durationMs;
  final String? caption;
  final CaptureProof? capture;
  int attempts;

  Map<String, Object?> toJson() => {
        'clientMessageId': clientMessageId,
        'sessionId': sessionId,
        'kind': kind.wire,
        'uploadId': uploadId,
        'path': path,
        'mime': mime,
        if (durationMs != null) 'durationMs': durationMs,
        if (caption != null) 'caption': caption,
        if (capture != null) 'capture': capture!.toJson(),
        'attempts': attempts,
      };

  factory _MediaOut.fromJson(Map<String, Object?> j) => _MediaOut(
        clientMessageId: j['clientMessageId']! as String,
        sessionId: j['sessionId']! as String,
        kind: j['kind'] == 'photo' ? MediaKind.photo : MediaKind.voice,
        uploadId: j['uploadId']! as String,
        path: j['path']! as String,
        mime: j['mime']! as String,
        durationMs: j['durationMs'] as int?,
        caption: j['caption'] as String?,
        capture: j['capture'] == null ? null : CaptureProof.fromJson(j['capture']),
        attempts: j['attempts'] as int? ?? 0,
      );
}

/// A capture's place: the location ability's current fix, only while that ability is on, rounded
/// on the phone to 3 decimals (about 100 m, the location ability's default) before it is signed.
class _CaptureLocation implements LocationSource {
  _CaptureLocation(this._service);
  final LocationService _service;

  @override
  Future<({double lat, double lon, double? accuracy})?> current() async {
    if (!_service.available) return null;
    final fix = await _service.currentFix(timeout: const Duration(seconds: 5));
    double r(double x) => (x * 1000).round() / 1000;
    return (lat: r(fix.point.lat), lon: r(fix.point.lon), accuracy: fix.accuracyM < 100 ? 100.0 : fix.accuracyM);
  }
}

/// Media uploads that fail this often are given up.
const maxMediaAttempts = 3;

/// How often the lock session is checked (time up, a hygiene opening running late).
const lockTick = Duration(seconds: 5);

/// How often due to-do items are looked for (reminders).
const todoReminderCheck = Duration(seconds: 30);

/// The outcome of [Companion.pair].
class PairResult {
  const PairResult.ok(this.desktopName) : error = null;
  const PairResult.failed(this.error) : desktopName = null;
  final String? desktopName;
  final String? error;
  bool get ok => error == null;
}

class Companion extends ChangeNotifier {
  Companion({
    required this.secrets,
    required this.docs,
    required this.blobs,
    required this.notifier,
    required this.device,
    this.sensors,
    this.health,
    this.phone = const PlatformPhoneActions(),
    this.mediaRemote,
    this.homeWidget,
    this.extras,
    Transport? transport,
    MobileTailnet? tailnet,
    this.timings = const ConnectionTimings(),
    PhoneCalendar phoneCalendar = const NoPhoneCalendar(),
    AudioPlatform? audio,
    this.mediaDir,
    this.voiceRecorder,
    this.callMic,
    this.callPlayer,
    int Function()? now,
    LocationService? location,
    BleTransport? ble,
    this.speech = const PlatformSpeech(),
    this.deviceOwner = const NoDeviceOwner(),
    this.runtimePermissions = const NoRuntimePermissions(),
    AppUpdater? updater,
  })  : _customTransport = transport,
        tailnet = tailnet ?? (transport != null ? const NoMobileTailnet() : PlatformMobileTailnet()),
        updater = updater ?? AppUpdater(platform: transport != null ? const NoAppUpdatePlatform() : const PlatformAppUpdatePlatform()),
        audio = audio ?? JustAudioPlatform(),
        toys = ToyManager(ble: ble ?? UniversalBleTransport(), docs: docs),
        chat = ChatModel(docs),
        settings = Settings(docs),
        todo = TodoModel(docs),
        location = location ?? LocationService(docs: docs, now: now),
        calendar = CalendarModel(docs),
        lock = LockModel(docs, now: now ?? (() => DateTime.now().millisecondsSinceEpoch)),
        phoneCalendar = PhoneCalendarSync(docs, phoneCalendar),
        _now = now ?? (() => DateTime.now().millisecondsSinceEpoch);

  final SecretStore secrets;
  final DocStore docs;

  /// The music player's media session and music links (`media-control`). Null: no such ability.
  final MediaRemote? mediaRemote;

  /// The home-screen widget (`widget`). Null: no such ability.
  final HomeWidget? homeWidget;

  /// App usage, full-screen alerts, system settings, the torch, screenshots and app blocking.
  /// Null: none of those abilities.
  final PhoneExtras? extras;

  /// The toys paired over Bluetooth (Toys screen; the `toys` ability).
  final ToyManager toys;

  /// The combination lock and its session (Lock tab; the `lock` ability).
  final LockModel lock;

  /// Numbers read aloud by "clear memory".
  final Speech speech;

  /// Android's device-owner powers for the policy's `deviceOwner` switches.
  final DeviceOwner deviceOwner;

  /// The camera and exact-alarm permissions, and the app's page in the system settings.
  final RuntimePermissions runtimePermissions;

  /// What the app last saw of the permissions the policy's switches need.
  PermissionState _permissions = PermissionState.unknown;

  /// Features the policy turns on that lack a permission (Settings, the home screen, the policy report).
  List<PermissionGap> get permissionGaps => policyPermissionGaps(settings, _permissions, ios: isIos);

  /// The server policy's `companion` block, as last received (see companion_policy.dart).
  CompanionPolicy get policy => _policy;
  CompanionPolicy _policy = CompanionPolicy.none;
  int _serverConfigRevision = 0;
  int get serverConfigRevision => _serverConfigRevision;
  late final CompanionPolicyStore _policyStore = CompanionPolicyStore(docs);
  Timer? _reoffer;

  /// What the device-owner side last said it engaged.
  DeviceOwnerState get deviceOwnerState => _ownerState;
  DeviceOwnerState _ownerState = DeviceOwnerState.unsupported;

  /// Unpairing (and pairing with another desktop) is allowed by the policy.
  bool get canUnpair => _policy.allowUnpair;

  /// The user may clear or remove geofences in Settings (the policy can keep them for the characters).
  bool get canClearGeofences => _policy.allowClearGeofences;

  /// The user may delete the characters' calendar events (the policy can keep them).
  bool get canDeleteCalendarEvents => _policy.allowDeleteCalendarEvents;

  /// The user may decline to-dos (the policy can leave "done" as the only way to close them).
  bool get canRemoveTodos => _policy.allowRemoveTodos;

  /// The phone has Stop (the policy can take the button, notification action and tile away).
  bool get canStop => _policy.allowStop;
  final BlobCache blobs;
  final Notifier notifier;
  final DeviceBridge device;

  /// Driving, on a call, headphones. Null in tests that don't need them.
  final PhoneSensors? sensors;

  /// Health Connect. Null: the `health` ability does not exist.
  final HealthSource? health;
  /// The vibrator, alarms, Do Not Disturb, wallpaper and overlay.
  final PhoneActions phone;

  final Transport? _customTransport;

  /// App-local userspace Tailnet (`tsnet`) bridge (Android AAR / iOS XCFramework).
  final MobileTailnet tailnet;

  /// In-app self-updater driven by server `updates:apply` directives (Android APK).
  final AppUpdater updater;

  late final Transport transport = _customTransport ??
      WebSocketTransport(
        tailnet: tailnet,
        tailnetHostname: _tailnetHostname,
        tailnetControlUrl: () => _pairing?.tailnetControlUrl ?? _pendingTailnetControlUrl,
        tailnetAuthKey: () => _pendingTailnetAuthKey,
      );
  final ConnectionTimings timings;

  /// Players and the audio route for the `audio` ability (touched only when audio plays).
  final AudioPlatform audio;
  final ChatModel chat;
  final Settings settings;

  /// The characters' to-do lists (`sdk.todo`), sent by the desktop.
  final TodoModel todo;
  /// Home, geofences and the location permission (the `location` ability).
  final LocationService location;
  /// The characters' calendars (the Calendar screen) and their copies in the phone's own calendar.
  final CalendarModel calendar;
  final PhoneCalendarSync phoneCalendar;
  final int Function() _now;

  /// Where voice messages and photos are kept on the phone (private app storage).
  final Directory? mediaDir;

  /// The microphone for voice messages; null where there is none (tests without one).
  final VoiceRecorder? voiceRecorder;

  /// The microphone and speaker of voice calls (`voice-call`); null where there are none (tests).
  final CallMic? callMic;
  final CallPlayer? callPlayer;

  /// The call screen for voice calls. The UI sets it once it has a navigator.
  CallUi? callUi;

  /// The camera screen. The UI sets it once it has a navigator.
  CaptureUi? captureUi;

  /// The record screen for voice requests. The UI sets it once it has a navigator.
  RecordUi? recordUi;

  late final Identity identity;
  late final PairingRepository _pairings = PairingRepository(secrets);
  late final UploadClient uploads = UploadClient((f) => _sendQuiet(f, rethrowOffline: true));
  late final CaptureService captures = CaptureService(
    ui: _openCamera,
    signingKey: () async => identity.signing,
    deviceId: () => identity.deviceId,
    uploads: uploads,
    location: _CaptureLocation(location),
  );

  /// Voice recordings characters ask for (`record.take`), signed like captures.
  late final RecordService recordings = RecordService(ui: _openRecorder, signer: captures);
  final List<_MediaOut> _mediaOut = [];
  final Map<String, String> _mediaLocal = {};
  bool _drainingMedia = false;
  final List<Completer<void>> _foregroundWaiters = [];
  /// Refuses toys, vibration, overlays and audio while driving.
  late final DrivingGuard drivingGuard = sensors?.guard ?? DrivingGuard();
  late final CallRouter calls = CallRouter(
    buildAbilities(AbilityContext(
      notifier: notifier,
      settings: settings,
      avatarFor: _avatarPathForRef,
      todo: todo,
      location: location,
      drivingGuard: drivingGuard,
      audio: audio,
      // Under the blob folder, so unpairing deletes it too.
      audioCache: AudioCache(Directory('${blobs.dir.path}/audio'), blobs),
      sendEvent: sendEvent,
      headphones: () => sensors?.current.headphones,
      health: health,
      healthReady: () => _healthReady,
      calendar: calendar,
      phoneCalendar: phoneCalendar,
      phone: phone,
      phoneCaps: () => _caps,
      docs: docs,
      fetchBlob: (id, timeout) => blobs.get(id, timeout: timeout),
      now: _now,
      capture: captures.take,
      cancelCapture: () => captureUi?.cancel(),
      record: recordings.take,
      cancelRecord: () => recordUi?.cancel(),
      callUi: () => callUi,
      callMic: callMic,
      callPlayer: callPlayer,
      callAlert: _alertCall,
      toys: toys,
      // While a toy plays, check the desktop link every few seconds: the toys stop when it drops.
      onToysPlaying: (playing) => _conn?.fastKeepAlive = playing,
      lock: lock,
      applyPolicy: applyPolicy,
      mediaRemote: mediaRemote,
      homeWidget: homeWidget,
      extras: extras,
      uploadFile: (path, mime) async {
        final id = newUploadId();
        await uploads.upload(id: id, data: await File(path).readAsBytes(), mime: mime, purpose: UploadPurpose.file);
        return id;
      },
      activePhoneNotifications: switch (sensors) { final s? => s.activeNotifications, null => null },
      phoneNotificationsReady: () => sensors?.notificationMode == NotificationForwardMode.active,
    )),
    guard: drivingGuard,
    allowCharacter: (ref, ability, _) => settings.abilityAllowedFor(ref, ability),
  );
  bool _healthReady = false;
  bool _healthAvailable = false;
  PhoneCaps _caps = const PhoneCaps();

  /// What the phone can do right now (hardware, and permissions granted in the system settings).
  PhoneCaps get phoneCaps => _caps;

  DeviceInfo _info = DeviceInfo.fallback;

  /// The push token for `hello` (iOS), looked up once at start and updated when the OS changes it.
  PushToken? _push;
  Future<void>? _pushLookup;

  /// A push wake in progress: completes when the sync it asked for is over.
  Completer<void>? _wakeSync;
  int _wakes = 0;
  int _shownCount = 0;
  Pairing? _pairing;
  Connection? _conn;
  Outbox _outbox = Outbox();
  ConnectionPhase _phase = ConnectionPhase.idle;
  String? _notice;
  String? _tailnetAuthUrl;
  String? _pendingTailnetAuthKey;
  String? _pendingTailnetControlUrl;
  Presence _presence = const Presence();
  Presence? _sentPresence;
  bool _offlinePresenceQueued = false;
  String? _syncRequestId;
  bool _initialSync = false;
  final List<StreamSubscription<Object?>> _subs = [];
  bool _ready = false;
  Timer? _reminders;
  Timer? _lockTicker;

  /// Notification taps that ask for a screen ("open this conversation"). The UI listens.
  final _navigation = StreamController<String>.broadcast();
  Stream<String> get openSessionRequests => _navigation.stream;

  /// Pack widgets' HTML pages (`sdk.widgets` `phone.page`), when the phone has the widget ability.
  WidgetPages? get widgetPages => calls.find<WidgetAbility>()?.pages;

  /// Serves an open widget page to its web view: an asset already in [blobs] from disk, any other
  /// from the server's `/blob` route as the web view asks for it (Range and all).
  late final PageServer pageServer = PageServer(
    fetch: (id) => blobs.get(id, timeout: const Duration(minutes: 10)),
    cached: blobs.cached,
    proxy: assetHttp.open,
  );

  /// Blobs over HTTPS from the server, the live socket's way: every asset the phone loads.
  late final AssetHttp assetHttp = AssetHttp(target: () {
    final base = online ? _conn?.httpBase : null;
    final p = _pairing;
    final token = p?.token;
    if (base == null || token == null || token.isEmpty) return null;
    return AssetHttpTarget(base: base, token: token, tlsFingerprint: p!.tlsFingerprint);
  });

  bool get ready => _ready;

  /// iOS: no foreground service. The connection lives while the app is open, and briefly after
  /// a push wakes it; the rest of the time the desktop pushes.
  bool get isIos => _info.platform == Platform.ios;

  /// The push token this phone gives the desktop, if any.
  PushToken? get pushToken => _push;
  Pairing? get pairing => _pairing;
  bool get paired => _pairing != null;
  ConnectionPhase get phase => _phase;
  bool get online => _phase == ConnectionPhase.online;
  Presence get presence => _presence;

  /// A message for the user about something that happened (unpaired by the desktop, …).
  String? get notice => _notice;
  void dismissNotice() {
    _notice = null;
    notifyListeners();
  }

  /// Interactive Tailscale login URL when the phone's app-local tailnet node needs authorization.
  String? get tailnetAuthUrl => _tailnetAuthUrl;

  /// Opens [tailnetAuthUrl] in the phone's system browser.
  Future<bool> openTailnetAuthUrl() async {
    final url = _tailnetAuthUrl;
    if (url == null || url.isEmpty) return false;
    return _safe(() => tailnet.openAuthUrl(url), false);
  }

  String _tailnetHostname() {
    final clean = _info.model.toLowerCase().replaceAll(RegExp(r'[^a-z0-9-]+'), '-').replaceAll(RegExp(r'^-+|-+$'), '');
    if (clean.isEmpty) return isIos ? 'rpchat-ios' : 'rpchat-android';
    final trimmed = clean.length > 36 ? clean.substring(0, 36) : clean;
    return 'rpchat-$trimmed';
  }

  /// Reliable frames waiting for the desktop.
  int get queuedCount => _outbox.pendingCount;

  Future<void> init() async {
    identity = await Identity.load(secrets);
    await settings.load();
    // The policy holds from the first frame, before the desktop is even reached.
    _policy = await _safe(_policyStore.load, CompanionPolicy.none);
    await _safe(() => settings.applyPins(settings.pinsFrom(_policy.settings), lockOverrides: !_policy.allowCharacterOverrides), <String>{});
    _ownerState = await _safe(() => deviceOwner.apply(_policy.deviceOwner ?? DeviceOwnerRules.none), DeviceOwnerState.unsupported);
    await _safe(() => device.setStopAllowed(canStop), null);
    await _safe(toys.load, null);
    lock
      ..sendEvent = sendEvent
      ..hardLimitMs = (() => settings.lockMaxMs)
      ..onUnlockable = _lockUnlockable
      ..canControl = settings.lockAllowedFor
      ..allowedCharacters = (() => settings.lockAllowedCharacters(chat.characters.map((c) => c.ref)));
    await _safe(lock.load, null);
    location.enabled = () => settings.anyAllowedFor('location');
    location.onCrossing = _onCrossing;
    await _safe(location.load, null);
    _pairing = await _pairings.load();
    await chat.load();
    await todo.load();
    await calendar.load();
    _outbox = await _loadOutbox();
    await _loadMedia();
    try {
      _info = await device.info();
      updater.setCurrentVersion(_info.appVersion);
      unawaited(updater.refreshCapabilities());
      if (isIos) _pushLookup = _lookupPushToken();
      final st = await device.state();
      _presence = _presence.copyWith(screenOn: st.screenOn, battery: st.battery);
    } on Object {
      // Defaults are fine.
    }
    blobs.request = _requestBlob;
    blobs.http = assetHttp.download;
    await refreshPhoneCaps();
    await calls.start();
    // Remembered toys connect only while the desktop may use them (else other apps can have them).
    await _safe(() => toys.setWanted(settings.anyAllowedFor('toys')), null);
    await notifier.init(_onTap);
    _subs.add(device.events.listen(_onDeviceEvent, onError: (_) {}));
    _subs.add(tailnet.authUrls.listen((url) {
      if (_tailnetAuthUrl != url) {
        _tailnetAuthUrl = url;
        notifyListeners();
      }
    }, onError: (_) {}));
    _reminders = Timer.periodic(todoReminderCheck, (_) => unawaited(checkTodoReminders()));
    _lockTicker = Timer.periodic(lockTick, (_) => unawaited(_safe(lock.tick, null)));
    await _safe(lock.tick, null);
    await _startSensors();
    await _checkHealth();
    await refreshPermissions();
    _ready = true;
    notifyListeners();
    if (_pairing != null) {
      _connect();
      await _applyService();
    }
    for (final s in await _safe(device.takeQueuedStops, const <SafeStopSource>[])) {
      await safeStop(s);
    }
    // Fences back with the OS after a reboot; crossings from while Dart was not running.
    await _safe(location.start, null);
    final launch = await _safe(notifier.launchTap, null);
    if (launch != null) _onTap(launch);
  }

  Future<T> _safe<T>(Future<T> Function() f, T fallback) async {
    try {
      return await f();
    } on Object {
      return fallback;
    }
  }

  Future<Outbox> _loadOutbox() async {
    final j = await docs.read(_outboxDoc);
    if (j == null) return Outbox();
    try {
      return Outbox(state: OutboxState.fromJson(j));
    } on Object {
      return Outbox();
    }
  }

  // ---- Pairing ----

  /// Pairs with the server in a scanned QR code or pasted JSON invite (`v: 2` TLS + bearer token,
  /// or legacy `v: 1` Noise QR).
  Future<PairResult> pair(String qrText) async {
    if (paired && !canUnpair) return PairResult.failed('Pairing with another server is disabled by ${_policy.byLine}.');
    final trimmed = qrText.trim();
    final ServerInvite? invite = tryParseServerInvite(trimmed);
    QrPayload? legacyQr;
    if (invite == null) {
      try {
        legacyQr = parseQrPayload(trimmed);
      } on PairingException {
        return const PairResult.failed("That QR code isn't a pairing code from rpchat.");
      }
    }
    await _stopConnection();
    _outbox = Outbox();
    await docs.write(_outboxDoc, _outbox.state().toJson());
    var candidate = invite != null ? Pairing.fromServerInvite(invite, _now()) : Pairing.fromQr(legacyQr!, _now());
    _pendingTailnetAuthKey = invite?.tailnetAuthKey;
    _pendingTailnetControlUrl = invite?.tailnetControlUrl;
    String? issuedToken;
    final conn = invite != null
        ? _newConnection(candidate, pairCode: invite.code, onTokenIssued: (t) => issuedToken = t)
        : _newConnection(candidate, pairingPayload: await pairingPayloadFor(legacyQr!, identity));
    final welcome = Completer<WelcomeFrame?>();
    final sub = conn.frames.listen((f) {
      if (f is WelcomeFrame && !welcome.isCompleted) welcome.complete(f);
    });
    final phases = conn.phases.listen((p) {
      if (p == ConnectionPhase.stopped && !welcome.isCompleted) welcome.complete(null);
    });
    _phase = ConnectionPhase.connecting;
    notifyListeners();
    conn.start();
    final w = await welcome.future;
    await sub.cancel();
    await phases.cancel();
    _pendingTailnetAuthKey = null;
    _pendingTailnetControlUrl = null;
    if (w == null) {
      await conn.stop();
      _phase = ConnectionPhase.idle;
      notifyListeners();
      final end = conn.end ?? ConnectionEnd.unreachable;
      final tried = conn.lastFailures;
      return PairResult.failed([describeEnd(end), if (end == ConnectionEnd.unreachable && tried.isNotEmpty) ...tried].join('\n'));
    }
    if (issuedToken != null && issuedToken!.isNotEmpty) {
      candidate = candidate.withToken(issuedToken!);
    }
    _pairing = candidate.withLastEndpoint(conn.endpoint ?? candidate.endpoints.first);
    await _pairings.save(_pairing!);
    await chat.clear();
    _notice = null;
    _attach(conn);
    await _onFrame(w);
    await _applyService();
    notifyListeners();
    return PairResult.ok(w.name);
  }

  /// Forgets the desktop: the pairing, queued frames, cached chats and avatars. Refused while the
  /// policy takes unpairing away, unless the desktop itself ended the pairing ([byDesktop]): then
  /// the policy goes with it.
  Future<void> unpair({String? notice, bool byDesktop = false}) async {
    if (!byDesktop && !canUnpair) throw StateError('Unpairing is disabled by ${_policy.byLine}.');
    await _stopConnection();
    await _safe(tailnet.stop, null);
    _tailnetAuthUrl = null;
    _pendingTailnetAuthKey = null;
    _pendingTailnetControlUrl = null;
    await _safe(() => device.setServiceRunning(false), null);
    // Nothing the desktop set (Do Not Disturb, a wallpaper, …) outlives the pairing.
    await calls.safeStop();
    await _pairings.clear();
    _pairing = null;
    _applySpeedAllowed();
    _outbox = Outbox();
    await _safe(phoneCalendar.removeAll, null);
    _mediaOut.clear();
    _mediaLocal.clear();
    final dir = mediaDir;
    if (dir != null) await _safe(() async => (await dir.exists()) ? dir.delete(recursive: true) : null, null);
    await docs.clear();
    // A policy belongs to the desktop that sent it: the settings it pinned go back to the user's.
    await _releasePolicy();
    await settings.update(); // keep the settings
    // A running lock outlives the pairing: its combination must never be lost.
    await _safe(lock.unpaired, null);
    // The fences belonged to that desktop's characters; home stays.
    await _safe(location.clearFences, null);
    await calendar.clear();
    await chat.clear();
    await todo.clear();
    await blobs.clear();
    _phase = ConnectionPhase.idle;
    _notice = notice;
    notifyListeners();
  }

  // ---- Connection ----

  Connection _newConnection(Pairing p, {Uint8List? pairingPayload, String? pairCode, void Function(String token)? onTokenIssued}) => Connection(
        transport: transport,
        identity: identity.key,
        target: ConnectionTarget(
          desktopKey: p.desktopKeyBytes,
          endpoints: p.orderedEndpoints,
          bearerToken: p.token,
          pairCode: pairCode,
          tlsFingerprint: p.tlsFingerprint,
        ),
        outbox: _outbox,
        persist: (s) => docs.write(_outboxDoc, s.toJson()),
        hello: _hello,
        pairingPayload: pairingPayload,
        timings: timings,
        onEndpoint: _rememberEndpoint,
        onAcked: _onAcked,
        onTokenIssued: onTokenIssued,
      );

  void _connect() {
    final p = _pairing;
    if (p == null || _conn != null) return;
    final conn = _newConnection(p);
    _attach(conn);
    conn.start();
  }

  void _attach(Connection conn) {
    _conn = conn;
    conn.fastKeepAlive = calls.find<ToysAbility>()?.playing ?? false;
    _subs.add(conn.frames.listen((f) => unawaited(_onFrame(f))));
    _subs.add(conn.phases.listen((ph) => unawaited(_onPhase(conn, ph))));
    _phase = conn.phase;
  }

  Future<void> _stopConnection() async {
    final c = _conn;
    if (c == null) return;
    _conn = null;
    // The stopped connection's own phase changes are ignored from here on (see _onPhase).
    _phase = ConnectionPhase.idle;
    chat.clearStreams();
    chat.clearTyping();
    _sentPresence = null;
    _syncRequestId = null;
    // No desktop, no toys: the dead-man stop.
    await _safe(() async => calls.find<ToysAbility>()?.linkChanged(false), null);
    notifyListeners();
    await c.stop();
  }

  void _rememberEndpoint(String ep) {
    final p = _pairing;
    if (p == null || p.lastEndpoint == ep) return;
    _pairing = p.withLastEndpoint(ep);
    unawaited(_pairings.save(_pairing!));
  }

  /// Reconnect now if waiting (the app came to the front).
  void kick() => _conn?.kick();

  /// The user tapped Reconnect: start a fresh connection now instead of waiting out the retry
  /// delay, also after the desktop was unreachable for good.
  Future<void> reconnect() async {
    if (_pairing == null || online) return;
    _notice = null;
    await _stopConnection();
    _connect();
    notifyListeners();
  }

  Future<HelloFrame> _hello() async {
    await refreshPhoneCaps();
    // The first hello after start waits briefly for the token, so the desktop can push from then on.
    final lookup = _pushLookup;
    if (lookup != null) await lookup.timeout(const Duration(seconds: 3), onTimeout: () {});
    return HelloFrame(
      seq: 0,
      deviceId: identity.deviceId,
      name: _info.model,
      platform: _info.platform,
      clientKind: ClientKind.phone,
      appVersion: _info.appVersion,
      protocol: protocolVersion,
      abilities: _offered = calls.abilities(),
      battery: _presence.battery,
      push: _push,
      signingKey: identity.signing.publicKeyText,
    );
  }

  Future<void> _lookupPushToken() async {
    _push = await _safe(device.pushToken, null) ?? _push;
  }

  // ---- Push (iOS) ----

  /// A new token: the desktop learns it from a fresh hello, so reconnect if connected.
  Future<void> _onPushToken(PushToken t) async {
    if (_push?.token == t.token && _push?.sandbox == t.sandbox) return;
    _push = t;
    if (_conn != null) {
      await _stopConnection();
      _connect();
    }
  }

  /// The desktop pushed (or iOS gave a background refresh): connect, sync, show the real
  /// notifications, then let iOS suspend the app again.
  Future<void> _onPushWake() async {
    if (_pairing == null) {
      await _safe(() => device.pushDone(synced: false, shown: false), null);
      return;
    }
    _wakes++;
    final shownBefore = _shownCount;
    final done = _wakeSync ??= Completer<void>();
    if (_conn == null) {
      _connect();
    } else {
      kick();
      if (online && _syncRequestId == null) unawaited(_requestSync(chat.syncCursor));
    }
    var synced = true;
    await done.future.timeout(const Duration(seconds: 20), onTimeout: () => synced = false);
    if (identical(_wakeSync, done)) _wakeSync = null;
    await _safe(() => device.pushDone(synced: synced, shown: _shownCount > shownBefore), null);
    _wakes--;
    if (isIos && _wakes == 0 && !_presence.foreground) await _stopConnection();
  }

  /// The abilities the last hello offered.
  List<String> _offered = const [];

  Future<void> _onPhase(Connection conn, ConnectionPhase ph) async {
    if (!identical(conn, _conn)) return;
    _phase = ph;
    // Down: every toy stops at once (the dead-man stop). Up: the desktop hears which toys are here.
    await _safe(() async => calls.find<ToysAbility>()?.linkChanged(ph == ConnectionPhase.online), null);
    if (ph == ConnectionPhase.online) {
      _tailnetAuthUrl = null;
    } else {
      uploads.failAll();
      _failRpcs();
      chat.clearStreams();
      chat.clearTyping();
      _sentPresence = null;
      _syncRequestId = null;
    }
    notifyListeners();
    await _safe(() => device.setServiceStatus(ph == ConnectionPhase.online ? 'Connected' : 'Connecting…'), null);
    if (ph == ConnectionPhase.stopped) {
      _conn = null;
      final end = conn.end;
      if (end == ConnectionEnd.revoked || end == ConnectionEnd.unknownDevice) {
        await unpair(notice: describeEnd(end!), byDesktop: true);
      } else if (end != null) {
        final tried = conn.lastFailures;
        _notice = [describeEnd(end), if (end == ConnectionEnd.unreachable && tried.isNotEmpty) ...tried].join('\n');
        notifyListeners();
      }
    }
  }

  void _onAcked() {
    final waiting = {
      for (final f in _outbox.pending)
        if (f is SendFrame) f.clientMessageId else if (f is SendMediaFrame) f.clientMessageId,
      for (final m in _mediaOut) m.clientMessageId,
    };
    final delivered = [
      for (final p in chat.allPending)
        if (!waiting.contains(p.clientMessageId)) p.clientMessageId,
    ];
    if (delivered.isNotEmpty) unawaited(chat.markDelivered(delivered));
    notifyListeners();
  }

  Future<void> _onFrame(Frame f) async {
    switch (f) {
      case WelcomeFrame():
        await chat.applyWelcome(f);
        _offlinePresenceQueued = false;
        await _sendPresence(force: true);
        await _requestSync(chat.syncCursor);
        unawaited(blobs.resume());
        for (final c in f.characters) {
          final a = c.avatar;
          if (a != null) unawaited(blobs.get(a, timeout: const Duration(seconds: 30)));
        }
        unawaited(_drainMedia());
      case SyncBatchFrame():
        await _onBatch(f);
      case StreamDeltaFrame():
        chat.applyDelta(f);
      case TypingFrame():
        chat.applyTyping(f);
      case CallFrame():
        final r = await calls.handle(f);
        await _sendQuiet(r);
      case BlobChunkFrame():
        // Only a server without the /blob route sends these (the cache asked it over the socket).
        if (f.stream == null) blobs.onChunk(f);
      case RpcResponseFrame():
        final pending = _rpcPending.remove(f.id);
        if (pending == null || pending.isCompleted) break;
        if (f.ok) {
          pending.complete(f.value);
        } else {
          pending.completeError(RpcFailure(f.error?.code ?? 'UNKNOWN', f.error?.message ?? 'The server refused it'));
        }
      case UploadAckFrame() || UploadErrorFrame():
        uploads.onFrame(f);
      case ConfigSyncFrame():
        _serverConfigRevision = f.revision;
        try {
          final next = CompanionPolicy.fromApply({
            'policy': f.companionPolicy,
            if (f.managedBy != null) 'managedBy': f.managedBy,
          });
          await _takePolicy(next);
        } on FormatException catch (e) {
          debugPrint('[companion] ignoring malformed config.sync policy: $e');
        }
      case ServerEventFrame():
        if (f.channel == 'updates:apply' && f.payload is Map) {
          unawaited(updater.onServerApply(Map<String, Object?>.from(f.payload! as Map)));
        } else if (f.channel == 'updates:status' && f.payload is Map) {
          updater.onServerStatus(Map<String, Object?>.from(f.payload! as Map));
        }
      default:
        break;
    }
  }

  // ---- Server RPC (`rpc.request` / `rpc.response`) ----

  final Map<String, Completer<Object?>> _rpcPending = {};

  /// Calls a server RPC method (the same table the desktop uses). Throws [NotOnlineException]
  /// offline, [RpcFailure] when the server refuses, [TimeoutException] when no answer comes.
  Future<Object?> rpc(String method, List<Object?> args, {Duration timeout = const Duration(seconds: 30)}) async {
    final id = randomId('rpc-');
    final done = Completer<Object?>();
    _rpcPending[id] = done;
    try {
      await _sendQuiet(RpcRequestFrame(seq: 0, id: id, method: method, args: args), rethrowOffline: true);
      return await done.future.timeout(timeout);
    } finally {
      _rpcPending.remove(id);
    }
  }

  void _failRpcs() {
    final pending = [..._rpcPending.values];
    _rpcPending.clear();
    for (final c in pending) {
      if (!c.isCompleted) c.completeError(NotOnlineException());
    }
  }

  /// The Media tab: everything shared between the user and [characterRef], newest first.
  Future<List<ChatMediaItem>> chatMedia(String characterRef) async => ChatMediaItem.listFromJson(await rpc('chat:media', [characterRef]));

  Future<void> _requestSync(String? cursor) async {
    final id = randomId('sync-');
    _syncRequestId = id;
    _initialSync = cursor == null;
    if (cursor == null) chat.beginSweep();
    await _sendQuiet(SyncRequestFrame(seq: 0, requestId: id, cursor: cursor));
  }

  Future<void> _onBatch(SyncBatchFrame b) async {
    final mine = b.requestId != null && b.requestId == _syncRequestId;
    final initial = mine && _initialSync;
    final r = await chat.applyBatch(b);
    if (mine && b.more) {
      final id = randomId('sync-');
      _syncRequestId = id;
      await _sendQuiet(SyncRequestFrame(seq: 0, requestId: id, cursor: b.cursor));
    } else if (mine) {
      _syncRequestId = null;
      if (_initialSync) await chat.finishSweep();
      _initialSync = false;
    }
    // One notification per conversation: its newest new message.
    final latest = <String, Message>{};
    for (final m in r.newMessages) {
      latest[m.sessionId] = m;
    }
    for (final m in latest.values) {
      final session = chat.session(m.sessionId);
      final character = session == null ? null : chat.character(session.characterRef);
      final name = character?.name ?? session?.title ?? 'New message';
      // A group-chat member's message shows their picture.
      final avatar = castMemberOf(session?.thread, m.as)?.avatar ?? character?.avatar;
      final path = avatar == null ? null : (await blobs.get(avatar, timeout: const Duration(seconds: 3)))?.path;
      final n = noticeFor(
        m,
        characterName: name,
        visibleSessionId: _presence.visibleSession,
        appInForeground: _presence.foreground,
        initialSync: initial,
        avatarPath: path,
        thread: session?.thread,
      );
      if (n != null) {
        await _safe(() => notifier.showMessage(n), null);
        _shownCount++;
      }
    }
    // The sync a push wake waits for is over once its last page is in.
    if (mine && !b.more) {
      final w = _wakeSync;
      if (w != null && !w.isCompleted) w.complete();
    }
  }

  Future<bool> _requestBlob(String id, int offset) async {
    try {
      await _sendQuiet(BlobRequestFrame(seq: 0, id: id, offset: offset == 0 ? null : offset), rethrowOffline: true);
      return true;
    } on NotOnlineException {
      return false;
    }
  }

  Future<String?> _avatarPathForRef(String ref) async {
    final a = chat.character(ref)?.avatar;
    if (a == null) return null;
    return (await blobs.get(a, timeout: const Duration(seconds: 3)))?.path;
  }

  /// Sends an ephemeral frame if online; drops it otherwise.
  Future<void> _sendQuiet(Frame f, {bool rethrowOffline = false}) async {
    final c = _conn;
    if (c == null || !c.online) {
      if (rethrowOffline) throw NotOnlineException();
      return;
    }
    try {
      await c.send(f);
    } on NotOnlineException {
      if (rethrowOffline) rethrow;
    }
  }

  /// Queues a reliable frame: it goes out now if online, else on the next connection.
  Future<void> _sendReliable(Frame f) async {
    final c = _conn;
    if (c != null) {
      await c.send(f);
    } else if (_pairing != null) {
      _outbox.send(f);
      await docs.write(_outboxDoc, _outbox.state().toJson());
    }
    notifyListeners();
  }

  // ---- What the UI does ----

  /// Sends a message typed on the phone. It shows as pending until a sync brings it back. Nothing
  /// is sent or queued into a read-only thread.
  Future<void> sendText(String sessionId, String text) async {
    final t = text.trim();
    if (t.isEmpty || _pairing == null || chat.readOnly(sessionId)) return;
    final id = randomId('cm-');
    await chat.addPending(PendingSend(clientMessageId: id, sessionId: sessionId, text: t, createdAt: _now()));
    await _sendReliable(SendFrame(seq: 0, sessionId: sessionId, clientMessageId: id, text: t));
  }

  /// Queues a reliable event. [at] is when it happened (default now); [id] makes a repeat of the
  /// same happening a duplicate the desktop drops.
  Future<void> sendEvent(EventData data, {int? at, String? id}) async {
    if (_pairing == null) return;
    await _sendReliable(EventFrame(seq: 0, id: id ?? randomId('ev-'), data: data, at: at ?? _now()));
  }

  /// A geofence crossing: a reliable event with no coordinates, at the time the OS saw it. The
  /// id comes from the native queue entry, so a crossing re-read after a crash is not sent twice.
  Future<void> _onCrossing(GeofenceCrossing c) async {
    if (_pairing == null) return;
    await sendEvent(GeofenceEventData(id: c.id, transition: c.transition, at: c.at), at: c.at, id: 'geo-${c.key}');
  }

  /// A tap on a message's button. One that opens a widget page ([open]) opens it here at once when
  /// the app has that page, and says so (`opened`); the server still raises `message-button`.
  Future<void> pressButton(String messageId, String buttonId, {ButtonOpen? open}) {
    final opened = open != null && (widgetPages?.requestOpen(open.id, message: open.message, withMessage: open.message != null) ?? false);
    return sendEvent(ButtonEventData(messageId: messageId, buttonId: buttonId, opened: opened ? true : null));
  }

  /// The user ticked, snoozed, declined or opened a to-do item. Applied to the phone's copy at
  /// once and sent as `todo-action` (queued while offline). Returns why it was refused, or null.
  Future<String?> todoAction(String characterRef, String id, TodoActionKind action) async {
    if (action == TodoActionKind.decline && !canRemoveTodos) return 'Declining to-dos is turned off by ${_policy.byLine}.';
    // A proof item's tick only counts once the character's check passes (on the server).
    final checked = action == TodoActionKind.done && (todo.find(characterRef, id)?.proof ?? false);
    final no = await todo.apply(characterRef, id, action, DateTime.fromMillisecondsSinceEpoch(_now()));
    if (no != null) return no;
    await sendEvent(TodoActionEventData(characterRef: characterRef, id: id, action: action));
    // A to-do item linked to the lock session gives its reward or penalty here, offline too.
    if ((action == TodoActionKind.done && !checked) || action == TodoActionKind.decline) {
      await _safe(() => lock.todoActed(characterRef, id, done: action == TodoActionKind.done), null);
    }
    return null;
  }

  /// Shows a reminder for each to-do item that has come due (the setting is on by default).
  Future<void> checkTodoReminders() async {
    if (!settings.todoReminders || _pairing == null) return;
    for (final e in await todo.takeDueReminders(DateTime.fromMillisecondsSinceEpoch(_now()))) {
      final name = chat.character(e.characterRef)?.name ?? 'To-do';
      final avatar = await _safe(() => _avatarPathForRef(e.characterRef), null);
      await _safe(
        () => notifier.showDesktop(DesktopNotice(id: 'todo:${e.characterRef}:${e.id}', title: name, body: e.shownTitle, characterRef: e.characterRef, avatarPath: avatar)),
        null,
      );
    }
  }

  Future<void> setTodoReminders(bool on) => settings.update(todoReminders: on);
  /// A change made on the Calendar screen: sent to the pack (queued while offline).
  /// Date/time event edits are applied locally immediately; legacy week edits are shown as pending.
  Future<void> editCalendar(CalendarEditEventData edit) async {
    if (edit.kind == CalendarEditKind.event) {
      await calendar.applyEventEdit(edit.characterRef, chat.character(edit.characterRef)?.name ?? edit.characterRef, edit);
      await sendEvent(edit);
      return;
    }
    await sendEvent(edit);
    await calendar.addPending(edit.characterRef, edit);
  }

  /// Whether a character's events also go to the phone's own calendar. Asks for calendar access
  /// first; returns false when it was refused.
  Future<bool> setPhoneCalendarMode(String ref, PhoneCalendarMode mode) async {
    if (mode != PhoneCalendarMode.off && !await _safe(phoneCalendar.calendar.permitted, false)) {
      if (!await _safe(phoneCalendar.calendar.requestPermission, false)) return false;
    }
    await calendar.setMode(ref, mode, name: chat.character(ref)?.name);
    await phoneCalendar.reconcile(ref, calendar.of(ref));
    return true;
  }

  Future<void> setCalendarEnabled(bool on) => settings.update(calendar: on);

  /// The lock session can be opened: a notification (the code itself is only shown in the app).
  void _lockUnlockable(LockSession s, LockChangeReason reason) {
    final ref = s.keyholder;
    final who = ref == null ? null : chat.character(ref)?.name;
    final body = switch (reason) {
      LockChangeReason.keyholder => '${who ?? 'Your keyholder'} released you. Open the app to see the combination.',
      LockChangeReason.maxReached => 'Your hard limit is reached. Open the app to see the combination.',
      _ => 'Your time is up. Open the app to see the combination.',
    };
    unawaited(_safe(() => notifier.showDesktop(DesktopNotice(id: 'lock:${s.id}', title: 'Lock', body: body, characterRef: ref)), null));
  }

  /// Lets characters be the keyholder of the combination lock (off by default). Switching it
  /// off never ends a running session: only time, the keyholder or the emergency release do.
  Future<void> setPhoneLock(bool on) async {
    await settings.update(phoneLock: on);
    await _offerAbilitiesAgain();
  }

  /// Stop: always delivered, queued while offline. On the phone it stops the vibration, takes
  /// overlays down, ends the Do Not Disturb it set and puts the wallpaper back, at once.
  /// Nothing while the policy takes Stop away (a press from a stale notification or a queued one).
  Future<void> safeStop(SafeStopSource source) async {
    if (!canStop) return;
    await Future.wait([calls.safeStop(), sendEvent(SafeStopEventData(source: source))]);
  }

  /// Panic hide: clears what the desktop left on the phone (vibration, overlays, Do Not
  /// Disturb, wallpaper back to the saved one). The neutral screen is the UI's part.
  Future<void> panicHide() => calls.safeStop();

  void _onTap(NoticeTap t) {
    switch (t) {
      case OpenSession(:final sessionId):
        _clearChatNotifications(sessionId);
        _navigation.add(sessionId);
      case DesktopAction():
        unawaited(sendEvent(t.event));
      case MessageButtonTap(:final sessionId, :final messageId, :final buttonId):
        final open = chat.message(sessionId, messageId)?.buttons?.where((b) => b.id == buttonId).firstOrNull?.open;
        unawaited(pressButton(messageId, buttonId, open: open));
      case NoticeReply(:final sessionId, :final text):
        unawaited(sendText(sessionId, text));
      case OpenDesktopNotice():
        break;
    }
  }

  /// Taps on desktop notification actions that came in while the app was not running.
  Future<void> deliverQueuedTaps(List<NoticeTap> taps) async {
    for (final t in taps) {
      _onTap(t);
    }
  }

  void _onDeviceEvent(DeviceEvent e) {
    switch (e) {
      case ScreenChanged(:final on):
        _updatePresence(_presence.copyWith(screenOn: on));
      case BatteryChanged(:final battery):
        _updatePresence(_presence.copyWith(battery: battery));
      case StopPressed(:final source):
        unawaited(safeStop(source));
      case PushWake():
        unawaited(_onPushWake());
      case PushTokenChanged(:final token):
        unawaited(_onPushToken(token));
    }
  }

  // ---- Presence ----

  Future<void> _startSensors() async {
    final s = sensors;
    if (s == null) return;
    await _safe(() => s.start(drivingDetection: settings.drivingDetection, mediaPlayback: settings.mediaPlayback, phoneNotifications: settings.phoneNotifications), null);
    _presence = _presence.copyWith(sensors: s.state);
    _subs.add(s.changes.listen((state) => _updatePresence(_presence.copyWith(sensors: state))));
    _subs.add(s.notifications.listen(_onPhoneNotification));
    _subs.add(s.notificationsRemoved.listen(_onPhoneNotificationRemoved));
    _applySpeedAllowed();
  }

  void _onPhoneNotification(PhoneNotificationEventData n) {
    if (_pairing == null || !online || !settings.phoneNotifications) return;
    unawaited(sendEvent(n));
  }

  void _onPhoneNotificationRemoved(PhoneNotificationRemovedEventData n) {
    if (_pairing == null || !online || !settings.phoneNotifications) return;
    unawaited(sendEvent(n));
  }

  void _clearChatNotifications(String sessionId) {
    unawaited(_safe(() => notifier.cancelSession(sessionId), null));
    final ref = chat.session(sessionId)?.characterRef;
    if (ref != null) unawaited(_safe(() => notifier.cancelCharacter(ref), null));
  }

  /// Speed readings (the driving fallback) run only while the app is in front or the service runs.
  void _applySpeedAllowed() => sensors?.setSpeedAllowed(_presence.foreground || (_pairing != null && settings.serviceEnabled));

  void setForeground(bool fg) {
    final was = _presence.foreground;
    if (fg) {
      final waiting = [..._foregroundWaiters];
      _foregroundWaiters.clear();
      for (final w in waiting) {
        if (!w.isCompleted) w.complete();
      }
    }
    _updatePresence(_presence.copyWith(foreground: fg));
    if (fg) {
      final visible = _presence.visibleSession;
      if (visible != null) _clearChatNotifications(visible);
    }
    _applySpeedAllowed();
    if (!fg || was) return;
    if (_conn == null && _pairing != null) _connect();
    kick();
    // The user may be back from the system settings with a different location permission.
    unawaited(_refreshLocationAccess());
    // Back from Android's Notification Access screen, media playback and notification forwarding may now work.
    unawaited(_refreshMediaAccess());
    unawaited(_refreshNotificationAccess());
    // Back from the system settings, a permission may have been granted.
    unawaited(_safe(() => _offerAbilitiesAgain(), null).then((_) => refreshPermissions()));
    // The desktop skips stream.delta while the phone is in the background: catch up.
    if (online && _syncRequestId == null) unawaited(_requestSync(chat.syncCursor));
  }

  /// The app went to the background (paused or hidden, not just inactive). On iOS the app is
  /// suspended within seconds and its socket goes silent, so the connection is closed now: the
  /// desktop then knows at once that it must push instead.
  void enteredBackground() {
    if (isIos && _wakes == 0) unawaited(_stopConnection());
  }

  void setVisibleChat(String? sessionId) {
    _updatePresence(_presence.copyWith(chatVisible: () => sessionId));
    if (sessionId != null) _clearChatNotifications(sessionId);
  }

  void _updatePresence(Presence next) {
    final old = _presence;
    _presence = next;
    if (online) {
      unawaited(_sendPresence());
    } else if (_pairing != null && !_offlinePresenceQueued && next.visiblyDiffersFrom(old)) {
      // A change while offline still reaches the desktop, late, as an event (once per offline
      // spell; the live frame after welcome carries the latest state).
      _offlinePresenceQueued = true;
      unawaited(sendEvent(next.toEvent()));
    }
  }

  Future<void> _sendPresence({bool force = false}) async {
    final sent = _sentPresence;
    if (!force && sent != null && !_presence.differsFrom(sent)) return;
    _sentPresence = _presence;
    await _sendQuiet(_presence.toFrame());
  }

  // ---- Media: captures, voice messages, photos ----

  /// The camera screen, once the app is in front. A capture asked while the app is in the
  /// background posts a notification and waits (up to 5 minutes) for the user to open the app.
  Future<CapturedMedia?> _openCamera(CaptureRequest request) async {
    final what = request.video ? 'a video' : 'a photo';
    if (!await _toFront(request.characterRef, 'capture', 'asks for $what. Open Companion to take it.', const Duration(minutes: 5))) return null;
    final ui = captureUi;
    if (ui == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the camera screen is not ready', details: {'reason': 'no-screen'});
    return ui.capture(request);
  }

  /// The record screen for a voice request, once the app is in front (like [_openCamera]) and the
  /// microphone is allowed (asked for here if needed).
  Future<CapturedMedia?> _openRecorder(RecordRequest request) async {
    final wait = request.waitMs == null ? const Duration(minutes: 5) : Duration(milliseconds: request.waitMs!);
    if (!await _toFront(request.characterRef, 'record', 'asks for a voice recording. Open Companion to record it.', wait)) return null;
    final ui = recordUi;
    if (ui == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the record screen is not ready', details: {'reason': 'no-screen'});
    final mic = voiceRecorder;
    if (mic == null || !await _safe(mic.permitted, false)) {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'Companion has no microphone access', details: {'reason': 'microphone'});
    }
    return ui.record(request);
  }

  /// A character is calling (`voice-call`) while the app is not in front: a notification from them
  /// says so, and the call screen is waiting when the user opens the app.
  Future<void> _alertCall(CallSession call) async {
    if (_presence.foreground) return;
    final avatarId = chat.character(call.characterRef)?.avatar;
    final avatar = avatarId == null ? null : blobs.cached(avatarId)?.path;
    // Not a chat message: opening it must not take the user away from the call screen.
    await notifier.showDesktop(DesktopNotice(id: 'call:${call.callId}', title: call.name, body: 'is calling you. Open Companion to answer.', characterRef: call.characterRef, avatarPath: avatar));
  }

  /// Waits for the app to be in front. In the background it posts a notification from the
  /// character first ([messageId], [body]) and waits up to [wait]. False: the user never came.
  Future<bool> _toFront(String? ref, String messageId, String body, Duration wait) async {
    if (_presence.foreground) return true;
    final session = ref == null ? null : chat.sessionsOf(ref).firstOrNull;
    if (session != null) {
      final name = chat.character(ref!)?.name ?? 'Your character';
      // Only an avatar already on the phone: the user should not wait for the notification.
      final avatarId = chat.character(ref)?.avatar;
      final avatar = avatarId == null ? null : blobs.cached(avatarId)?.path;
      await _safe(() => notifier.showMessage(MessageNotice(sessionId: session.id, messageId: messageId, title: name, body: body, avatarPath: avatar)), null);
    }
    final w = Completer<void>();
    _foregroundWaiters.add(w);
    try {
      await w.future.timeout(wait);
      return true;
    } on TimeoutException {
      return false;
    } finally {
      _foregroundWaiters.remove(w);
    }
  }

  /// The local file of a voice message or photo sent from this phone, by its clientMessageId.
  String? localMedia(String clientMessageId) => _mediaLocal[clientMessageId];

  Future<void> _loadMedia() async {
    final out = await docs.read(_mediaOutDoc);
    if (out is List) {
      for (final e in out) {
        try {
          _mediaOut.add(_MediaOut.fromJson((e as Map).cast<String, Object?>()));
        } on Object {
          // A broken entry is dropped.
        }
      }
    }
    final local = await docs.read(_mediaLocalDoc);
    if (local is Map) {
      for (final e in local.entries) {
        if (e.key is String && e.value is String) _mediaLocal[e.key as String] = e.value as String;
      }
    }
  }

  Future<void> _saveMedia() async {
    await docs.write(_mediaOutDoc, [for (final m in _mediaOut) m.toJson()]);
    await docs.write(_mediaLocalDoc, _mediaLocal);
  }

  /// A new file in [mediaDir] (for the recorder or a copy of a photo).
  Future<String> newMediaPath(String extension) async {
    final dir = mediaDir ?? Directory.systemTemp;
    // Synchronous on purpose: a tiny call, and the recorder starts in the same gesture.
    dir.createSync(recursive: true);
    return '${dir.path}/${_now()}-${randomId().substring(0, 8)}.$extension';
  }

  Future<void> _queueMedia(_MediaOut m, String pendingText) async {
    // Nothing goes into a read-only thread.
    if (chat.readOnly(m.sessionId)) return;
    _mediaOut.add(m);
    _mediaLocal[m.clientMessageId] = m.path;
    await _saveMedia();
    await chat.addPending(PendingSend(
      clientMessageId: m.clientMessageId,
      sessionId: m.sessionId,
      text: pendingText,
      createdAt: _now(),
      mediaKind: m.kind.wire,
      mediaPath: m.path,
    ));
    notifyListeners();
    unawaited(_drainMedia());
  }

  /// Sends a recorded voice message (AAC in .m4a). Uploads now or on the next connection.
  Future<void> sendVoice(String sessionId, String path, {required int durationMs}) async {
    if (_pairing == null) return;
    await _queueMedia(
      _MediaOut(clientMessageId: randomId('cm-'), sessionId: sessionId, kind: MediaKind.voice, uploadId: newUploadId(), path: path, mime: 'audio/mp4', durationMs: durationMs),
      'Voice message (${(durationMs / 1000).round()} s)',
    );
  }

  /// Takes a photo with the app's own camera, signs it and sends it. False when cancelled.
  Future<bool> sendPhoto(String sessionId, {String? caption}) async {
    if (_pairing == null) return false;
    final ref = chat.session(sessionId)?.characterRef;
    final SignedCapture shot;
    try {
      shot = await captures.takeAndSign(CaptureRequest(characterRef: ref));
    } on CaptureCancelled {
      return false;
    }
    final c = caption?.trim();
    await _queueMedia(
      _MediaOut(
          clientMessageId: randomId('cm-'),
          sessionId: sessionId,
          kind: MediaKind.photo,
          uploadId: newUploadId(),
          path: shot.media.path,
          mime: shot.media.mime,
          caption: c == null || c.isEmpty ? null : c,
          capture: shot.proof),
      c == null || c.isEmpty ? 'Photo' : c,
    );
    return true;
  }

  /// Uploads queued media one by one, then sends each `send.media` (reliable). Stops when offline;
  /// the next welcome starts it again, and the upload resumes where it was.
  Future<void> _drainMedia() async {
    if (_drainingMedia) return;
    _drainingMedia = true;
    try {
      while (_mediaOut.isNotEmpty && online) {
        final m = _mediaOut.first;
        final file = File(m.path);
        if (!await file.exists()) {
          await _dropMedia(m);
          continue;
        }
        try {
          await uploads.upload(
            id: m.uploadId,
            data: await file.readAsBytes(),
            mime: m.mime,
            purpose: m.kind == MediaKind.voice ? UploadPurpose.voice : UploadPurpose.photo,
            sha256: m.capture?.sha256,
          );
        } on UploadRefused {
          m.attempts++;
          if (m.attempts >= maxMediaAttempts) {
            await _dropMedia(m);
            _notice = 'A ${m.kind == MediaKind.voice ? 'voice message' : 'photo'} could not be sent.';
          } else {
            m.uploadId = newUploadId();
            await _saveMedia();
          }
          notifyListeners();
          continue;
        } on Object {
          return; // offline or stalled: try again on the next connection
        }
        _mediaOut.remove(m);
        await _saveMedia();
        await _sendReliable(SendMediaFrame(
          seq: 0,
          sessionId: m.sessionId,
          clientMessageId: m.clientMessageId,
          kind: m.kind,
          upload: m.uploadId,
          durationMs: m.durationMs,
          caption: m.caption,
          capture: m.capture,
        ));
      }
    } finally {
      _drainingMedia = false;
    }
  }

  Future<void> _dropMedia(_MediaOut m) async {
    _mediaOut.remove(m);
    await _saveMedia();
    await chat.removePending(m.clientMessageId);
  }

  /// Voice messages and photos still waiting to upload.
  int get mediaQueued => _mediaOut.length;

  // ---- The desktop's policy ----

  /// `policy.apply` from the desktop: store the block, pin the settings, lock or unlock the
  /// per-character switches, engage the device-owner switches. Answers with the report the
  /// desktop shows in Settings → Companion.
  Future<Map<String, Object?>> applyPolicy(Map<String, Object?> args) async {
    final next = CompanionPolicy.fromApply(args);
    await _takePolicy(next);
    return _report();
  }

  Future<void> _takePolicy(CompanionPolicy next) async {
    final abilitiesBefore = calls.abilities();
    _policy = next;
    await _policyStore.save(next);
    final changed = await settings.applyPins(settings.pinsFrom(next.settings), lockOverrides: !next.allowCharacterOverrides);
    await _followSettings(changed);
    _ownerState = await _safe(() => deviceOwner.apply(next.deviceOwner ?? DeviceOwnerRules.none), _ownerState);
    await _safe(() => device.setStopAllowed(canStop), null);
    await _safe(refreshPermissions, null);
    notifyListeners();
    // A changed ability list goes out in a fresh hello, after the answer to this call has left.
    if (!listEquals(abilitiesBefore, calls.abilities())) {
      _reoffer?.cancel();
      _reoffer = Timer(const Duration(milliseconds: 500), () => unawaited(_offerAbilitiesAgain()));
    }
  }

  /// Unpairing: everything the policy held is let go (the device owner itself stays, see [releaseDeviceOwner]).
  Future<void> _releasePolicy() async {
    _policy = CompanionPolicy.none;
    final changed = await _safe(() => settings.applyPins(const {}, lockOverrides: false), <String>{});
    await _safe(() => _followSettings(changed), null);
    _ownerState = await _safe(() => deviceOwner.apply(DeviceOwnerRules.none), _ownerState);
    await _safe(() => device.setStopAllowed(true), null);
    await _safe(refreshPermissions, null);
  }

  /// Stops being Android's device owner. Only while the policy asks nothing of it.
  Future<bool> releaseDeviceOwner() async {
    if (_policy.deviceOwner != null) return false;
    _ownerState = await _safe(deviceOwner.release, _ownerState);
    notifyListeners();
    return !_ownerState.owner;
  }

  /// Asks the native side again (Settings opens).
  Future<void> refreshDeviceOwner() async {
    _ownerState = await _safe(deviceOwner.status, _ownerState);
    notifyListeners();
  }

  Map<String, Object?> _report() {
    final o = _ownerState;
    final want = _policy.deviceOwner;
    final problems = <String>[...o.problems];
    if (want != null && want.any && o.supported && !o.owner) {
      problems.add('The app is not the device owner, so uninstalling, force-stopping and permissions are not locked. Provision it with: adb shell dpm set-device-owner app.rpchat.companion/.CompanionAdminReceiver');
    }
    if (want != null && !o.supported) problems.add('This phone has no device-owner support (iOS): only the in-app half of the policy applies.');
    for (final g in permissionGaps) {
      problems.add('Pinned on, but ${g.line}');
    }
    return {
      'applied': true,
      'deviceOwner': !o.supported ? 'unsupported' : (o.owner ? 'owner' : 'none'),
      if (o.owner) ...{
        'uninstallBlocked': o.uninstallBlocked,
        'forceStopBlocked': o.forceStopBlocked,
        'permissionsLocked': o.permissionsLocked,
        'safeBootBlocked': o.safeBootBlocked,
        'factoryResetBlocked': o.factoryResetBlocked,
        'debuggingBlocked': o.debuggingBlocked,
      },
      if (problems.isNotEmpty) 'problems': problems,
    };
  }

  /// What the setters do after a change, for settings the policy changed instead.
  Future<void> _followSettings(Set<String> changed) async {
    if (changed.isEmpty) return;
    if (changed.contains('serviceEnabled')) await _applyService();
    if (changed.contains('drivingDetection')) await _safe(() async => sensors?.setDrivingDetection(settings.drivingDetection, ask: false), null);
    if (changed.contains('mediaPlayback')) await _safe(() async => sensors?.setMediaPlayback(settings.mediaPlayback), null);
    if (changed.contains('phoneNotifications')) await _safe(() async => sensors?.setPhoneNotifications(settings.phoneNotifications), null);
    if (changed.contains('health')) await _checkHealth();
    if (changed.contains('location')) {
      if (settings.anyAllowedFor('location')) {
        await _safe(location.restore, null);
      } else {
        await _safe(location.clearFences, null);
      }
    }
    if (changed.contains('phoneToys') || changed.contains('toysMaxStrength') || changed.contains('toysMaxMs')) {
      final anyToys = settings.anyAllowedFor('toys');
      if (!anyToys || changed.contains('toysMaxStrength') || changed.contains('toysMaxMs')) await _safe(() async => calls.find<ToysAbility>()?.stopAll(), null);
      await _safe(() => toys.setWanted(anyToys), null);
    }
    if (changed.contains('phoneFocus') && !settings.anyAllowedFor('focus')) await _safe(() async => calls.find<FocusAbility>()?.onSafeStop(), null);
    if (changed.contains('phoneOverlay') && !settings.anyAllowedFor('overlay')) await _safe(() async => calls.find<OverlayAbility>()?.onSafeStop(), null);
    if ((changed.contains('phoneVibrate') || changed.contains('vibrateMaxMs')) && !settings.anyAllowedFor('vibrate')) await _safe(() async => calls.find<VibrateAbility>()?.onSafeStop(), null);
    if (changed.contains('phoneAudio') && !settings.anyAllowedFor('audio')) await _safe(() async => calls.find<AudioAbility>()?.onSafeStop(), null);
    if (changed.contains('cameraCaptures') && !settings.anyAllowedFor('capture')) await _safe(() async => calls.find<CaptureAbility>()?.onSafeStop(), null);
    if (changed.contains('voiceRequests') && !settings.anyAllowedFor('record')) await _safe(() async => calls.find<RecordAbility>()?.onSafeStop(), null);
    if (changed.contains('voiceRequests') && !settings.anyAllowedFor('record')) await _safe(() async => calls.find<VoiceCallAbility>()?.onSafeStop(), null);
    await _extrasOff();
  }

  // ---- Settings ----

  Future<void> setServiceEnabled(bool on) async {
    await settings.update(serviceEnabled: on);
    await _applyService();
  }

  Future<void> setDesktopNotifications(bool on) => settings.update(desktopNotifications: on);

  /// How driving is detected right now (for Settings).
  DrivingMode get drivingMode => sensors?.mode ?? DrivingMode.off;

  /// Switches driving detection on (asking for activity recognition, or location when that is
  /// refused) or off.
  Future<DrivingMode> setDrivingDetection(bool on) async {
    if (settings.isPinned('drivingDetection')) return drivingMode;
    await settings.update(drivingDetection: on);
    final mode = await sensors?.setDrivingDetection(on, ask: on) ?? DrivingMode.off;
    notifyListeners();
    return mode;
  }

  /// How media playback reporting is working right now (for Settings).
  MediaMode get mediaMode => sensors?.mediaMode ?? MediaMode.off;

  /// Switches media playback reporting on or off.
  Future<MediaMode> setMediaPlayback(bool on) async {
    if (settings.isPinned('mediaPlayback')) return mediaMode;
    await settings.update(mediaPlayback: on);
    final mode = await sensors?.setMediaPlayback(on) ?? MediaMode.off;
    notifyListeners();
    return mode;
  }

  /// Opens Android's Notification Access settings so the user can allow reading media playback.
  Future<void> openMediaSettings() async {
    final s = sensors;
    if (s == null) return;
    await _safe(s.openMediaSettings, null);
  }

  Future<void> _refreshMediaAccess() async {
    final s = sensors;
    if (s == null || !settings.mediaPlayback) return;
    final was = s.mediaMode;
    await _safe(() => s.refreshMediaAccess(settings.mediaPlayback), was);
    if (s.mediaMode != was) notifyListeners();
  }

  /// How phone notification forwarding is working right now (for Settings).
  NotificationForwardMode get phoneNotificationMode => sensors?.notificationMode ?? NotificationForwardMode.off;

  /// Switches forwarding of notifications from other apps on or off.
  Future<NotificationForwardMode> setPhoneNotifications(bool on) async {
    if (settings.isPinned('phoneNotifications')) return phoneNotificationMode;
    final was = calls.abilities();
    await settings.update(phoneNotifications: on);
    final mode = await sensors?.setPhoneNotifications(on) ?? NotificationForwardMode.off;
    notifyListeners();
    if (!listEquals(was, calls.abilities())) await _rehello();
    return mode;
  }

  /// Opens Android's Notification Access settings so the user can allow reading notifications.
  Future<void> openNotificationAccessSettings() async {
    final s = sensors;
    if (s == null) return;
    await _safe(s.openNotificationSettings, null);
  }

  Future<void> _refreshNotificationAccess() async {
    final s = sensors;
    if (s == null || !settings.phoneNotifications) return;
    final wasMode = s.notificationMode;
    final wasAbilities = calls.abilities();
    await _safe(() => s.refreshNotificationAccess(settings.phoneNotifications), wasMode);
    if (s.notificationMode != wasMode) notifyListeners();
    if (!listEquals(wasAbilities, calls.abilities())) await _rehello();
  }

  /// Health Connect is installed here: Settings offers the health switch only then.
  bool get healthAvailable => _healthAvailable;

  Future<void> _checkHealth() async {
    final h = health;
    _healthAvailable = h != null && await _safe(h.available, false);
    _healthReady = _healthAvailable && settings.anyAllowedFor('health') && await _safe(h!.permitted, false);
  }

  /// Sets one ability permission for a single character, without affecting other characters.
  /// Works whether or not the lock is currently locked.
  Future<bool> setCharacterPermission(String characterRef, String ability, bool allowed) async {
    if (settings.characterPermissionLocked(ability)) return false;
    if (ability == 'health' && allowed) {
      final h = health;
      final ok = h != null && await _safe(h.available, false) && await _safe(h.requestPermission, false);
      if (!ok) return false;
    }
    await settings.setCharacterPermission(characterRef, ability, allowed);
    switch (ability) {
      case 'health':
        await _checkHealth();
      case 'location':
        if (settings.anyAllowedFor('location')) {
          await _safe(location.restore, null);
        } else {
          await _safe(location.clearFences, null);
        }
      case 'toys':
        final anyToys = settings.anyAllowedFor('toys');
        if (!anyToys) await _safe(() async => calls.find<ToysAbility>()?.stopAll(), null);
        await _safe(() => toys.setWanted(anyToys), null);
      case 'focus':
        if (!settings.anyAllowedFor('focus')) await _safe(() async => calls.find<FocusAbility>()?.onSafeStop(), null);
      case 'overlay':
        if (!settings.anyAllowedFor('overlay')) await _safe(() async => calls.find<OverlayAbility>()?.onSafeStop(), null);
      case 'vibrate':
        if (!settings.anyAllowedFor('vibrate')) await _safe(() async => calls.find<VibrateAbility>()?.onSafeStop(), null);
      case 'audio':
        if (!settings.anyAllowedFor('audio')) await _safe(() async => calls.find<AudioAbility>()?.onSafeStop(), null);
      case 'capture':
        if (!settings.anyAllowedFor('capture')) await _safe(() async => calls.find<CaptureAbility>()?.onSafeStop(), null);
      case 'record':
        if (!settings.anyAllowedFor('record')) await _safe(() async => calls.find<RecordAbility>()?.onSafeStop(), null);
      case 'usage' || 'alert' || 'system-settings' || 'torch' || 'app-block':
        await _extrasOff();
      case 'widget':
        // Off for everyone clears the widgets; off for one character hides its pack widgets.
        if (!settings.anyAllowedFor('widget')) {
          await _safe(() async => calls.find<WidgetAbility>()?.turnedOff(), null);
        } else {
          await _safe(() async => calls.find<WidgetAbility>()?.refresh(), null);
        }
      default:
        break;
    }
    notifyListeners();
    await _offerAbilitiesAgain();
    return true;
  }

  /// Resets all per-character overrides for [characterRef] back to global defaults.
  Future<void> clearCharacterPermissions(String characterRef) async {
    await settings.clearCharacterPermissions(characterRef);
    await _safe(() async => calls.find<WidgetAbility>()?.refresh(), null);
    await _checkHealth();
    await _safe(() => toys.setWanted(settings.anyAllowedFor('toys')), null);
    notifyListeners();
    await _offerAbilitiesAgain();
  }

  /// Switches health data on (asking Health Connect for access) or off. False when access was not
  /// granted. The desktop learns the new ability list on the next connection, which starts now.
  Future<bool> setHealth(bool on) async {
    if (settings.isPinned('health')) return settings.health == on;
    final h = health;
    var ok = true;
    if (on) ok = h != null && await _safe(h.available, false) && await _safe(h.requestPermission, false);
    await settings.update(health: on && ok);
    final was = calls.abilities();
    await _checkHealth();
    notifyListeners();
    if (!listEquals(was, calls.abilities())) await _rehello();
    return ok;
  }

  /// The location switch. Off removes every geofence. Either way the desktop hears at once: the
  /// connection starts over so `hello` lists the abilities again.
  Future<void> setLocationEnabled(bool on) async {
    if (settings.isPinned('location')) return;
    final was = location.available;
    await settings.update(location: on);
    if (on) {
      await _safe(location.restore, null);
    } else {
      await _safe(location.clearFences, null);
    }
    if (location.available != was) await _rehello();
  }

  Future<void> _refreshLocationAccess() async {
    final was = location.available;
    final wasAlways = location.access;
    await location.refreshAccess();
    if (location.access != wasAlways) await _safe(location.restore, null);
    if (location.available != was) await _rehello();
  }

  /// Location permission asked from the Settings screen.
  Future<void> requestLocationPermission({bool background = false}) async {
    final was = location.available;
    if (background) {
      await location.requestBackground();
    } else {
      await location.requestForeground();
    }
    if (location.available != was) await _rehello();
  }

  /// Reconnects so the next `hello` carries the current abilities.
  Future<void> _rehello() async {
    if (_conn == null || _pairing == null) return;
    await _stopConnection();
    _connect();
    notifyListeners();
  }

  /// The switches of the phone-action abilities. The desktop learns the new list at once.
  Future<void> setPhoneAbilities({
    bool? alarms,
    bool? focus,
    bool? overlay,
    bool? vibrate,
    int? vibrateMaxMs,
    bool? wallpaper,
    bool? wallpaperLockScreen,
    bool? mediaControl,
    bool? widget,
    bool? neutralWidget,
    bool? usage,
    bool? alerts,
    bool? systemSettings,
    bool? torch,
    bool? screenshot,
    bool? appBlock,
    int? appBlockMaxMs,
  }) async {
    await settings.update(
      phoneUsage: usage,
      phoneAlerts: alerts,
      phoneSystemSettings: systemSettings,
      phoneTorch: torch,
      phoneScreenshot: screenshot,
      phoneAppBlock: appBlock,
      appBlockMaxMs: appBlockMaxMs,
      phoneMediaControl: mediaControl,
      phoneWidget: widget,
      neutralWidget: neutralWidget,
      phoneAlarms: alarms,
      phoneFocus: focus,
      phoneOverlay: overlay,
      phoneVibrate: vibrate,
      vibrateMaxMs: vibrateMaxMs,
      phoneWallpaper: wallpaper,
      wallpaperLockScreen: wallpaperLockScreen,
    );
    // Turning one off ends what it is doing now (the wallpaper stays until restore or Stop).
    if (focus == false && !settings.phoneFocus) await _safe(() async => calls.find<FocusAbility>()?.onSafeStop(), null);
    if (overlay == false && !settings.phoneOverlay) await _safe(() async => calls.find<OverlayAbility>()?.onSafeStop(), null);
    if (vibrate == false && !settings.phoneVibrate) await _safe(() async => calls.find<VibrateAbility>()?.onSafeStop(), null);
    await _extrasOff();
    // Off clears the widget; the neutral card takes over (or lets go) at once.
    if (widget == false && !settings.anyAllowedFor('widget')) await _safe(() async => calls.find<WidgetAbility>()?.turnedOff(), null);
    if (neutralWidget != null) await _safe(() async => calls.find<WidgetAbility>()?.refresh(), null);
    await _offerAbilitiesAgain();
  }

  /// Ends what an extra ability left running once no character may use it any more.
  Future<void> _extrasOff() async {
    if (!settings.anyAllowedFor('alert')) await _safe(() async => calls.find<AlertAbility>()?.onSafeStop(), null);
    if (!settings.anyAllowedFor('system-settings')) await _safe(() async => calls.find<SystemSettingsAbility>()?.onSafeStop(), null);
    if (!settings.anyAllowedFor('torch')) await _safe(() async => calls.find<TorchAbility>()?.onSafeStop(), null);
    if (!settings.anyAllowedFor('app-block')) await _safe(() async => calls.find<AppBlockAbility>()?.end('switched-off'), null);
    calls.find<UsageAbility>()?.refresh();
  }

  Future<void> refreshPhoneCaps() async {
    try {
      _caps = await phone.caps();
      _capsKnown = true;
    } on Object {
      // Keep what was there.
    }
    calls.find<UsageAbility>()?.refresh();
    notifyListeners();
  }

  /// [_caps] came from the phone (before that every permission in it reads false).
  bool _capsKnown = false;

  /// Looks at every permission a pinned switch needs. Only while the policy pins anything.
  Future<void> refreshPermissions() async {
    if (!settings.managed) {
      if (!identical(_permissions, PermissionState.unknown)) {
        _permissions = PermissionState.unknown;
        notifyListeners();
      }
      return;
    }
    final h = health;
    final bleState = await _safe<BleState?>(toys.ble.state, null);
    _permissions = PermissionState(
      notifications: await _safe<bool?>(notifier.permitted, null),
      location: location.access,
      driving: sensors?.mode,
      media: sensors?.mediaMode,
      notificationAccess: sensors?.notificationMode,
      healthInstalled: h == null ? null : _healthAvailable,
      health: h == null || !_healthAvailable ? null : await _safe<bool?>(h.permitted, null),
      healthSleep: h == null || !_healthAvailable ? null : await _safe<bool?>(h.sleepPermitted, null),
      caps: _capsKnown ? _caps : null,
      camera: await _safe<bool?>(runtimePermissions.camera, null),
      microphone: await _safe<bool?>(runtimePermissions.microphone, null),
      bluetooth: bleState == null || bleState == BleState.unknown ? null : bleState != BleState.unauthorized,
    );
    notifyListeners();
  }

  /// The button of a [PermissionGap]: asks for the permission, or opens the screen where it is
  /// granted (the app looks again when the user comes back). A permission refused for good opens
  /// the app's page in the system settings.
  Future<void> fixPermission(PermissionFix fix) async {
    Future<void> orAppSettings(bool granted) async {
      if (!granted) await _safe(runtimePermissions.openAppSettings, null);
    }

    switch (fix) {
      case PermissionFix.notifications:
        await orAppSettings(await _safe(notifier.requestPermission, false));
      case PermissionFix.location:
        await requestLocationPermission();
        await orAppSettings(location.access != LocationAccess.denied);
      case PermissionFix.backgroundLocation:
        await requestLocationPermission(background: true);
        await orAppSettings(location.access == LocationAccess.always);
      case PermissionFix.activityRecognition:
        final mode = await _safe(() async => await sensors?.setDrivingDetection(true, ask: true) ?? DrivingMode.off, DrivingMode.noPermission);
        await orAppSettings(mode != DrivingMode.noPermission);
      case PermissionFix.notificationAccess:
        await openNotificationAccessSettings();
      case PermissionFix.health:
        final h = health;
        if (h != null) await _safe(h.requestPermission, false);
        final was = calls.abilities();
        await _checkHealth();
        if (!listEquals(was, calls.abilities())) await _rehello();
      case PermissionFix.doNotDisturb:
        await _safe(phone.openPolicySettings, null);
      case PermissionFix.overlay:
        await _safe(phone.openOverlaySettings, null);
      case PermissionFix.exactAlarms:
        await _safe(runtimePermissions.requestExactAlarms, false);
      case PermissionFix.camera:
        await orAppSettings(await _safe(runtimePermissions.requestCamera, false));
      case PermissionFix.microphone:
        await orAppSettings(await _safe(runtimePermissions.requestMicrophone, false));
      case PermissionFix.bluetooth:
        await orAppSettings(await _safe(toys.ble.requestPermission, false));
        await _safe(() => toys.setWanted(settings.anyAllowedFor('toys')), null);
      case PermissionFix.usageAccess:
        await _safe(() async => extras?.open(ExtrasScreen.usage), null);
      case PermissionFix.fullScreenAlerts:
        await _safe(() async => extras?.open(ExtrasScreen.fullScreen), null);
      case PermissionFix.writeSettings:
        await _safe(() async => extras?.open(ExtrasScreen.writeSettings), null);
      case PermissionFix.accessibility:
        await _safe(() async => extras?.open(ExtrasScreen.accessibility), null);
    }
    await _offerAbilitiesAgain();
    await refreshPermissions();
  }

  /// hello is the only place abilities are offered: reconnect when the list changed.
  Future<void> _offerAbilitiesAgain() async {
    await refreshPhoneCaps();
    if (!online || listEquals(calls.abilities(), _offered)) return;
    await _stopConnection();
    _connect();
  }

  /// Lets the desktop use the toys paired here (off by default). Off stops them and lets them go;
  /// on connects the remembered ones. The desktop learns the new ability list at once.
  Future<void> setPhoneToys(bool on) async {
    if (settings.isPinned('phoneToys')) return;
    await settings.update(phoneToys: on);
    if (!on) await _safe(() async => calls.find<ToysAbility>()?.stopAll(), null);
    await _safe(() => toys.setWanted(on), null);
    await _offerAbilitiesAgain();
  }

  /// The phone's own toy caps. Lower ones stop what plays (it was started under the old ones).
  Future<void> setToyCaps({double? maxStrength, int? maxMs}) async {
    final tighter = (maxStrength != null && maxStrength < settings.toysMaxStrength) || (maxMs != null && maxMs < settings.toysMaxMs);
    await settings.update(toysMaxStrength: maxStrength, toysMaxMs: maxMs);
    if (tighter) await _safe(() async => calls.find<ToysAbility>()?.stopAll(), null);
  }

  /// One remembered toy's own caps (Toys screen); `clear…` puts that cap back to the phone's
  /// global one. A lower effective cap stops what the toy plays (started under the old one); the
  /// other toys play on.
  Future<void> setToyCapsFor(String id, {double? maxStrength, int? maxMs, bool clearStrength = false, bool clearDuration = false}) async {
    final global = ToyCaps(settings.toysMaxStrength, settings.toysMaxMs);
    final before = await toys.setCaps(id, maxStrength: maxStrength, maxDurationMs: maxMs, clearStrength: clearStrength, clearDuration: clearDuration);
    final after = toys.byId(id);
    if (before == null || after == null) return;
    if (global.forToy(before).looserThan(global.forToy(after))) await _safe(() async => calls.find<ToysAbility>()?.stopToy(id), null);
  }

  /// Audio from the desktop. Switching it off stops what plays.
  Future<void> setPhoneAudio(bool on) async {
    if (settings.isPinned('phoneAudio')) return;
    await settings.update(phoneAudio: on);
    if (!on) await _safe(() async => calls.find<AudioAbility>()?.onSafeStop(), null);
  }

  /// Photo requests (`capture`). Off closes a camera screen that is open for a request.
  Future<void> setCameraCaptures(bool on) async {
    if (settings.isPinned('cameraCaptures')) return;
    await settings.update(cameraCaptures: on);
    if (!on) await _safe(() async => calls.find<CaptureAbility>()?.onSafeStop(), null);
    await _offerAbilitiesAgain();
  }

  /// Voice requests (`record`). Off closes a record screen that is open for a request.
  Future<void> setVoiceRequests(bool on) async {
    if (settings.isPinned('voiceRequests')) return;
    await settings.update(voiceRequests: on);
    if (!on) await _safe(() async => calls.find<RecordAbility>()?.onSafeStop(), null);
    await _offerAbilitiesAgain();
  }

  Future<void> _applyService() async {
    // Android only: iOS has no foreground service (the native side ignores these calls anyway).
    if (isIos) return;
    final on = _pairing != null && settings.serviceEnabled;
    _applySpeedAllowed();
    await _safe(() => device.setServiceRunning(on), null);
    if (on) await _safe(() => device.setServiceStatus(online ? 'Connected' : 'Connecting…'), null);
  }

  @override
  void dispose() {
    _reminders?.cancel();
    _lockTicker?.cancel();
    _reoffer?.cancel();
    for (final s in _subs) {
      unawaited(s.cancel());
    }
    unawaited(sensors?.dispose());
    unawaited(_conn?.stop());
    unawaited(tailnet.stop());
    unawaited(_navigation.close());
    unawaited(pageServer.stop());
    location.dispose();
    unawaited(blobs.close());
    toys.dispose();
    super.dispose();
  }
}
