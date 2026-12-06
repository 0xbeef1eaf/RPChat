/// What the `audio` ability needs from the phone: players for single tracks, and where sound goes
/// (headphones or not, the ringer mode). `JustAudioPlatform` is the real one (just_audio and
/// audio_session); tests use fakes.
library;

// AudioDeviceType is marked experimental in audio_session; it is the only list with Bluetooth LE.
// ignore_for_file: experimental_member_use

import 'dart:async';

import 'package:audio_session/audio_session.dart';
import 'package:just_audio/just_audio.dart';

enum RingerMode { normal, vibrate, silent }

/// One track at a time. `AudioPlay` uses two of them to crossfade.
abstract interface class TrackPlayer {
  /// Opens a local file. Returns its length, when known.
  Future<Duration?> load(String path);

  /// Starts playing. Returns at once (it does not wait for the end).
  Future<void> play();
  Future<void> setVolume(double volume);

  /// Repeat this track forever (gapless).
  Future<void> setLooping(bool on);

  /// Fires once when the track plays to its end (never while looping).
  Stream<void> get completed;
  Future<void> dispose();
}

/// Where sound goes.
abstract interface class AudioRoute {
  /// Wired, USB or Bluetooth headphones are connected.
  Future<bool> headphones();
  Future<RingerMode> ringer();

  /// The headphones went away (unplugged or disconnected): Android's "becoming noisy".
  Stream<void> get noisy;
}

abstract interface class AudioPlatform {
  AudioRoute get route;
  TrackPlayer newPlayer();
}

/// Output device types that count as headphones. Android cannot tell a Bluetooth speaker from
/// Bluetooth headphones, so Bluetooth audio counts.
const headphoneTypes = {
  AudioDeviceType.wiredHeadset,
  AudioDeviceType.wiredHeadphones,
  AudioDeviceType.bluetoothA2dp,
  AudioDeviceType.bluetoothLe,
  AudioDeviceType.usbAudio,
  AudioDeviceType.hearingAid,
};

class JustAudioPlatform implements AudioPlatform {
  @override
  late final AudioRoute route = _SessionRoute();

  @override
  TrackPlayer newPlayer() => _JustAudioPlayer();
}

class _SessionRoute implements AudioRoute {
  Future<AudioSession>? _session;

  /// Configured once, on first use (never at start-up).
  Future<AudioSession> _get() => _session ??= () async {
        final s = await AudioSession.instance;
        await s.configure(const AudioSessionConfiguration.music());
        return s;
      }();

  @override
  Future<bool> headphones() async {
    final s = await _get();
    final devices = await s.getDevices(includeInputs: false);
    return devices.any((d) => d.isOutput && headphoneTypes.contains(d.type));
  }

  @override
  Future<RingerMode> ringer() async {
    try {
      return switch (await AndroidAudioManager().getRingerMode()) {
        AndroidRingerMode.silent => RingerMode.silent,
        AndroidRingerMode.vibrate => RingerMode.vibrate,
        AndroidRingerMode.normal => RingerMode.normal,
      };
    } on Object {
      return RingerMode.normal;
    }
  }

  @override
  late final Stream<void> noisy = Stream<AudioSession>.fromFuture(_get()).asyncExpand((s) => s.becomingNoisyEventStream).asBroadcastStream();
}

class _JustAudioPlayer implements TrackPlayer {
  final _p = AudioPlayer();

  @override
  Future<Duration?> load(String path) => _p.setFilePath(path);

  @override
  Future<void> play() async {
    // just_audio's play() completes when playback stops; do not wait for that.
    unawaited(_p.play().catchError((Object _) {}));
  }

  @override
  Future<void> setVolume(double volume) => _p.setVolume(volume);

  @override
  Future<void> setLooping(bool on) => _p.setLoopMode(on ? LoopMode.one : LoopMode.off);

  @override
  late final Stream<void> completed =
      _p.processingStateStream.where((s) => s == ProcessingState.completed).map<void>((_) {}).asBroadcastStream();

  @override
  Future<void> dispose() => _p.dispose();
}
