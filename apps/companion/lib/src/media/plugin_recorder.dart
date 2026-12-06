/// The microphone through the `record` plugin: AAC-LC in an .m4a file.
library;

import 'package:record/record.dart';

import 'media.dart';

class PluginVoiceRecorder implements VoiceRecorder {
  AudioRecorder? _rec;

  AudioRecorder get _r => _rec ??= AudioRecorder();

  @override
  Future<bool> permitted() => _r.hasPermission();

  @override
  Future<void> start(String path) => _r.start(const RecordConfig(encoder: AudioEncoder.aacLc, bitRate: 64000, sampleRate: 44100, numChannels: 1), path: path);

  @override
  Future<String?> stop() => _r.stop();

  @override
  Future<void> cancel() => _r.cancel();
}
