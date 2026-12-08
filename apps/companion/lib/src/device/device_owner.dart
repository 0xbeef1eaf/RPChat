/// Android's device-owner powers for the policy's `deviceOwner` switches (`GuardChannel.kt`):
/// block uninstalling, force-stopping and clearing the app, fix its runtime permissions as granted,
/// and the three user restrictions (safe boot, factory reset, USB debugging).
///
/// The app becomes the device owner once, by hand: `adb shell dpm set-device-owner
/// app.rpchat.companion/.CompanionAdminReceiver` on a phone with no accounts. Without that every
/// call here reports `owner: false` and changes nothing. iOS has no such thing.
library;

import 'package:flutter/services.dart';

import '../core/companion_policy.dart';

/// What the native side engaged (the `CompanionGuardReport` fields the desktop shows).
class DeviceOwnerState {
  const DeviceOwnerState({
    required this.supported,
    required this.owner,
    this.uninstallBlocked = false,
    this.forceStopBlocked = false,
    this.permissionsLocked = 0,
    this.safeBootBlocked = false,
    this.factoryResetBlocked = false,
    this.debuggingBlocked = false,
    this.problems = const [],
  });

  static const unsupported = DeviceOwnerState(supported: false, owner: false);

  factory DeviceOwnerState.fromMap(Map<Object?, Object?> m) => DeviceOwnerState(
        supported: true,
        owner: m['owner'] == true,
        uninstallBlocked: m['uninstallBlocked'] == true,
        forceStopBlocked: m['forceStopBlocked'] == true,
        permissionsLocked: (m['permissionsLocked'] as num?)?.toInt() ?? 0,
        safeBootBlocked: m['safeBootBlocked'] == true,
        factoryResetBlocked: m['factoryResetBlocked'] == true,
        debuggingBlocked: m['debuggingBlocked'] == true,
        problems: [for (final p in (m['problems'] as List?) ?? const []) if (p is String) p],
      );

  /// False on iOS, or where the native side is missing.
  final bool supported;

  /// This app is the device owner.
  final bool owner;
  final bool uninstallBlocked;
  final bool forceStopBlocked;
  final int permissionsLocked;
  final bool safeBootBlocked;
  final bool factoryResetBlocked;
  final bool debuggingBlocked;

  /// What was asked for and could not be done, one sentence each.
  final List<String> problems;
}

abstract interface class DeviceOwner {
  /// What is engaged right now, without changing anything.
  Future<DeviceOwnerState> status();

  /// Engages exactly [rules] (everything else is let go).
  Future<DeviceOwnerState> apply(DeviceOwnerRules rules);

  /// Lets go of everything, then stops being the device owner. Irreversible without adb.
  Future<DeviceOwnerState> release();
}

/// iOS, tests: nothing to engage.
class NoDeviceOwner implements DeviceOwner {
  const NoDeviceOwner();
  @override
  Future<DeviceOwnerState> status() async => DeviceOwnerState.unsupported;
  @override
  Future<DeviceOwnerState> apply(DeviceOwnerRules rules) async => DeviceOwnerState.unsupported;
  @override
  Future<DeviceOwnerState> release() async => DeviceOwnerState.unsupported;
}

class PlatformDeviceOwner implements DeviceOwner {
  const PlatformDeviceOwner();
  static const _ch = MethodChannel('app.rpchat.companion/guard');

  Future<DeviceOwnerState> _call(String method, [Object? args]) async {
    try {
      final m = await _ch.invokeMapMethod<Object?, Object?>(method, args);
      return m == null ? DeviceOwnerState.unsupported : DeviceOwnerState.fromMap(m);
    } on MissingPluginException {
      return DeviceOwnerState.unsupported;
    } on PlatformException catch (e) {
      return DeviceOwnerState(supported: true, owner: false, problems: ['The device-owner side failed: ${e.message ?? e.code}']);
    }
  }

  @override
  Future<DeviceOwnerState> status() => _call('status');
  @override
  Future<DeviceOwnerState> apply(DeviceOwnerRules rules) => _call('apply', rules.toJson());
  @override
  Future<DeviceOwnerState> release() => _call('release');
}
