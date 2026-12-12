/// The microphone and the speaker of a voice call (`voice-call`): the `record` plugin streaming
/// 16-bit PCM from the voice-communication source (the phone's own echo cancellation keeps the
/// character's voice out of it), and just_audio playing each line from a temporary file that is
/// deleted once it has played or been cut off.
library;

import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:just_audio/just_audio.dart';
import 'package:record/record.dart';

import '../abilities/voice_call.dart';

class PluginCallMic implements CallMic {
  AudioRecorder? _rec;

  AudioRecorder get _r => _rec ??= AudioRecorder();

  @override
  Future<bool> permitted() => _r.hasPermission();

  @override
  Future<Stream<Uint8List>> start(int sampleRate) => _r.startStream(RecordConfig(
        encoder: AudioEncoder.pcm16bits,
        sampleRate: sampleRate,
        numChannels: 1,
        echoCancel: true,
        noiseSuppress: true,
        autoGain: true,
        androidConfig: const AndroidRecordConfig(audioSource: AndroidAudioSource.voiceCommunication),
      ));

  @override
  Future<void> stop() async {
    await _rec?.stop();
  }
}

class JustAudioCallPlayer implements CallPlayer {
  JustAudioCallPlayer(this._dir);

  /// Where a line waits while it plays (the app's cache).
  final Future<Directory> Function() _dir;
  AudioPlayer? _player;
  File? _file;
  StreamSubscription<ProcessingState>? _done;
  var _n = 0;

  @override
  Future<void> play(Uint8List wav) async {
    await stop();
    final dir = await _dir();
    await dir.create(recursive: true);
    final file = File('${dir.path}/call-${DateTime.now().microsecondsSinceEpoch}-${_n++}.wav');
    await file.writeAsBytes(wav, flush: true);
    final player = AudioPlayer();
    _player = player;
    _file = file;
    _done = player.processingStateStream.listen((s) {
      if (s == ProcessingState.completed && identical(_player, player)) unawaited(stop());
    });
    try {
      await player.setFilePath(file.path);
      unawaited(player.play().catchError((Object _) {}));
    } on Object {
      await stop();
    }
  }

  @override
  Future<void> stop() async {
    final player = _player;
    final file = _file;
    final done = _done;
    _player = null;
    _file = null;
    _done = null;
    await done?.cancel();
    if (player != null) {
      await player.stop().catchError((Object _) {});
      await player.dispose().catchError((Object _) {});
    }
    if (file != null) {
      try {
        await file.delete();
      } on Object {
        // Already gone.
      }
    }
  }
}
