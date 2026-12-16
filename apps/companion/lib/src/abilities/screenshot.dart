/// `screenshot`: one picture of the screen (`sdk.phone.screenshot()`). Android asks the user every
/// time; a no answers `CAPABILITY_FAILED`, `reason: 'declined'`. The PNG is uploaded and the server
/// keeps it in the character's home. Refused while driving.
library;

import 'dart:io';

import 'package:flutter/services.dart';

import '../core/driving_guard.dart';
import '../device/phone_extras.dart';
import 'ability.dart';
import 'args.dart';

const screenshotAbility = 'screenshot';

class ScreenshotAbility with AbilityHooks implements Ability {
  ScreenshotAbility({required this.extras, required this.on, required this.drivingGuard, required this.upload});

  final PhoneExtras extras;
  final bool Function() on;
  final DrivingGuard drivingGuard;

  /// Uploads the file (as a `file` upload); the upload id.
  final Future<String> Function(String path, String mime) upload;
  bool _busy = false;

  @override
  String get name => screenshotAbility;

  /// Android 5+ always has screen capture; the permission is the prompt each time.
  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method != 'take') unknownMethod(name, method);
    if (!on()) switchedOff('Screenshots');
    drivingGuard.check(name);
    if (_busy) throw const AbilityError(ErrorCodes.capabilityFailed, 'a screenshot is already being taken', details: {'reason': 'busy'});
    _busy = true;
    String? path;
    try {
      try {
        path = await extras.screenshot();
      } on PlatformException catch (e) {
        final declined = e.message == 'declined';
        throw AbilityError(
          ErrorCodes.capabilityFailed,
          declined ? 'the user declined the screenshot' : 'the screenshot failed: ${e.message}',
          details: {'reason': declined ? 'declined' : 'failed'},
        );
      }
      final id = await upload(path, 'image/png');
      return {'upload': id, 'mime': 'image/png'};
    } on AbilityError {
      rethrow;
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the screenshot could not be sent: $e', details: const {'reason': 'upload-failed'});
    } finally {
      _busy = false;
      if (path != null) {
        try {
          await File(path).delete();
        } on Object {
          // The cache is cleared by the system.
        }
      }
    }
  }
}
