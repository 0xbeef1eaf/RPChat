import 'package:flutter/foundation.dart';

import '../store/store.dart';

/// The app's own settings. Stored with the other documents.
class Settings extends ChangeNotifier {
  Settings(this._store);
  final DocStore _store;

  /// Keep the connection open in the background with a foreground service.
  bool serviceEnabled = true;

  /// Ask for a fingerprint, face or the phone's PIN when the app opens.
  bool appLock = false;

  /// Ask the keyboard not to learn from what is typed in the app (Gboard shows its incognito mode).
  bool privateKeyboard = true;

  /// Let the desktop show notifications on this phone (the `notifications` ability).
  bool desktopNotifications = true;

  /// Remind about to-do items when they are due (a notification with the item's shown title).
  bool todoReminders = true;
  /// Let characters use this phone's location and geofences (the `location` ability). Off until
  /// the user turns it on and grants the permission.
  bool location = false;
  /// Tell the desktop when you are driving (activity recognition, or speed). Off by default.
  bool drivingDetection = false;

  /// Tell the desktop what music, videos or podcasts are playing on this phone. Off by default.
  bool mediaPlayback = false;

  /// Forward notifications from other apps on this phone to the desktop. Off by default.
  bool phoneNotifications = false;

  /// Let characters read steps, workouts and sleep from Health Connect (the `health` ability). Off by default.
  bool health = false;
  /// Let the desktop show characters' calendars here (the `calendar` ability).
  bool calendar = true;

  // Acting on the phone itself: each ability has its own switch, all off until the user turns
  // them on.

  /// Alarms set by the desktop (`alarm`).
  bool phoneAlarms = false;

  /// Do Not Disturb from the desktop (`focus`).
  bool phoneFocus = false;

  /// Overlays above other apps (`overlay`, `sdk.phone.flash`).
  bool phoneOverlay = false;

  /// Vibration patterns (`vibrate`), and the cap on one run in ms.
  bool phoneVibrate = false;
  int vibrateMaxMs = 60000;

  /// Wallpaper changes (`wallpaper`); the lock screen has its own switch.
  bool phoneWallpaper = false;
  bool wallpaperLockScreen = false;

  /// The camera screen's countdown before a shot or recording starts, in seconds (0: none). The
  /// user picks it on the camera screen; a request may suggest another for itself.
  int captureCountdownSeconds = 0;

  /// App usage: top apps, the app in front, watch lists (`usage`).
  bool phoneUsage = false;

  /// Full-screen alerts, over the lock screen too (`alert`).
  bool phoneAlerts = false;

  /// Brightness, the screen timeout, ringtone and notification sound (`system-settings`).
  bool phoneSystemSettings = false;

  /// The camera light (`torch`).
  bool phoneTorch = false;

  /// Screenshots; Android asks every time as well (`screenshot`).
  bool phoneScreenshot = false;

  /// Blocking apps for a while (`app-block`), and the longest one block may last, ms.
  bool phoneAppBlock = false;
  int appBlockMaxMs = 3600000;

  /// Play, pause, skip and set the volume of the music player, and open music links (`media-control`).
  bool phoneMediaControl = false;

  /// The home-screen widget (`widget`): on, since nothing shows until the user places one.
  bool phoneWidget = true;

  /// The widget shows a neutral card instead of the character's picture and words.
  bool neutralWidget = false;

  /// Let the desktop play audio on this phone (the `audio` ability).
  bool phoneAudio = true;

  /// Play desktop audio through the speaker when no headphones are connected.
  bool audioSpeaker = false;

  /// The loudest desktop audio may play, 0.1..1 of the phone's media volume.
  double audioVolumeCap = 0.8;

  /// Let characters ask for a photo or clip from this phone's camera (the `capture` ability).
  bool cameraCaptures = true;

  /// Let characters ask for a voice recording from this phone's microphone (the `record` ability).
  bool voiceRequests = true;

  /// Let the desktop drive the toys paired on this phone (the `toys` ability). Off by default.
  bool phoneToys = false;

  /// The phone's own toy caps, on top of the desktop's: strongest output 0.05..1, and the longest
  /// one vibrate or pattern may run, ms.
  double toysMaxStrength = 1.0;
  int toysMaxMs = 600000;

  /// Let characters be the keyholder of your combination lock (the `lock` ability). Off by default.
  bool phoneLock = false;

  /// The hard limit on any lock session, ms: it can be opened then, whatever the keyholder says.
  int lockMaxMs = 7 * 86400000;

  /// How long "clear memory" flashes and reads numbers after a combination is set, ms.
  int memoryClearMs = 20000;

  /// Per-character ability overrides: `characterRef -> { abilityName -> allowed }`.
  /// When absent for a character+ability pair, the global switch above acts as the default.
  Map<String, Map<String, bool>> characterPermissions = {};

  // ---- The policy's pins (`companion.settings`, see companion_policy.dart) ----

  /// Setting key -> the value the desktop's policy pins it to. Pinned keys ignore [update].
  Map<String, Object> _pins = const {};

  /// The user's own values of the pinned keys, put back when the policy lets go of them.
  Map<String, Object> _own = {};

  /// The policy locks the per-character permission switches.
  bool overridesLocked = false;

  /// Whether the policy pins [key] (a field name of this class) to one value the user cannot change.
  /// The safety caps too: the desktop's policy is trusted to set them either way.
  bool isPinned(String key) => _pins.containsKey(key);

  /// The value the policy pins [key] to, or null when it is not pinned.
  Object? pinnedValue(String key) => _pins[key];

  /// Whether anything here is held by the policy.
  bool get managed => _pins.isNotEmpty || overridesLocked;

  /// How many settings the policy pins.
  int get heldCount => _pins.length;

  /// Whether the switch for [characterRef]'s [ability] can be changed by the user.
  bool characterPermissionLocked(String ability) => overridesLocked || isPinned(abilitySetting[ability] ?? '');

  /// Which setting decides each ability (mirrors `COMPANION_ABILITY_SETTING` on the desktop).
  static const abilitySetting = <String, String>{
    'notifications': 'desktopNotifications',
    'calendar': 'calendar',
    'audio': 'phoneAudio',
    'capture': 'cameraCaptures',
    'record': 'voiceRequests',
    'location': 'location',
    'health': 'health',
    'vibrate': 'phoneVibrate',
    'alarm': 'phoneAlarms',
    'focus': 'phoneFocus',
    'wallpaper': 'phoneWallpaper',
    'media-control': 'phoneMediaControl',
    'widget': 'phoneWidget',
    'overlay': 'phoneOverlay',
    'toys': 'phoneToys',
    'lock': 'phoneLock',
    'usage': 'phoneUsage',
    'alert': 'phoneAlerts',
    'system-settings': 'phoneSystemSettings',
    'torch': 'phoneTorch',
    'screenshot': 'phoneScreenshot',
    'app-block': 'phoneAppBlock',
  };

  /// The keys a policy may pin, with how to read and write each (mirrors `COMPANION_POLICY_SETTINGS`).
  late final Map<String, ({Object Function() get, void Function(Object v) set})> _fields = {
    'serviceEnabled': (get: () => serviceEnabled, set: (v) => serviceEnabled = v as bool),
    'privateKeyboard': (get: () => privateKeyboard, set: (v) => privateKeyboard = v as bool),
    'desktopNotifications': (get: () => desktopNotifications, set: (v) => desktopNotifications = v as bool),
    'todoReminders': (get: () => todoReminders, set: (v) => todoReminders = v as bool),
    'calendar': (get: () => calendar, set: (v) => calendar = v as bool),
    'location': (get: () => location, set: (v) => location = v as bool),
    'drivingDetection': (get: () => drivingDetection, set: (v) => drivingDetection = v as bool),
    'mediaPlayback': (get: () => mediaPlayback, set: (v) => mediaPlayback = v as bool),
    'phoneNotifications': (get: () => phoneNotifications, set: (v) => phoneNotifications = v as bool),
    'health': (get: () => health, set: (v) => health = v as bool),
    'phoneAudio': (get: () => phoneAudio, set: (v) => phoneAudio = v as bool),
    'audioSpeaker': (get: () => audioSpeaker, set: (v) => audioSpeaker = v as bool),
    'audioVolumeCap': (get: () => audioVolumeCap, set: (v) => audioVolumeCap = (v as num).toDouble().clamp(0.1, 1.0)),
    'cameraCaptures': (get: () => cameraCaptures, set: (v) => cameraCaptures = v as bool),
    'voiceRequests': (get: () => voiceRequests, set: (v) => voiceRequests = v as bool),
    'phoneAlarms': (get: () => phoneAlarms, set: (v) => phoneAlarms = v as bool),
    'phoneFocus': (get: () => phoneFocus, set: (v) => phoneFocus = v as bool),
    'phoneOverlay': (get: () => phoneOverlay, set: (v) => phoneOverlay = v as bool),
    'phoneVibrate': (get: () => phoneVibrate, set: (v) => phoneVibrate = v as bool),
    'vibrateMaxMs': (get: () => vibrateMaxMs, set: (v) => vibrateMaxMs = (v as num).round().clamp(1000, 3600000)),
    'phoneWallpaper': (get: () => phoneWallpaper, set: (v) => phoneWallpaper = v as bool),
    'wallpaperLockScreen': (get: () => wallpaperLockScreen, set: (v) => wallpaperLockScreen = v as bool),
    'phoneUsage': (get: () => phoneUsage, set: (v) => phoneUsage = v as bool),
    'phoneAlerts': (get: () => phoneAlerts, set: (v) => phoneAlerts = v as bool),
    'phoneSystemSettings': (get: () => phoneSystemSettings, set: (v) => phoneSystemSettings = v as bool),
    'phoneTorch': (get: () => phoneTorch, set: (v) => phoneTorch = v as bool),
    'phoneScreenshot': (get: () => phoneScreenshot, set: (v) => phoneScreenshot = v as bool),
    'phoneAppBlock': (get: () => phoneAppBlock, set: (v) => phoneAppBlock = v as bool),
    'appBlockMaxMs': (get: () => appBlockMaxMs, set: (v) => appBlockMaxMs = (v as num).round().clamp(60000, 8 * 3600000)),
    'phoneMediaControl': (get: () => phoneMediaControl, set: (v) => phoneMediaControl = v as bool),
    'phoneWidget': (get: () => phoneWidget, set: (v) => phoneWidget = v as bool),
    'neutralWidget': (get: () => neutralWidget, set: (v) => neutralWidget = v as bool),
    'phoneToys': (get: () => phoneToys, set: (v) => phoneToys = v as bool),
    'toysMaxStrength': (get: () => toysMaxStrength, set: (v) => toysMaxStrength = (v as num).toDouble().clamp(0.05, 1.0)),
    'toysMaxMs': (get: () => toysMaxMs, set: (v) => toysMaxMs = (v as num).round().clamp(1000, 3600000)),
    'phoneLock': (get: () => phoneLock, set: (v) => phoneLock = v as bool),
    'lockMaxMs': (get: () => lockMaxMs, set: (v) => lockMaxMs = (v as num).round().clamp(3600000, 90 * 86400000)),
    'memoryClearMs': (get: () => memoryClearMs, set: (v) => memoryClearMs = (v as num).round().clamp(10000, 60000)),
  };

  /// Pure: [raw] (the policy's `settings` object) as pins, keeping only keys this phone knows with
  /// a value of the right type.
  Map<String, Object> pinsFrom(Object? raw) {
    if (raw is! Map) return const {};
    final out = <String, Object>{};
    for (final e in raw.entries) {
      final f = _fields[e.key];
      if (f == null) continue;
      final current = f.get();
      final v = e.value;
      if (current is bool && v is bool) out[e.key as String] = v;
      if (current is num && v is num && v.isFinite) out[e.key as String] = v;
    }
    return out;
  }

  /// Takes the policy's pins: a newly pinned key's own value is kept aside, a key no longer pinned
  /// gets it back. Returns the keys whose effective value changed.
  Future<Set<String>> applyPins(Map<String, Object> pins, {required bool lockOverrides}) async {
    final before = {for (final k in _fields.keys) k: _fields[k]!.get()};
    final own = Map<String, Object>.from(_own);
    for (final k in _pins.keys) {
      if (!pins.containsKey(k) && own.containsKey(k)) _fields[k]!.set(own.remove(k)!);
    }
    for (final k in pins.keys) {
      if (!own.containsKey(k)) own[k] = _pins.containsKey(k) ? before[k]! : _fields[k]!.get();
    }
    _own = own;
    _pins = Map.unmodifiable(pins);
    overridesLocked = lockOverrides;
    _enforcePins();
    await update();
    return {for (final k in _fields.keys) if (_fields[k]!.get() != before[k]) k};
  }

  void _enforcePins() {
    for (final e in _pins.entries) {
      _fields[e.key]!.set(e.value);
    }
  }

  /// The global default for an ability when a character has no explicit override.
  bool globalAbilityDefault(String ability) => switch (ability) {
        'notifications' => desktopNotifications,
        'calendar' => calendar,
        'audio' => phoneAudio,
        'capture' => cameraCaptures,
        'record' => voiceRequests,
        'location' => location,
        'health' => health,
        'vibrate' => phoneVibrate,
        'alarm' => phoneAlarms,
        'focus' => phoneFocus,
        'wallpaper' => phoneWallpaper,
        'media-control' => phoneMediaControl,
        'widget' => phoneWidget,
        'overlay' => phoneOverlay,
        'toys' => phoneToys,
        'lock' => phoneLock,
        'usage' => phoneUsage,
        'alert' => phoneAlerts,
        'system-settings' => phoneSystemSettings,
        'torch' => phoneTorch,
        'screenshot' => phoneScreenshot,
        'app-block' => phoneAppBlock,
        _ => true,
      };

  /// Whether [characterRef] may use [ability].
  bool abilityAllowedFor(String characterRef, String ability) {
    // A pinned switch, or locked overrides, leave every character with the phone's own switch.
    if (characterPermissionLocked(ability)) return globalAbilityDefault(ability);
    final override = characterPermissions[characterRef]?[ability];
    return override ?? globalAbilityDefault(ability);
  }

  /// Whether at least one character (globally or via per-character override) may use [ability].
  bool anyAllowedFor(String ability) {
    if (globalAbilityDefault(ability)) return true;
    if (characterPermissionLocked(ability)) return false;
    return characterPermissions.values.any((m) => m[ability] == true);
  }

  /// Whether [characterRef] is allowed to use the combination lock.
  bool lockAllowedFor(String characterRef) => abilityAllowedFor(characterRef, 'lock');

  /// Whether any character is allowed to use the combination lock.
  bool get anyLockAllowed => anyAllowedFor('lock');

  /// Every known character allowed to use the combination lock.
  List<String> lockAllowedCharacters(Iterable<String> knownRefs) {
    final refs = <String>{...knownRefs, ...characterPermissions.keys};
    return [for (final ref in refs) if (lockAllowedFor(ref)) ref];
  }

  Future<void> setCharacterPermission(String characterRef, String ability, bool? allowed) async {
    if (characterPermissionLocked(ability)) return;
    final next = <String, Map<String, bool>>{
      for (final e in characterPermissions.entries) e.key: Map<String, bool>.from(e.value),
    };
    if (allowed == null) {
      next[characterRef]?.remove(ability);
      if (next[characterRef]?.isEmpty ?? false) next.remove(characterRef);
    } else {
      next.putIfAbsent(characterRef, () => {})[ability] = allowed;
    }
    characterPermissions = next;
    await update();
  }

  Future<void> clearCharacterPermissions(String characterRef) async {
    if (overridesLocked || !characterPermissions.containsKey(characterRef)) return;
    final next = <String, Map<String, bool>>{
      for (final e in characterPermissions.entries)
        if (e.key != characterRef) e.key: Map<String, bool>.from(e.value),
    };
    characterPermissions = next;
    await update();
  }

  Future<void> load() async {
    final j = await _store.read('settings');
    if (j is Map) {
      serviceEnabled = j['serviceEnabled'] as bool? ?? true;
      appLock = j['appLock'] as bool? ?? false;
      privateKeyboard = j['privateKeyboard'] as bool? ?? true;
      desktopNotifications = j['desktopNotifications'] as bool? ?? true;
      todoReminders = j['todoReminders'] as bool? ?? true;
      location = j['location'] as bool? ?? false;
      drivingDetection = j['drivingDetection'] as bool? ?? false;
      mediaPlayback = j['mediaPlayback'] as bool? ?? false;
      phoneNotifications = j['phoneNotifications'] as bool? ?? false;
      health = j['health'] as bool? ?? false;
      calendar = j['calendar'] as bool? ?? true;
      phoneAlarms = j['phoneAlarms'] as bool? ?? false;
      phoneFocus = j['phoneFocus'] as bool? ?? false;
      phoneOverlay = j['phoneOverlay'] as bool? ?? false;
      phoneVibrate = j['phoneVibrate'] as bool? ?? false;
      vibrateMaxMs = j['vibrateMaxMs'] as int? ?? 60000;
      phoneWallpaper = j['phoneWallpaper'] as bool? ?? false;
      wallpaperLockScreen = j['wallpaperLockScreen'] as bool? ?? false;
      captureCountdownSeconds = ((j['captureCountdownSeconds'] as num?)?.toInt() ?? 0).clamp(0, 30);
      phoneMediaControl = j['phoneMediaControl'] as bool? ?? false;
      phoneUsage = j['phoneUsage'] as bool? ?? false;
      phoneAlerts = j['phoneAlerts'] as bool? ?? false;
      phoneSystemSettings = j['phoneSystemSettings'] as bool? ?? false;
      phoneTorch = j['phoneTorch'] as bool? ?? false;
      phoneScreenshot = j['phoneScreenshot'] as bool? ?? false;
      phoneAppBlock = j['phoneAppBlock'] as bool? ?? false;
      appBlockMaxMs = ((j['appBlockMaxMs'] as num?)?.toInt() ?? 3600000).clamp(60000, 8 * 3600000);
      phoneWidget = j['phoneWidget'] as bool? ?? true;
      neutralWidget = j['neutralWidget'] as bool? ?? false;
      phoneAudio = j['phoneAudio'] as bool? ?? true;
      audioSpeaker = j['audioSpeaker'] as bool? ?? false;
      audioVolumeCap = ((j['audioVolumeCap'] as num?)?.toDouble() ?? 0.8).clamp(0.1, 1.0);
      cameraCaptures = j['cameraCaptures'] as bool? ?? true;
      voiceRequests = j['voiceRequests'] as bool? ?? true;
      phoneToys = j['phoneToys'] as bool? ?? false;
      toysMaxStrength = ((j['toysMaxStrength'] as num?)?.toDouble() ?? 1.0).clamp(0.05, 1.0);
      toysMaxMs = ((j['toysMaxMs'] as num?)?.toInt() ?? 600000).clamp(1000, 3600000);
      phoneLock = j['phoneLock'] as bool? ?? false;
      lockMaxMs = ((j['lockMaxMs'] as num?)?.toInt() ?? 7 * 86400000).clamp(3600000, 90 * 86400000);
      memoryClearMs = ((j['memoryClearMs'] as num?)?.toInt() ?? 20000).clamp(10000, 60000);
      final rawOwn = j['ownBeforePolicy'];
      _own = {};
      if (rawOwn is Map) {
        for (final e in rawOwn.entries) {
          if (e.key is String && _fields.containsKey(e.key) && (e.value is bool || e.value is num)) _own[e.key as String] = e.value as Object;
        }
      }
      final rawPerms = j['characterPermissions'];
      characterPermissions = {};
      if (rawPerms is Map) {
        for (final entry in rawPerms.entries) {
          if (entry.key is String && entry.value is Map) {
            final inner = <String, bool>{};
            for (final kv in (entry.value as Map).entries) {
              if (kv.key is String && kv.value is bool) inner[kv.key as String] = kv.value as bool;
            }
            if (inner.isNotEmpty) characterPermissions[entry.key as String] = inner;
          }
        }
      }
    }
    _enforcePins();
    notifyListeners();
  }

  Future<void> update({
    bool? serviceEnabled,
    bool? appLock,
    bool? privateKeyboard,
    bool? desktopNotifications,
    bool? todoReminders,
    bool? location,
    bool? drivingDetection,
    bool? mediaPlayback,
    bool? phoneNotifications,
    bool? health,
    bool? calendar,
    bool? phoneAlarms,
    bool? phoneFocus,
    bool? phoneOverlay,
    bool? phoneVibrate,
    int? vibrateMaxMs,
    bool? phoneWallpaper,
    bool? wallpaperLockScreen,
    int? captureCountdownSeconds,
    bool? phoneMediaControl,
    bool? phoneUsage,
    bool? phoneAlerts,
    bool? phoneSystemSettings,
    bool? phoneTorch,
    bool? phoneScreenshot,
    bool? phoneAppBlock,
    int? appBlockMaxMs,
    bool? phoneWidget,
    bool? neutralWidget,
    bool? phoneAudio,
    bool? audioSpeaker,
    double? audioVolumeCap,
    bool? cameraCaptures,
    bool? voiceRequests,
    bool? phoneToys,
    double? toysMaxStrength,
    int? toysMaxMs,
    bool? phoneLock,
    int? lockMaxMs,
    int? memoryClearMs,
  }) async {
    this.serviceEnabled = serviceEnabled ?? this.serviceEnabled;
    this.appLock = appLock ?? this.appLock;
    this.privateKeyboard = privateKeyboard ?? this.privateKeyboard;
    this.desktopNotifications = desktopNotifications ?? this.desktopNotifications;
    this.todoReminders = todoReminders ?? this.todoReminders;
    this.location = location ?? this.location;
    this.drivingDetection = drivingDetection ?? this.drivingDetection;
    this.mediaPlayback = mediaPlayback ?? this.mediaPlayback;
    this.phoneNotifications = phoneNotifications ?? this.phoneNotifications;
    this.health = health ?? this.health;
    this.calendar = calendar ?? this.calendar;
    this.phoneAlarms = phoneAlarms ?? this.phoneAlarms;
    this.phoneFocus = phoneFocus ?? this.phoneFocus;
    this.phoneOverlay = phoneOverlay ?? this.phoneOverlay;
    this.phoneVibrate = phoneVibrate ?? this.phoneVibrate;
    this.vibrateMaxMs = vibrateMaxMs ?? this.vibrateMaxMs;
    this.phoneWallpaper = phoneWallpaper ?? this.phoneWallpaper;
    this.wallpaperLockScreen = wallpaperLockScreen ?? this.wallpaperLockScreen;
    this.captureCountdownSeconds = (captureCountdownSeconds ?? this.captureCountdownSeconds).clamp(0, 30);
    this.phoneMediaControl = phoneMediaControl ?? this.phoneMediaControl;
    this.phoneUsage = phoneUsage ?? this.phoneUsage;
    this.phoneAlerts = phoneAlerts ?? this.phoneAlerts;
    this.phoneSystemSettings = phoneSystemSettings ?? this.phoneSystemSettings;
    this.phoneTorch = phoneTorch ?? this.phoneTorch;
    this.phoneScreenshot = phoneScreenshot ?? this.phoneScreenshot;
    this.phoneAppBlock = phoneAppBlock ?? this.phoneAppBlock;
    this.appBlockMaxMs = (appBlockMaxMs ?? this.appBlockMaxMs).clamp(60000, 8 * 3600000);
    this.phoneWidget = phoneWidget ?? this.phoneWidget;
    this.neutralWidget = neutralWidget ?? this.neutralWidget;
    this.phoneAudio = phoneAudio ?? this.phoneAudio;
    this.audioSpeaker = audioSpeaker ?? this.audioSpeaker;
    this.audioVolumeCap = (audioVolumeCap ?? this.audioVolumeCap).clamp(0.1, 1.0);
    this.cameraCaptures = cameraCaptures ?? this.cameraCaptures;
    this.voiceRequests = voiceRequests ?? this.voiceRequests;
    this.phoneToys = phoneToys ?? this.phoneToys;
    this.toysMaxStrength = (toysMaxStrength ?? this.toysMaxStrength).clamp(0.05, 1.0);
    this.toysMaxMs = (toysMaxMs ?? this.toysMaxMs).clamp(1000, 3600000);
    this.phoneLock = phoneLock ?? this.phoneLock;
    this.lockMaxMs = (lockMaxMs ?? this.lockMaxMs).clamp(3600000, 90 * 86400000);
    this.memoryClearMs = (memoryClearMs ?? this.memoryClearMs).clamp(10000, 60000);
    // What the policy pins wins over any change asked for here.
    _enforcePins();
    await _store.write('settings', {
      'serviceEnabled': this.serviceEnabled,
      'appLock': this.appLock,
      'privateKeyboard': this.privateKeyboard,
      'desktopNotifications': this.desktopNotifications,
      'todoReminders': this.todoReminders,
      'location': this.location,
      'drivingDetection': this.drivingDetection,
      'mediaPlayback': this.mediaPlayback,
      'phoneNotifications': this.phoneNotifications,
      'health': this.health,
      'calendar': this.calendar,
      'phoneAlarms': this.phoneAlarms,
      'phoneFocus': this.phoneFocus,
      'phoneOverlay': this.phoneOverlay,
      'phoneVibrate': this.phoneVibrate,
      'vibrateMaxMs': this.vibrateMaxMs,
      'phoneWallpaper': this.phoneWallpaper,
      'wallpaperLockScreen': this.wallpaperLockScreen,
      'captureCountdownSeconds': this.captureCountdownSeconds,
      'phoneMediaControl': this.phoneMediaControl,
      'phoneUsage': this.phoneUsage,
      'phoneAlerts': this.phoneAlerts,
      'phoneSystemSettings': this.phoneSystemSettings,
      'phoneTorch': this.phoneTorch,
      'phoneScreenshot': this.phoneScreenshot,
      'phoneAppBlock': this.phoneAppBlock,
      'appBlockMaxMs': this.appBlockMaxMs,
      'phoneWidget': this.phoneWidget,
      'neutralWidget': this.neutralWidget,
      'phoneAudio': this.phoneAudio,
      'audioSpeaker': this.audioSpeaker,
      'audioVolumeCap': this.audioVolumeCap,
      'cameraCaptures': this.cameraCaptures,
      'voiceRequests': this.voiceRequests,
      'phoneToys': this.phoneToys,
      'toysMaxStrength': this.toysMaxStrength,
      'toysMaxMs': this.toysMaxMs,
      'phoneLock': this.phoneLock,
      'lockMaxMs': this.lockMaxMs,
      'memoryClearMs': this.memoryClearMs,
      'characterPermissions': characterPermissions,
      'ownBeforePolicy': _own,
    });
    notifyListeners();
  }
}
