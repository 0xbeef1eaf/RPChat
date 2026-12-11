/// `record.take`: a character asks the user for a voice recording. The app's own record screen
/// takes it, the phone signs it like a photo (`CaptureProof`), uploads it as a voice upload
/// (`audio/mp4`), and answers `{ upload, proof, durationMs }`. A cancel answers
/// `CAPABILITY_FAILED`, `reason: 'cancelled'`.
library;

import 'dart:async';

import '../media/capture_service.dart';
import '../media/media.dart';
import '../media/uploader.dart';
import 'ability.dart';

/// The ability name the server calls, and that `hello.abilities` offers.
const recordAbility = 'record';

class RecordAbility with AbilityHooks implements Ability {
  RecordAbility({required this.on, required this.take, this.cancel});

  /// The user's switch for "characters may ask for a voice recording".
  final bool Function() on;

  /// Opens the record screen, signs and uploads ([RecordService.take]).
  final Future<Map<String, Object?>> Function(RecordRequest request) take;

  /// Closes the record screen of a request in progress (the call then answers `cancelled`).
  final void Function()? cancel;

  /// Stop closes an open record screen.
  @override
  Future<void> onSafeStop() async => cancel?.call();

  @override
  String get name => recordAbility;

  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (method != 'take') throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
    if (!on()) throw const AbilityError(ErrorCodes.permissionDenied, 'voice requests are switched off on the phone');
    final RecordRequest request;
    try {
      request = RecordRequest.fromArgs(args);
    } on FormatException catch (e) {
      throw AbilityError(ErrorCodes.invalidArgument, e.message);
    }
    try {
      return await take(request);
    } on CaptureCancelled {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'the user cancelled', details: {'reason': 'cancelled'});
    } on UploadRefused catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the server refused the upload: ${e.message}', details: {'reason': 'upload-refused'});
    } on TimeoutException {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'the upload stalled', details: {'reason': 'upload-failed'});
    } on AbilityError {
      rethrow;
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the recording failed: $e', details: const {'reason': 'recorder'});
    }
  }
}
