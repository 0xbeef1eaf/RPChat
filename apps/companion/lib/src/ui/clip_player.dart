/// A video clip's player for the chat (`video_player`), behind a small interface so widget tests
/// can play clips without the platform plugin.
library;

import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:video_player/video_player.dart';

/// Plays one clip from a file. Listeners hear every change (loaded, playing, position, done).
abstract class ClipPlayer implements Listenable {
  /// Loads the clip; throws when it cannot be played.
  Future<void> open(File file);

  /// Width over height, once open.
  double get aspectRatio;
  bool get playing;

  /// It played to its end and stopped there.
  bool get finished;

  Future<void> play();
  Future<void> pause();

  /// Back to the start (to play it again).
  Future<void> rewind();

  /// The picture.
  Widget view();
  Future<void> dispose();
}

/// The real player: ExoPlayer on Android, through `video_player`.
class PluginClipPlayer extends ChangeNotifier implements ClipPlayer {
  VideoPlayerController? _c;

  @override
  Future<void> open(File file) async {
    final c = VideoPlayerController.file(file);
    _c = c;
    c.addListener(notifyListeners);
    await c.initialize();
    notifyListeners();
  }

  @override
  double get aspectRatio {
    final v = _c?.value;
    return v == null || !v.isInitialized || v.aspectRatio <= 0 ? 9 / 16 : v.aspectRatio;
  }

  @override
  bool get playing => _c?.value.isPlaying ?? false;

  @override
  bool get finished => _c?.value.isCompleted ?? false;

  @override
  Future<void> play() async => _c?.play();

  @override
  Future<void> pause() async => _c?.pause();

  @override
  Future<void> rewind() async => _c?.seekTo(Duration.zero);

  @override
  Widget view() {
    final c = _c;
    if (c == null) return const SizedBox.shrink();
    return Stack(alignment: Alignment.bottomCenter, children: [
      VideoPlayer(c),
      VideoProgressIndicator(c, allowScrubbing: true, padding: const EdgeInsets.only(top: 4)),
    ]);
  }

  @override
  Future<void> dispose() async {
    final c = _c;
    _c = null;
    c?.removeListener(notifyListeners);
    super.dispose();
    await c?.dispose();
  }
}

ClipPlayer newPluginClipPlayer() => PluginClipPlayer();
