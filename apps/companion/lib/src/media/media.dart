/// Phone media: what a capture request asks for, what the camera screen hands back, and the
/// interfaces of the camera screen, the voice recorder and the location source, so the core and
/// its tests never touch a plugin.
library;

/// The longest overlay text the desktop sends (`capture.take` `args.overlay`).
const maxOverlayChars = 120;

/// The longest clip a capture may ask for.
const maxCaptureSeconds = 60;

/// The longest countdown before a shot a request may suggest (`capture.take` `args.countdownSeconds`).
const maxCountdownSeconds = 30;

/// The longest voice message.
const maxVoiceDuration = Duration(minutes: 5);

/// A `capture.take` request, or the composer's camera button (a photo, no overlay).
class CaptureRequest {
  const CaptureRequest({this.video = false, this.seconds, this.front, this.overlay, this.characterRef, this.countdownSeconds});

  final bool video;

  /// A clip's length.
  final int? seconds;

  /// Start with the front camera (null: the phone's choice, usually the back one).
  final bool? front;

  /// Text shown over the viewfinder. Never burned into the file.
  final String? overlay;

  /// Who asks, for the screen's title.
  final String? characterRef;

  /// The countdown the pack suggests for this request, in seconds (0: none; null: the user's own
  /// choice). The user can still change it on the camera screen.
  final int? countdownSeconds;

  /// Parses `capture.take` args. Throws [FormatException] with a message for the desktop.
  factory CaptureRequest.fromArgs(Map<String, Object?> args) {
    final kind = args['kind'] ?? 'photo';
    if (kind != 'photo' && kind != 'video') throw const FormatException('kind must be "photo" or "video"');
    final video = kind == 'video';
    int? seconds;
    final s = args['seconds'];
    if (s != null) {
      if (s is! num || s.round() < 1 || s.round() > maxCaptureSeconds) throw const FormatException('seconds must be 1..60');
      seconds = s.round();
    }
    if (video) seconds ??= 10;
    final f = args['facing'];
    if (f != null && f != 'front' && f != 'back') throw const FormatException('facing must be "front" or "back"');
    final o = args['overlay'];
    if (o != null && (o is! String || o.length > maxOverlayChars)) throw const FormatException('overlay must be a string of at most 120 characters');
    final ref = args['characterRef'];
    final cd = args['countdownSeconds'];
    if (cd != null && (cd is! num || cd.round() < 0 || cd.round() > maxCountdownSeconds)) throw const FormatException('countdownSeconds must be 0..30');
    return CaptureRequest(
      video: video,
      seconds: video ? seconds : null,
      front: f == null ? null : f == 'front',
      overlay: (o as String?)?.trim().isEmpty ?? true ? null : (o as String).trim(),
      characterRef: ref is String ? ref : null,
      countdownSeconds: (cd as num?)?.round(),
    );
  }
}

/// A photo or clip the camera screen took, in the app's private storage.
class CapturedMedia {
  const CapturedMedia({required this.path, required this.mime, required this.takenAt, this.durationMs});
  final String path;
  final String mime;

  /// When the shutter fired (ms since the epoch).
  final int takenAt;
  final int? durationMs;
}

/// The camera screen. Null: the user cancelled.
abstract interface class CaptureUi {
  Future<CapturedMedia?> capture(CaptureRequest request);

  /// Closes the camera screen if it is open (Stop); the open [capture] then returns null.
  void cancel();
}

/// Where the phone is, for a capture proof. Null when unknown or not allowed.
abstract interface class LocationSource {
  Future<({double lat, double lon, double? accuracy})?> current();
}

/// The microphone, for voice messages (AAC in .m4a).
abstract interface class VoiceRecorder {
  /// Asks for the microphone if needed.
  Future<bool> permitted();
  Future<void> start(String path);

  /// The file, or null when nothing was recorded.
  Future<String?> stop();
  Future<void> cancel();
}

/// The longest reason a `record.take` may give.
const maxRecordReasonChars = 200;

/// The longest voice recording a character may ask for.
const maxRecordSeconds = 120;

/// A `record.take` request: a character asks the user for a voice recording.
class RecordRequest {
  const RecordRequest({required this.reason, this.maxSeconds = 30, this.characterRef, this.waitMs});

  /// Why the character asks, shown on the record screen.
  final String reason;

  /// The recording stops by itself after this many seconds (1..120).
  final int maxSeconds;

  /// Who asks, for the screen's title and the notification.
  final String? characterRef;

  /// How long to wait for the user to open the app, ms (null: the phone's default).
  final int? waitMs;

  /// Parses `record.take` args. Throws [FormatException] with a message for the server.
  factory RecordRequest.fromArgs(Map<String, Object?> args) {
    final reason = args['reason'] ?? '';
    if (reason is! String || reason.length > maxRecordReasonChars) throw const FormatException('reason must be a string of at most 200 characters');
    var maxSeconds = 30;
    final m = args['maxSeconds'];
    if (m != null) {
      if (m is! num || !m.isFinite || m.round() < 1 || m.round() > maxRecordSeconds) throw const FormatException('maxSeconds must be 1..120');
      maxSeconds = m.round();
    }
    final ref = args['characterRef'];
    if (ref != null && ref is! String) throw const FormatException('characterRef must be a string');
    final w = args['waitMs'];
    if (w != null && (w is! num || !w.isFinite || w < 0)) throw const FormatException('waitMs must be a non-negative number');
    return RecordRequest(
      reason: reason.trim(),
      maxSeconds: maxSeconds,
      characterRef: ref as String?,
      waitMs: (w as num?)?.round(),
    );
  }
}

/// The record screen. Null: the user cancelled.
abstract interface class RecordUi {
  Future<CapturedMedia?> record(RecordRequest request);

  /// Closes the record screen if it is open (Stop); the open [record] then returns null.
  void cancel();
}
