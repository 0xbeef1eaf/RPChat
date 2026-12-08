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

  /// Let characters read steps and workouts from Health Connect (the `health` ability). Off by default.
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

  /// Let the desktop play audio on this phone (the `audio` ability).
  bool phoneAudio = true;

  /// Play desktop audio through the speaker when no headphones are connected.
  bool audioSpeaker = false;

  /// The loudest desktop audio may play, 0.1..1 of the phone's media volume.
  double audioVolumeCap = 0.8;

  /// Let characters ask for a photo or clip from this phone's camera (the `capture` ability).
  bool cameraCaptures = true;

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

  /// The global default for an ability when a character has no explicit override.
  bool globalAbilityDefault(String ability) => switch (ability) {
        'notifications' => desktopNotifications,
        'calendar' => calendar,
        'audio' => phoneAudio,
        'capture' => cameraCaptures,
        'location' => location,
        'health' => health,
        'vibrate' => phoneVibrate,
        'alarm' => phoneAlarms,
        'focus' => phoneFocus,
        'wallpaper' => phoneWallpaper,
        'overlay' => phoneOverlay,
        'toys' => phoneToys,
        'lock' => phoneLock,
        _ => true,
      };

  /// Whether [characterRef] may use [ability].
  bool abilityAllowedFor(String characterRef, String ability) {
    final override = characterPermissions[characterRef]?[ability];
    return override ?? globalAbilityDefault(ability);
  }

  /// Whether at least one character (globally or via per-character override) may use [ability].
  bool anyAllowedFor(String ability) {
    if (globalAbilityDefault(ability)) return true;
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
    if (!characterPermissions.containsKey(characterRef)) return;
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
      health = j['health'] as bool? ?? false;
      calendar = j['calendar'] as bool? ?? true;
      phoneAlarms = j['phoneAlarms'] as bool? ?? false;
      phoneFocus = j['phoneFocus'] as bool? ?? false;
      phoneOverlay = j['phoneOverlay'] as bool? ?? false;
      phoneVibrate = j['phoneVibrate'] as bool? ?? false;
      vibrateMaxMs = j['vibrateMaxMs'] as int? ?? 60000;
      phoneWallpaper = j['phoneWallpaper'] as bool? ?? false;
      wallpaperLockScreen = j['wallpaperLockScreen'] as bool? ?? false;
      phoneAudio = j['phoneAudio'] as bool? ?? true;
      audioSpeaker = j['audioSpeaker'] as bool? ?? false;
      audioVolumeCap = ((j['audioVolumeCap'] as num?)?.toDouble() ?? 0.8).clamp(0.1, 1.0);
      cameraCaptures = j['cameraCaptures'] as bool? ?? true;
      phoneToys = j['phoneToys'] as bool? ?? false;
      toysMaxStrength = ((j['toysMaxStrength'] as num?)?.toDouble() ?? 1.0).clamp(0.05, 1.0);
      toysMaxMs = ((j['toysMaxMs'] as num?)?.toInt() ?? 600000).clamp(1000, 3600000);
      phoneLock = j['phoneLock'] as bool? ?? false;
      lockMaxMs = ((j['lockMaxMs'] as num?)?.toInt() ?? 7 * 86400000).clamp(3600000, 90 * 86400000);
      memoryClearMs = ((j['memoryClearMs'] as num?)?.toInt() ?? 20000).clamp(10000, 60000);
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
    bool? health,
    bool? calendar,
    bool? phoneAlarms,
    bool? phoneFocus,
    bool? phoneOverlay,
    bool? phoneVibrate,
    int? vibrateMaxMs,
    bool? phoneWallpaper,
    bool? wallpaperLockScreen,
    bool? phoneAudio,
    bool? audioSpeaker,
    double? audioVolumeCap,
    bool? cameraCaptures,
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
    this.health = health ?? this.health;
    this.calendar = calendar ?? this.calendar;
    this.phoneAlarms = phoneAlarms ?? this.phoneAlarms;
    this.phoneFocus = phoneFocus ?? this.phoneFocus;
    this.phoneOverlay = phoneOverlay ?? this.phoneOverlay;
    this.phoneVibrate = phoneVibrate ?? this.phoneVibrate;
    this.vibrateMaxMs = vibrateMaxMs ?? this.vibrateMaxMs;
    this.phoneWallpaper = phoneWallpaper ?? this.phoneWallpaper;
    this.wallpaperLockScreen = wallpaperLockScreen ?? this.wallpaperLockScreen;
    this.phoneAudio = phoneAudio ?? this.phoneAudio;
    this.audioSpeaker = audioSpeaker ?? this.audioSpeaker;
    this.audioVolumeCap = (audioVolumeCap ?? this.audioVolumeCap).clamp(0.1, 1.0);
    this.cameraCaptures = cameraCaptures ?? this.cameraCaptures;
    this.phoneToys = phoneToys ?? this.phoneToys;
    this.toysMaxStrength = (toysMaxStrength ?? this.toysMaxStrength).clamp(0.05, 1.0);
    this.toysMaxMs = (toysMaxMs ?? this.toysMaxMs).clamp(1000, 3600000);
    this.phoneLock = phoneLock ?? this.phoneLock;
    this.lockMaxMs = (lockMaxMs ?? this.lockMaxMs).clamp(3600000, 90 * 86400000);
    this.memoryClearMs = (memoryClearMs ?? this.memoryClearMs).clamp(10000, 60000);
    await _store.write('settings', {
      'serviceEnabled': this.serviceEnabled,
      'appLock': this.appLock,
      'privateKeyboard': this.privateKeyboard,
      'desktopNotifications': this.desktopNotifications,
      'todoReminders': this.todoReminders,
      'location': this.location,
      'drivingDetection': this.drivingDetection,
      'health': this.health,
      'calendar': this.calendar,
      'phoneAlarms': this.phoneAlarms,
      'phoneFocus': this.phoneFocus,
      'phoneOverlay': this.phoneOverlay,
      'phoneVibrate': this.phoneVibrate,
      'vibrateMaxMs': this.vibrateMaxMs,
      'phoneWallpaper': this.phoneWallpaper,
      'wallpaperLockScreen': this.wallpaperLockScreen,
      'phoneAudio': this.phoneAudio,
      'audioSpeaker': this.audioSpeaker,
      'audioVolumeCap': this.audioVolumeCap,
      'cameraCaptures': this.cameraCaptures,
      'phoneToys': this.phoneToys,
      'toysMaxStrength': this.toysMaxStrength,
      'toysMaxMs': this.toysMaxMs,
      'phoneLock': this.phoneLock,
      'lockMaxMs': this.lockMaxMs,
      'memoryClearMs': this.memoryClearMs,
      'characterPermissions': characterPermissions,
    });
    notifyListeners();
  }
}
