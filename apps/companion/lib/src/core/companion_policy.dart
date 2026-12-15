/// The desktop policy's `companion` block, as this phone holds it (docs/system-integration.md
/// "Companion guard"). The desktop sends it through the `policy` ability on every connection and
/// whenever it changes; the phone keeps the last one, so it holds while the desktop is away.
///
/// What it does here: pins settings ([Settings.applyPins]), locks the per-character permission
/// switches, takes unpairing away, and — where this app is Android's device owner — blocks
/// uninstalling, force-stopping and clearing the app and fixes its permissions as granted
/// ([DeviceOwner]). `allowStop: false` takes Stop away (the app bar button, the notification action
/// and the Quick Settings tile).
library;

import '../store/store.dart';

/// The `deviceOwner` switches with their defaults (`DEFAULT_COMPANION_DEVICE_OWNER` on the desktop).
class DeviceOwnerRules {
  const DeviceOwnerRules({
    this.blockUninstall = false,
    this.blockForceStop = false,
    this.lockPermissions = false,
    this.blockSafeBoot = false,
    this.blockFactoryReset = false,
    this.blockDebugging = false,
  });

  /// Everything off: what is applied when the policy has no `deviceOwner` block.
  static const none = DeviceOwnerRules();

  /// A `deviceOwner` object as the rules it asks for (absent keys take their defaults).
  factory DeviceOwnerRules.fromJson(Map<Object?, Object?> j) {
    bool b(String k, bool d) => j[k] is bool ? j[k] as bool : d;
    return DeviceOwnerRules(
      blockUninstall: b('blockUninstall', true),
      blockForceStop: b('blockForceStop', true),
      lockPermissions: b('lockPermissions', true),
      blockSafeBoot: b('blockSafeBoot', false),
      blockFactoryReset: b('blockFactoryReset', false),
      blockDebugging: b('blockDebugging', false),
    );
  }

  final bool blockUninstall;
  final bool blockForceStop;
  final bool lockPermissions;
  final bool blockSafeBoot;
  final bool blockFactoryReset;
  final bool blockDebugging;

  bool get any => blockUninstall || blockForceStop || lockPermissions || blockSafeBoot || blockFactoryReset || blockDebugging;

  Map<String, bool> toJson() => {
        'blockUninstall': blockUninstall,
        'blockForceStop': blockForceStop,
        'lockPermissions': lockPermissions,
        'blockSafeBoot': blockSafeBoot,
        'blockFactoryReset': blockFactoryReset,
        'blockDebugging': blockDebugging,
      };
}

/// One received `companion` block.
class CompanionPolicy {
  const CompanionPolicy({
    this.settings = const {},
    this.allowUnpair = true,
    this.allowCharacterOverrides = true,
    this.allowClearGeofences = true,
    this.allowDeleteCalendarEvents = true,
    this.allowRemoveTodos = true,
    this.allowStop = true,
    this.deviceOwner,
    this.managedBy,
  });

  /// No policy: everything is the user's.
  static const none = CompanionPolicy();

  /// `policy.apply` arguments. Throws [FormatException] on a shape this phone cannot read.
  factory CompanionPolicy.fromApply(Map<String, Object?> args) {
    final managedBy = args['managedBy'] is String ? (args['managedBy'] as String) : null;
    final p = args['policy'];
    if (p == null) return CompanionPolicy(managedBy: managedBy);
    if (p is! Map) throw const FormatException('policy must be an object or null');
    final settings = p['settings'];
    if (settings != null && settings is! Map) throw const FormatException('policy.settings must be an object');
    final owner = p['deviceOwner'];
    if (owner != null && owner is! Map) throw const FormatException('policy.deviceOwner must be an object');
    return CompanionPolicy(
      settings: settings is Map ? Map<String, Object?>.from(settings.map((k, v) => MapEntry('$k', v))) : const {},
      allowUnpair: p['allowUnpair'] != false,
      allowCharacterOverrides: p['allowCharacterOverrides'] != false,
      allowClearGeofences: p['allowClearGeofences'] != false,
      allowDeleteCalendarEvents: p['allowDeleteCalendarEvents'] != false,
      allowRemoveTodos: p['allowRemoveTodos'] != false,
      allowStop: p['allowStop'] != false,
      deviceOwner: owner is Map ? DeviceOwnerRules.fromJson(owner) : null,
      managedBy: managedBy,
    );
  }

  factory CompanionPolicy.fromJson(Map<Object?, Object?> j) => CompanionPolicy.fromApply({
        'policy': j['policy'],
        if (j['managedBy'] is String) 'managedBy': j['managedBy'],
      });

  /// Raw `settings` (the [Settings] class picks the keys it knows).
  final Map<String, Object?> settings;
  final bool allowUnpair;
  final bool allowCharacterOverrides;

  /// False: the user cannot clear or remove geofences in Settings; only the characters remove theirs.
  final bool allowClearGeofences;

  /// False: the characters' calendar events have no Delete; the server refuses a delete anyway.
  final bool allowDeleteCalendarEvents;

  /// False: to-dos have no "Can't do it"; the server refuses a decline anyway.
  final bool allowRemoveTodos;

  /// False: no Stop on this phone (button, notification action, tile); presses already queued are dropped.
  final bool allowStop;

  /// Null: the policy asks nothing of the device owner (and whatever was blocked is let go).
  final DeviceOwnerRules? deviceOwner;
  final String? managedBy;

  /// Whether anything is held at all.
  bool get active => settings.isNotEmpty || !allowUnpair || !allowCharacterOverrides || !allowClearGeofences || !allowDeleteCalendarEvents || !allowRemoveTodos || !allowStop || deviceOwner != null;

  /// "Managed by the server policy (managed by X)" style suffix.
  String get byLine => managedBy == null || managedBy!.isEmpty ? 'the server policy' : 'the server policy (managed by $managedBy)';

  Map<String, Object?> toJson() => {
        'policy': active
            ? {
                if (settings.isNotEmpty) 'settings': settings,
                if (!allowUnpair) 'allowUnpair': false,
                if (!allowCharacterOverrides) 'allowCharacterOverrides': false,
                if (!allowClearGeofences) 'allowClearGeofences': false,
                if (!allowDeleteCalendarEvents) 'allowDeleteCalendarEvents': false,
                if (!allowRemoveTodos) 'allowRemoveTodos': false,
                if (!allowStop) 'allowStop': false,
                if (deviceOwner != null) 'deviceOwner': deviceOwner!.toJson(),
              }
            : null,
        if (managedBy != null) 'managedBy': managedBy,
      };
}

/// Where the last received block is kept (its own document; unpairing clears it with the rest).
class CompanionPolicyStore {
  CompanionPolicyStore(this._docs);
  final DocStore _docs;
  static const _doc = 'companionPolicy';

  Future<CompanionPolicy> load() async {
    final j = await _docs.read(_doc);
    if (j is! Map) return CompanionPolicy.none;
    try {
      return CompanionPolicy.fromJson(j);
    } on FormatException {
      return CompanionPolicy.none;
    }
  }

  Future<void> save(CompanionPolicy p) => _docs.write(_doc, p.toJson());
}
