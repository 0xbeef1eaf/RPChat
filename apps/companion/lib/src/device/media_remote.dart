/// The Kotlin side of `media-control` (`MediaRemoteChannel.kt`): the transport controls of the
/// media session that plays on the phone, and opening music links. Tests use a fake.
library;

import 'package:flutter/services.dart';

/// What [MediaRemote.control] found.
enum MediaRemoteResult {
  ok,

  /// No other app has a media session.
  noSession,

  /// Companion has no notification access, so Android hides the media sessions from it.
  noAccess;

  static MediaRemoteResult parse(Object? v) => switch (v) {
        'no-session' => noSession,
        'no-access' => noAccess,
        _ => ok,
      };
}

/// What [MediaRemote.open] did.
enum MediaOpenResult {
  ok,

  /// No app on the phone handles the link.
  noApp,

  /// Android does not let the app start another app from the background right now.
  background;

  static MediaOpenResult parse(Object? v) => switch (v) {
        'no-app' => noApp,
        'background' => background,
        _ => ok,
      };
}

abstract interface class MediaRemote {
  /// Sends [action] (`play`, `pause`, `toggle`, `next`, `previous`, `volume` with [value] 0..1)
  /// to the session that plays (or the last one paused). `volume` sets the phone's media volume.
  Future<MediaRemoteResult> control(String action, double? value);

  /// What that session says it plays now (`title`, `artist`, `album`, `app`, `status`,
  /// `durationMs`, `positionMs`), or null.
  Future<Map<String, Object?>?> nowPlaying();

  /// Opens [uri] in the app that handles it (an `ACTION_VIEW` intent).
  Future<MediaOpenResult> open(String uri);
}

class PlatformMediaRemote implements MediaRemote {
  const PlatformMediaRemote();

  static const _ch = MethodChannel('app.rpchat.companion/media-remote');

  @override
  Future<MediaRemoteResult> control(String action, double? value) async =>
      MediaRemoteResult.parse(await _ch.invokeMethod<String>('control', {'action': action, 'value': ?value}));

  @override
  Future<Map<String, Object?>?> nowPlaying() => _ch.invokeMapMethod<String, Object?>('nowPlaying');

  @override
  Future<MediaOpenResult> open(String uri) async => MediaOpenResult.parse(await _ch.invokeMethod<String>('open', {'uri': uri}));
}
