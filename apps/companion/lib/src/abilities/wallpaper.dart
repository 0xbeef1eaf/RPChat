/// `wallpaper.set` / `wallpaper.restore`: the phone's wallpaper (`sdk.wallpaper.set(asset,
/// { device })`), through `WallpaperManager`. Android only.
///
/// - The image comes as a blob: the desktop hands out a one-use id for that pack asset, and the
///   phone fetches it from the server (`/blob`, see blob_cache.dart).
/// - Before the first change of a screen, the phone keeps a copy of its wallpaper, so `restore`,
///   Stop and panic hide can put it back. Android 13+ hands it over only with "All files access";
///   without a copy the wallpaper is not changed at all (`cannot-save-wallpaper`), so the user's
///   own one is never lost. A restore with no copy leaves the wallpaper as it is (`unknown`).
/// - The lock screen is seen by anyone nearby, so it has its own switch, off by default.
library;

import 'dart:io';

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';

const wallpaperAbility = 'wallpaper';
const _doc = 'phone-wallpaper';

class WallpaperAbility with AbilityHooks implements Ability {
  WallpaperAbility({
    required this.phone,
    required this.caps,
    required this.on,
    required this.lockScreen,
    required this.drivingGuard,
    required this.docs,
    required this.fetchBlob,
  });

  final PhoneActions phone;
  final PhoneCaps Function() caps;
  final bool Function() on;

  /// The user's switch for the lock screen.
  final bool Function() lockScreen;
  final DrivingGuard drivingGuard;
  final DocStore docs;
  final Future<File?> Function(String id, Duration timeout) fetchBlob;

  /// Screens ("home", "lock") this ability changed and has not put back.
  final Set<String> _changed = {};

  Set<String> get changed => Set.unmodifiable(_changed);

  @override
  String get name => wallpaperAbility;

  @override
  bool get enabled => on() && caps().wallpaper;

  @override
  Future<void> start() async {
    final j = await docs.read(_doc);
    if (j is List) _changed.addAll(j.whereType<String>().where((s) => s == 'home' || s == 'lock'));
  }

  Future<void> _save() => docs.write(_doc, [..._changed]);

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'set':
        return _set(args);
      case 'restore':
        return _restore();
      default:
        unknownMethod(name, method);
    }
  }

  Future<Object?> _set(Map<String, Object?> args) async {
    if (!on()) switchedOff('Wallpaper changes from the server');
    if (!caps().wallpaper) notPermitted('this phone does not allow apps to change the wallpaper', 'wallpaper-unsupported');
    drivingGuard.check(name);
    final screen = WallpaperScreen.parse(args['screen']) ?? invalid('screen must be "home", "lock" or "both"');
    if (screen.hasLock && !lockScreen()) notPermitted('Lock screen wallpapers are switched off on the phone', 'lock-screen-off');
    final blob = stringArg(args, 'blob', max: 128);
    if (blob == null || blob.isEmpty) invalid('blob is required');
    final file = await fetchBlob(blob, const Duration(seconds: 50));
    if (file == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the image did not arrive from the server', details: {'reason': 'blob'});
    final screens = [if (screen.hasHome) 'home', if (screen.hasLock) 'lock'];
    final saved = <String, bool>{};
    try {
      for (final s in screens) {
        if (_changed.contains(s)) continue;
        saved[s] = await phone.saveWallpaper(s);
        if (!saved[s]!) {
          // Without a copy, restore could not put theirs back: leave it alone.
          throw AbilityError(
            ErrorCodes.capabilityFailed,
            caps().wallpaperFileAccess
                ? 'the phone\'s $s screen wallpaper could not be saved (a live wallpaper?), so it was not changed'
                : 'the phone\'s $s screen wallpaper could not be saved, so it was not changed: allow "All files access" for the app (Settings → What the server may do → Wallpaper)',
            details: {'reason': 'cannot-save-wallpaper', 'screen': s},
          );
        }
      }
      await phone.setWallpaper(file.path, screen.name);
    } on AbilityError {
      rethrow;
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the wallpaper could not be set: $e');
    } finally {
      try {
        await file.delete();
      } on Object {
        // The blob cache tidies up later.
      }
    }
    _changed.addAll(screens);
    await _save();
    return {'screen': screen.name, if (saved.isNotEmpty) 'saved': saved};
  }

  Future<Map<String, Object?>> _restore() async {
    final restored = <String, String>{};
    for (final s in [..._changed]) {
      try {
        restored[s] = await phone.restoreWallpaper(s);
      } on Object catch (e) {
        throw AbilityError(ErrorCodes.capabilityFailed, 'the $s wallpaper could not be put back: $e');
      }
      _changed.remove(s);
      await _save();
    }
    return {'restored': restored};
  }

  @override
  Future<void> onSafeStop() async {
    if (_changed.isNotEmpty) await _restore();
  }
}
