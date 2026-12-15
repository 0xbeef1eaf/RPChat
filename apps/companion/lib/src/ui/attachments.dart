/// Files a character sent with a message (`sdk.chat.say` / `sdk.messaging.notify(text, { attach })`):
/// pictures shown in the bubble, sounds with a play button of their own, video clips played inline.
/// Each is fetched from the server by its blob id (`/blob`, see blob_cache.dart) and cached: a picture when the
/// bubble is first built, a sound or a clip on the first tap (a clip is a few MB).
library;

import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../audio/audio_platform.dart';
import 'clip_player.dart';

/// Gets a blob's file, or null when it cannot be had in time.
typedef FetchBlob = Future<File?> Function(String blob);

/// How long a picture, sound or clip may take to arrive (a 5 MB clip over a slow connection).
const attachmentFetchTimeout = Duration(minutes: 3);

class MessageAttachments extends StatelessWidget {
  const MessageAttachments({super.key, required this.attachments, required this.fetch, required this.newPlayer, required this.color, this.newClipPlayer = newPluginClipPlayer});
  final List<MessageAttachment> attachments;
  final FetchBlob fetch;
  final TrackPlayer Function() newPlayer;
  final ClipPlayer Function() newClipPlayer;
  final Color color;

  @override
  Widget build(BuildContext context) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        for (final a in attachments)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: switch (a.kind) {
              AttachmentKind.image => AttachedImage(key: ValueKey('image-${a.blob}'), attachment: a, fetch: fetch, color: color),
              AttachmentKind.audio => AttachedSound(key: ValueKey('audio-${a.blob}'), attachment: a, fetch: fetch, newPlayer: newPlayer, color: color),
              AttachmentKind.video => AttachedVideo(key: ValueKey('video-${a.blob}'), attachment: a, fetch: fetch, newPlayer: newClipPlayer, color: color),
            },
          ),
      ]);
}

String _label(MessageAttachment a) {
  final name = a.name;
  final size = a.size >= 1024 * 1024 ? '${(a.size / (1024 * 1024)).toStringAsFixed(1)} MB' : '${(a.size / 1024).ceil()} KB';
  return name == null || name.isEmpty ? size : '$name, $size';
}

class _FileTile extends StatelessWidget {
  const _FileTile({required this.icon, required this.label, required this.color});
  final IconData icon;
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) => Row(mainAxisSize: MainAxisSize.min, children: [
        Icon(icon, size: 18, color: color),
        const SizedBox(width: 6),
        Flexible(child: Text(label, style: TextStyle(color: color), overflow: TextOverflow.ellipsis)),
      ]);
}

/// A picture in the bubble; a tap shows it full screen.
class AttachedImage extends StatefulWidget {
  const AttachedImage({super.key, required this.attachment, required this.fetch, required this.color});
  final MessageAttachment attachment;
  final FetchBlob fetch;
  final Color color;

  @override
  State<AttachedImage> createState() => _AttachedImageState();
}

class _AttachedImageState extends State<AttachedImage> {
  late Future<File?> _file = widget.fetch(widget.attachment.blob);

  @override
  Widget build(BuildContext context) => FutureBuilder<File?>(
        future: _file,
        builder: (context, snap) {
          final file = snap.data;
          if (snap.connectionState != ConnectionState.done) {
            return const SizedBox(width: 220, height: 140, child: Center(child: CircularProgressIndicator(strokeWidth: 2)));
          }
          if (file == null) {
            return InkWell(
              key: const Key('attachment-image-retry'),
              onTap: () => setState(() {
                _file = widget.fetch(widget.attachment.blob);
              }),
              child: _FileTile(icon: Icons.broken_image_outlined, label: 'Picture not loaded · tap to retry', color: widget.color),
            );
          }
          return GestureDetector(
            onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(
              builder: (_) => Scaffold(
                backgroundColor: Colors.black,
                appBar: AppBar(backgroundColor: Colors.black, foregroundColor: Colors.white),
                body: Center(child: InteractiveViewer(child: Image.file(file))),
              ),
            )),
            child: ClipRRect(
              borderRadius: BorderRadius.circular(8),
              child: Image.file(file, key: const Key('attachment-image'), width: 220, fit: BoxFit.cover, cacheWidth: 440),
            ),
          );
        },
      );
}

/// A sound with its own play button. Tapping again stops it; it stops when the chat closes.
class AttachedSound extends StatefulWidget {
  const AttachedSound({super.key, required this.attachment, required this.fetch, required this.newPlayer, required this.color});
  final MessageAttachment attachment;
  final FetchBlob fetch;
  final TrackPlayer Function() newPlayer;
  final Color color;

  @override
  State<AttachedSound> createState() => _AttachedSoundState();
}

enum _SoundState { idle, loading, playing, failed }

class _AttachedSoundState extends State<AttachedSound> {
  _SoundState _state = _SoundState.idle;
  TrackPlayer? _player;
  StreamSubscription<void>? _done;
  Duration? _length;

  Future<void> _toggle() async {
    if (_state == _SoundState.playing || _state == _SoundState.loading) {
      await _stop();
      return;
    }
    setState(() => _state = _SoundState.loading);
    final file = await widget.fetch(widget.attachment.blob);
    if (!mounted || _state != _SoundState.loading) return;
    if (file == null) {
      setState(() => _state = _SoundState.failed);
      return;
    }
    final player = widget.newPlayer();
    _player = player;
    try {
      final length = await player.load(file.path);
      _done = player.completed.listen((_) => unawaited(_stop()));
      await player.play();
      if (!mounted) return;
      setState(() {
        _length = length ?? _length;
        _state = _SoundState.playing;
      });
    } on Object {
      await _stop(failed: true);
    }
  }

  Future<void> _stop({bool failed = false}) async {
    final player = _player;
    _player = null;
    final done = _done;
    _done = null;
    if (mounted) setState(() => _state = failed ? _SoundState.failed : _SoundState.idle);
    unawaited(done?.cancel());
    await player?.dispose();
  }

  @override
  void dispose() {
    final player = _player;
    _player = null;
    unawaited(_done?.cancel());
    unawaited(player?.dispose());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final a = widget.attachment;
    final length = _length;
    final label = [
      a.name == null || a.name!.isEmpty ? 'Voice note' : a.name!,
      if (length != null) '${length.inMinutes}:${(length.inSeconds % 60).toString().padLeft(2, '0')}',
      if (_state == _SoundState.failed) 'could not play',
    ].join(' · ');
    return Row(mainAxisSize: MainAxisSize.min, children: [
      IconButton(
        key: const Key('attachment-audio-play'),
        tooltip: _state == _SoundState.playing ? 'Stop' : 'Play',
        visualDensity: VisualDensity.compact,
        onPressed: _toggle,
        icon: _state == _SoundState.loading
            ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
            : Icon(_state == _SoundState.playing ? Icons.stop_circle_outlined : Icons.play_circle_outline, color: widget.color),
      ),
      Flexible(child: Text(label, style: TextStyle(color: widget.color), overflow: TextOverflow.ellipsis)),
    ]);
  }
}

enum _ClipState { idle, loading, ready, failed }

/// A video clip in the bubble: a tap fetches it and plays it inline; a tap on the picture pauses or
/// plays it again. It stops when the chat closes.
class AttachedVideo extends StatefulWidget {
  const AttachedVideo({super.key, required this.attachment, required this.fetch, required this.newPlayer, required this.color});
  final MessageAttachment attachment;
  final FetchBlob fetch;
  final ClipPlayer Function() newPlayer;
  final Color color;

  @override
  State<AttachedVideo> createState() => _AttachedVideoState();
}

class _AttachedVideoState extends State<AttachedVideo> {
  _ClipState _state = _ClipState.idle;
  ClipPlayer? _player;

  void _changed() {
    if (mounted) setState(() {});
  }

  Future<void> _load() async {
    setState(() => _state = _ClipState.loading);
    final file = await widget.fetch(widget.attachment.blob);
    if (!mounted || _state != _ClipState.loading) return;
    if (file == null) {
      setState(() => _state = _ClipState.failed);
      return;
    }
    final player = widget.newPlayer();
    try {
      await player.open(file);
    } on Object {
      await player.dispose();
      if (mounted) setState(() => _state = _ClipState.failed);
      return;
    }
    if (!mounted) {
      await player.dispose();
      return;
    }
    _player = player;
    player.addListener(_changed);
    setState(() => _state = _ClipState.ready);
    await player.play();
  }

  Future<void> _toggle() async {
    final p = _player;
    if (p == null) return;
    if (p.playing) {
      await p.pause();
    } else {
      if (p.finished) await p.rewind();
      await p.play();
    }
  }

  @override
  void dispose() {
    final p = _player;
    _player = null;
    p?.removeListener(_changed);
    unawaited(p?.dispose());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final a = widget.attachment;
    final player = _player;
    if (_state == _ClipState.ready && player != null) {
      return GestureDetector(
        key: const Key('attachment-video-player'),
        onTap: _toggle,
        child: ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 240, maxHeight: 360),
            child: AspectRatio(
              aspectRatio: player.aspectRatio,
              child: Stack(alignment: Alignment.center, children: [
                Positioned.fill(child: ColoredBox(color: Colors.black, child: player.view())),
                if (!player.playing)
                  Icon(player.finished ? Icons.replay : Icons.play_arrow, key: const Key('attachment-video-paused'), size: 48, color: Colors.white70),
              ]),
            ),
          ),
        ),
      );
    }
    return InkWell(
      key: const Key('attachment-video'),
      onTap: _state == _ClipState.loading ? null : _load,
      child: Container(
        width: 220,
        height: 124,
        decoration: BoxDecoration(color: Colors.black87, borderRadius: BorderRadius.circular(8)),
        child: Column(mainAxisAlignment: MainAxisAlignment.center, children: [
          if (_state == _ClipState.loading)
            const SizedBox(width: 36, height: 36, child: CircularProgressIndicator(strokeWidth: 2, color: Colors.white))
          else
            Icon(_state == _ClipState.failed ? Icons.refresh : Icons.play_circle_outline, size: 44, color: Colors.white),
          const SizedBox(height: 6),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8),
            child: Text(
              _state == _ClipState.failed ? 'Video not loaded · tap to retry' : 'Video · ${_label(a)}',
              style: const TextStyle(color: Colors.white, fontSize: 12),
              overflow: TextOverflow.ellipsis,
            ),
          ),
        ]),
      ),
    );
  }
}
