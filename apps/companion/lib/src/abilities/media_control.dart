/// `media-control.control` / `media-control.open`: the user's own music player on the phone
/// (`sdk.media.control(request)` and `sdk.media.openUri(uri)` with `device: "phone"`). Off until
/// the user turns on "Control music players".
///
/// - `control` drives the media session that plays (Spotify, YouTube Music, a podcast app…) and
///   answers with what plays afterwards. Android shows media sessions only to an app with
///   notification access, the same access "Report media playback" uses.
/// - `open` opens a music link (the server's allowlist, checked again here) in its app.
/// - Neither runs during a call; `open` does not run while driving either (it puts an app on the
///   screen). Pausing, skipping and the volume stay allowed while driving.
library;

import '../core/driving_guard.dart';
import '../device/media_remote.dart';
import '../device/phone_actions.dart';
import 'ability.dart';
import 'args.dart';

const mediaControlAbility = 'media-control';

const _actions = {'play', 'pause', 'toggle', 'next', 'previous', 'volume'};

/// Hosts whose https links `open` accepts (a `*.` entry takes its subdomains), as on the server.
const mediaUriHosts = [
  'open.spotify.com',
  'music.apple.com',
  'music.youtube.com',
  'soundcloud.com',
  'on.soundcloud.com',
  'tidal.com',
  'listen.tidal.com',
  'deezer.com',
  'www.deezer.com',
  'music.amazon.com',
  'bandcamp.com',
  '*.bandcamp.com',
];

final _spotify = RegExp(r'^spotify:[A-Za-z0-9:._-]+$');
final _unsafe = RegExp(r'[\s\x00-\x1f\x7f]');

/// A `spotify:` URI or an https link (no credentials, no port) to a known music service.
bool isAllowedMediaUri(String uri) {
  if (uri.isEmpty || uri.length > 2048 || _unsafe.hasMatch(uri)) return false;
  if (uri.toLowerCase().startsWith('spotify:')) return _spotify.hasMatch(uri);
  final u = Uri.tryParse(uri);
  if (u == null || u.scheme != 'https' || u.userInfo.isNotEmpty || u.hasPort) return false;
  final host = u.host.toLowerCase();
  return mediaUriHosts.any((h) => h.startsWith('*.') ? host.endsWith(h.substring(1)) && host.length > h.length - 1 : host == h);
}

class MediaControlAbility implements Ability {
  MediaControlAbility({
    required this.remote,
    required this.phone,
    required this.on,
    required this.drivingGuard,
    Future<void> Function(Duration)? sleep,
  }) : _sleep = sleep ?? Future<void>.delayed;

  final MediaRemote remote;

  /// For the call check.
  final PhoneActions phone;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  final Future<void> Function(Duration) _sleep;

  @override
  String get name => mediaControlAbility;

  @override
  bool get enabled => on();

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'control':
        return _control(args);
      case 'open':
        return _open(args);
      default:
        unknownMethod(name, method);
    }
  }

  Future<void> _notOnCall() async {
    if (await phone.inCall()) notPermitted('music players are not controlled during a call', 'on-call');
  }

  Future<Map<String, Object?>> _control(Map<String, Object?> args) async {
    if (!on()) switchedOff('Music player control');
    final action = args['action'];
    if (action is! String || !_actions.contains(action)) invalid('action must be one of ${_actions.join(', ')}');
    final value = action == 'volume' ? numArg(args, 'value', min: 0, max: 1) ?? invalid('volume needs a value between 0 and 1') : null;
    final settleMs = intArg(args, 'settleMs', min: 0, max: 2000) ?? 300;
    await _notOnCall();
    final MediaRemoteResult r;
    try {
      r = await remote.control(action, value);
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the music player could not be controlled: $e');
    }
    switch (r) {
      case MediaRemoteResult.noAccess:
        notPermitted('Companion has no notification access, so it cannot see the music players', 'notification-access');
      case MediaRemoteResult.noSession:
        throw const AbilityError(ErrorCodes.notFound, 'No media player is running');
      case MediaRemoteResult.ok:
        break;
    }
    await _sleep(Duration(milliseconds: settleMs));
    Map<String, Object?>? np;
    try {
      np = await remote.nowPlaying();
    } on Object {
      np = null;
    }
    return {'nowPlaying': np};
  }

  Future<Map<String, Object?>> _open(Map<String, Object?> args) async {
    if (!on()) switchedOff('Music player control');
    final uri = args['uri'];
    if (uri is! String || !isAllowedMediaUri(uri)) invalid('uri must be a spotify: URI or an https link to a known music service');
    drivingGuard.check(name);
    await _notOnCall();
    final MediaOpenResult r;
    try {
      r = await remote.open(uri);
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the link could not be opened: $e');
    }
    switch (r) {
      case MediaOpenResult.noApp:
        throw const AbilityError(ErrorCodes.capabilityFailed, 'no app on the phone opens this link', details: {'reason': 'no-app'});
      case MediaOpenResult.background:
        throw const AbilityError(
          ErrorCodes.capabilityFailed,
          'Android does not let Companion open apps while it is in the background; it can when "Display over other apps" is allowed',
          details: {'reason': 'background'},
        );
      case MediaOpenResult.ok:
        return {'opened': true};
    }
  }
}
