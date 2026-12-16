/// `audio`: pack audio, playlists and the character's voice from the desktop
/// (`sdk.media.playAudio`/`playPlaylist` and `sdk.voice.speak` with `{ device: "phone" }`).
///
/// Methods:
/// - `play { playId, track, volume?, loop?, fadeInMs?, fadeOutMs?, durationMs? }`
/// - `playlist { playId, tracks, volume?, loop?, crossfadeMs? }`
/// - `stop { playId? }`: one play, or all of them.
/// - `status {}`: what plays, and where sound would go.
///
/// A track is `{ blob, sha256, size, mime? }`: the phone fetches the blob unless it already has a
/// file with that hash (`AudioCache`).
///
/// The rules, checked before anything plays:
/// - The user's switch for the ability (`PERMISSION_DENIED`).
/// - Never while driving (`PERMISSION_DENIED`, `reason: 'driving'`).
/// - Silent or vibrate mode: only with headphones (`CAPABILITY_FAILED`, `reason: 'silent'`).
/// - Headphones only, unless the user allows the speaker (`CAPABILITY_FAILED`, `reason: 'headphones'`).
/// - The volume never goes above the user's cap.
///
/// When the headphones go away during playback and the speaker is not allowed (or the phone is
/// silent), everything stops with `audio-ended { reason: 'headphones' }`. The phone's Stop button
/// stops everything too (`reason: 'stopped'`).
///
/// Events: `audio-track { playId, index }` as each track starts, `audio-ended { playId, reason }`.
library;

import 'dart:async';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../audio/audio_cache.dart';
import '../audio/audio_play.dart';
import '../audio/audio_platform.dart';
import '../core/driving_guard.dart';
import 'ability.dart';

/// The ability name the desktop calls, and that `hello.abilities` offers.
const audioAbility = 'audio';

/// Most plays at once (a sleep loop and a whispered line on top is two).
const maxPlays = 4;
const maxTracks = 200;
const _maxFadeMs = 30000;
const _maxCrossfadeMs = 12000;
const _maxDurationMs = 24 * 60 * 60 * 1000;
final _sha256 = RegExp(r'^[0-9a-f]{64}$');

/// The user's audio settings, read on every call.
class AudioRules {
  const AudioRules({required this.on, required this.speakerAllowed, required this.volumeCap});

  /// The switch for the ability.
  final bool Function() on;

  /// Play through the speaker when no headphones are connected.
  final bool Function() speakerAllowed;

  /// The highest volume, 0..1.
  final double Function() volumeCap;
}

class AudioAbility with AbilityHooks implements Ability {
  AudioAbility({
    required this.platform,
    required this.cache,
    required this.rules,
    required this.driving,
    required this.sendEvent,
    this.headphonesHint,
  });

  final AudioPlatform platform;
  final AudioCache cache;
  final AudioRules rules;
  final DrivingGuard driving;
  final Future<void> Function(EventData data) sendEvent;

  /// Headphones as the phone's sensors see them (`PhoneSensors`, presence), or null when unknown.
  /// Asked first; audio_session answers when it is null.
  final bool? Function()? headphonesHint;

  Future<bool> _headphones() async => headphonesHint?.call() ?? await platform.route.headphones();

  final Map<String, AudioPlay> _plays = {};
  /// Listening for unplugged headphones, from the first play on (nothing touches the platform
  /// before audio is asked for).
  StreamSubscription<void>? _noisy;

  @override
  String get name => audioAbility;

  @override
  bool get enabled => rules.on();

  /// Plays going on now, by id.
  Iterable<String> get playing => _plays.keys;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'play':
        return _play(args, playlist: false);
      case 'playlist':
        return _play(args, playlist: true);
      case 'stop':
        final id = args['playId'];
        if (id != null && id is! String) throw const AbilityError(ErrorCodes.invalidArgument, 'playId must be a string');
        return {'stopped': await stop(id as String?, AudioEndReason.stopped)};
      case 'status':
        return _status();
      default:
        throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
    }
  }

  /// Stops one play (or all), reporting [reason]. Returns how many stopped.
  Future<int> stop(String? playId, AudioEndReason reason) async {
    final plays = playId == null ? [..._plays.values] : [?_plays[playId]];
    for (final p in plays) {
      await p.stop(reason);
    }
    return plays.length;
  }

  /// The phone's Stop button: all audio stops at once.
  @override
  Future<void> onSafeStop() => stop(null, AudioEndReason.stopped);

  Future<void> dispose() async {
    await _noisy?.cancel();
    _noisy = null;
    await stop(null, AudioEndReason.stopped);
  }

  /// Throws when the rules forbid sound now (for a PiP clip with sound too).
  Future<void> checkSound() => _check();

  /// Throws when the rules forbid playing now. Returns where sound goes.
  Future<String> _check() async {
    if (!rules.on()) throw const AbilityError(ErrorCodes.permissionDenied, 'audio from the server is switched off on the phone');
    driving.check(name);
    final headphones = await _headphones();
    if (headphones) return 'headphones';
    if (await platform.route.ringer() != RingerMode.normal) {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'the phone is on silent and no headphones are connected', details: {'reason': 'silent'});
    }
    if (!rules.speakerAllowed()) {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'no headphones are connected, and the speaker is not allowed', details: {'reason': 'headphones'});
    }
    return 'speaker';
  }

  Future<Map<String, Object?>> _play(Map<String, Object?> args, {required bool playlist}) async {
    final req = parsePlayArgs(args, playlist: playlist);
    if (_plays.containsKey(req.playId)) throw const AbilityError(ErrorCodes.invalidArgument, 'that playId is already playing');
    final route = await _check();
    _noisy ??= platform.route.noisy.listen((_) => unawaited(_onNoisy()), onError: (Object _) {});
    if (_plays.length >= maxPlays) {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'too much audio is playing already', details: {'reason': 'busy'});
    }
    final volume = (req.volume ?? 1.0).clamp(0.0, rules.volumeCap().clamp(0.0, 1.0)).toDouble();
    final files = <int, Future<String>>{};
    Future<String> fileFor(int i) => files.putIfAbsent(i, () {
          // The first track is waited for by the desktop; later ones download in the background.
          final timeout = i == 0 ? const Duration(seconds: 80) : const Duration(minutes: 10);
          final f = cache.path(req.tracks[i], timeout: timeout);
          f.ignore();
          return f;
        });
    late final AudioPlay play;
    play = AudioPlay(
      playId: req.playId,
      count: req.tracks.length,
      fileFor: fileFor,
      newPlayer: platform.newPlayer,
      volume: volume,
      playlist: playlist,
      loop: req.loop,
      fadeIn: req.fadeIn,
      fadeOut: req.fadeOut,
      duration: req.duration,
      crossfade: req.crossfade,
      onTrack: (i) => unawaited(sendEvent(AudioTrackEventData(playId: req.playId, index: i))),
      onEnded: (reason) {
        if (identical(_plays[req.playId], play)) _plays.remove(req.playId);
        unawaited(sendEvent(AudioEndedEventData(playId: req.playId, reason: reason)));
      },
    );
    _plays[req.playId] = play;
    try {
      await play.start();
    } on AbilityError {
      _plays.remove(req.playId);
      rethrow;
    } on Object catch (e) {
      _plays.remove(req.playId);
      throw AbilityError(ErrorCodes.capabilityFailed, 'could not play the audio: $e', details: const {'reason': 'player'});
    }
    return {'playing': true, 'playId': req.playId, 'volume': volume, 'route': route};
  }

  Future<void> _onNoisy() async {
    if (_plays.isEmpty) return;
    if (rules.speakerAllowed() && await platform.route.ringer() == RingerMode.normal) return;
    await stop(null, AudioEndReason.headphones);
  }

  Future<Map<String, Object?>> _status() async {
    final headphones = await _headphones();
    final ringer = await platform.route.ringer();
    return {
      'plays': [
        for (final e in _plays.entries) {'playId': e.key, 'index': e.value.index, 'count': e.value.count},
      ],
      'headphones': headphones,
      'ringer': ringer.name,
      'speakerAllowed': rules.speakerAllowed(),
      'volumeCap': rules.volumeCap(),
      'driving': driving.active,
    };
  }
}

/// A parsed `play` / `playlist` call.
class PlayArgs {
  const PlayArgs({
    required this.playId,
    required this.tracks,
    this.volume,
    this.loop = false,
    this.fadeIn = Duration.zero,
    this.fadeOut = Duration.zero,
    this.duration,
    this.crossfade = Duration.zero,
  });
  final String playId;
  final List<TrackRef> tracks;
  final double? volume;
  final bool loop;
  final Duration fadeIn;
  final Duration fadeOut;
  final Duration? duration;
  final Duration crossfade;
}

AbilityError _bad(String m) => AbilityError(ErrorCodes.invalidArgument, m);

TrackRef _track(Object? t, String where) {
  if (t is! Map) throw _bad('$where must be an object { blob, sha256, size, mime? }');
  final blob = t['blob'];
  final sha = t['sha256'];
  final size = t['size'];
  final mime = t['mime'];
  if (blob is! String || !RegExp(r'^[A-Za-z0-9_.:/-]{1,128}$').hasMatch(blob)) throw _bad('$where.blob must be a blob id');
  if (sha is! String || !_sha256.hasMatch(sha)) throw _bad('$where.sha256 must be 64 lowercase hex digits');
  if (size is! int || size < 0 || size > maxBlobBytes) throw _bad('$where.size must be a byte count up to $maxBlobBytes');
  if (mime != null && (mime is! String || mime.length > 100)) throw _bad('$where.mime must be a string');
  return TrackRef(blob: blob, sha256: sha, size: size, mime: mime as String?);
}

Duration _ms(Object? v, String what, int max) {
  if (v == null) return Duration.zero;
  if (v is! num || v < 0 || v > max) throw _bad('$what must be a number of ms from 0 to $max');
  return Duration(milliseconds: v.round());
}

/// Checks the arguments of `play` (one `track`) or `playlist` (`tracks`).
PlayArgs parsePlayArgs(Map<String, Object?> a, {required bool playlist}) {
  final id = a['playId'];
  if (id is! String || id.isEmpty || id.length > 128) throw _bad('playId must be a string of 1 to 128 characters');
  final List<TrackRef> tracks;
  if (playlist) {
    final list = a['tracks'];
    if (list is! List || list.isEmpty || list.length > maxTracks) throw _bad('tracks must be a list of 1 to $maxTracks tracks');
    tracks = [for (var i = 0; i < list.length; i++) _track(list[i], 'tracks[$i]')];
  } else {
    tracks = [_track(a['track'], 'track')];
  }
  final volume = a['volume'];
  if (volume != null && (volume is! num || volume < 0 || volume > 1)) throw _bad('volume must be a number from 0 to 1');
  final loop = a['loop'];
  if (loop != null && loop is! bool) throw _bad('loop must be true or false');
  final duration = playlist ? Duration.zero : _ms(a['durationMs'], 'durationMs', _maxDurationMs);
  return PlayArgs(
    playId: id,
    tracks: tracks,
    volume: (volume as num?)?.toDouble(),
    loop: loop == true,
    fadeIn: playlist ? Duration.zero : _ms(a['fadeInMs'], 'fadeInMs', _maxFadeMs),
    fadeOut: playlist ? Duration.zero : _ms(a['fadeOutMs'], 'fadeOutMs', _maxFadeMs),
    duration: duration == Duration.zero ? null : duration,
    crossfade: playlist ? _ms(a['crossfadeMs'], 'crossfadeMs', _maxCrossfadeMs) : Duration.zero,
  );
}
