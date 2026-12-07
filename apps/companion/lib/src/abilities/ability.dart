/// One thing the desktop may ask this phone to do (`call` frames): `notifications`, and later
/// `capture`, `location`, `vibrate`, … Each ability lives in its own file in this folder and is
/// listed once in `registry.dart`.
library;

/// Error codes a `result` may carry (the protocol README lists the desktop's).
abstract final class ErrorCodes {
  static const permissionDenied = 'PERMISSION_DENIED';
  static const capabilityUnknown = 'CAPABILITY_UNKNOWN';
  static const capabilityFailed = 'CAPABILITY_FAILED';
  static const invalidArgument = 'INVALID_ARGUMENT';
  static const notFound = 'NOT_FOUND';
  static const internal = 'INTERNAL';
}

/// A failure an ability reports to the desktop as `result { ok: false, error }`.
class AbilityError implements Exception {
  const AbilityError(this.code, this.message, {this.details});

  final String code;
  final String message;
  final Map<String, Object?>? details;

  @override
  String toString() => 'AbilityError($code: $message)';
}

/// An ability with something running that the phone's Stop button must end (audio, vibration, …).
abstract interface class SafeStoppable {
  Future<void> safeStop();
}

abstract class Ability {
  /// The name the desktop calls, and that `hello.abilities` offers.
  String get name;

  /// Whether to offer it in `hello` right now (the user's switch for it, a permission held, …).
  bool get enabled;

  /// Run one method. Return the `result` value (JSON-encodable), or throw [AbilityError].
  /// An unknown method throws `AbilityError(ErrorCodes.capabilityUnknown, …)`.
  Future<Object?> call(String method, Map<String, Object?> args);
}

/// Optional hooks for abilities that leave something behind on the phone (a vibration, an
/// overlay, Do Not Disturb, a wallpaper). Mix it in and override what you need.
abstract mixin class AbilityHooks {
  /// The app started (settings loaded): pick up state saved before a restart.
  Future<void> start() async {}

  /// Stop or panic hide: undo what this ability did, at once.
  Future<void> onSafeStop() async {}
}
