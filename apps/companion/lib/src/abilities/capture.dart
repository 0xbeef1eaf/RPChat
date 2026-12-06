/// `capture.take`: a trusted photo or clip for `sdk.phone.capture(...)`. The app's own camera
/// screen takes it (no gallery), the phone signs it, uploads it, and answers
/// `{ upload, proof, durationMs? }`. A cancel answers `CAPABILITY_FAILED`, `reason: 'cancelled'`.
library;

import 'dart:async';

import '../media/capture_service.dart';
import '../media/media.dart';
import '../media/uploader.dart';
import 'ability.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const captureAbility = 'capture';

class CaptureAbility with AbilityHooks implements Ability {
  CaptureAbility({required this.on, required this.take, this.cancel});

  /// The user's switch for "the desktop may ask for photos".
  final bool Function() on;

  /// Opens the camera, signs and uploads ([CaptureService.take]).
  final Future<Map<String, Object?>> Function(CaptureRequest request) take;

  /// Closes the camera screen of a request in progress (the call then answers `cancelled`).
  final void Function()? cancel;

  /// Stop closes an open camera screen.
  @override
  Future<void> onSafeStop() async => cancel?.call();

  @override
  String get name => captureAbility;

  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method != 'take') throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
    if (!on()) throw const AbilityError(ErrorCodes.permissionDenied, 'photo requests are switched off on the phone');
    final CaptureRequest request;
    try {
      request = CaptureRequest.fromArgs(args);
    } on FormatException catch (e) {
      throw AbilityError(ErrorCodes.invalidArgument, e.message);
    }
    try {
      return await take(request);
    } on CaptureCancelled {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'the user cancelled', details: {'reason': 'cancelled'});
    } on UploadRefused catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the desktop refused the upload: ${e.message}', details: {'reason': 'upload-refused'});
    } on TimeoutException {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'the upload stalled', details: {'reason': 'upload-failed'});
    } on AbilityError {
      rethrow;
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the capture failed: $e', details: const {'reason': 'camera'});
    }
  }
}
