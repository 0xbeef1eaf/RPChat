/// The Media tab of a conversation: every picture, video and voice note shared between the user
/// and one character (`chat:media`), newest first, filtered by kind and by who shared it.
/// Pictures are fetched as their tiles are built; videos and voice notes open in a player page
/// that fetches them on the first tap (the same widgets as in the chat).
library;

import 'dart:async';
import 'dart:io';

import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show AttachmentKind;

import '../chat/chat_media.dart';
import 'attachments.dart';
import 'clip_player.dart';
import 'common.dart';

enum _From { all, user, character }

class MediaScreen extends StatefulWidget {
  const MediaScreen({super.key, required this.characterRef});
  final String characterRef;

  @override
  State<MediaScreen> createState() => _MediaScreenState();
}

class _MediaScreenState extends State<MediaScreen> {
  List<ChatMediaItem>? _items;
  String? _error;
  AttachmentKind? _kind;
  _From _from = _From.all;
  bool _loading = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_items == null && !_loading) unawaited(_load());
  }

  Future<void> _load() async {
    final core = CompanionScope.of(context);
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final items = await core.chatMedia(widget.characterRef);
      if (mounted) setState(() => _items = items);
    } on Object catch (e) {
      if (mounted) setState(() => _error = core.online ? 'Could not load the media: $e' : 'Not connected to the server. Pull down to try again.');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    final name = core.chat.character(widget.characterRef)?.name ?? widget.characterRef;
    final all = _items ?? const <ChatMediaItem>[];
    final shown = [
      for (final i in all)
        if ((_kind == null || i.kind == _kind) && (_from == _From.all || (_from == _From.user) == i.fromUser)) i,
    ];
    return Scaffold(
      appBar: companionAppBar(context, title: Text('$name · Media')),
      body: Column(children: [
        const ReconnectBanner(),
        Padding(
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Row(children: [
              for (final (kind, label) in [(null, 'All'), (AttachmentKind.image, 'Pictures'), (AttachmentKind.video, 'Videos'), (AttachmentKind.audio, 'Voice')])
                Padding(
                  padding: const EdgeInsets.only(right: 6),
                  child: ChoiceChip(
                    key: Key('media-kind-${kind?.name ?? 'all'}'),
                    label: Text(label),
                    selected: _kind == kind,
                    onSelected: (_) => setState(() => _kind = kind),
                  ),
                ),
              const SizedBox(width: 8),
              DropdownButton<_From>(
                key: const Key('media-from'),
                value: _from,
                underline: const SizedBox.shrink(),
                onChanged: (v) => setState(() => _from = v ?? _From.all),
                items: [
                  const DropdownMenuItem(value: _From.all, child: Text('From both')),
                  const DropdownMenuItem(value: _From.user, child: Text('From you')),
                  DropdownMenuItem(value: _From.character, child: Text('From $name')),
                ],
              ),
            ]),
          ),
        ),
        Expanded(
          child: RefreshIndicator(
            onRefresh: _load,
            child: _items == null && _error == null
                ? const Center(child: CircularProgressIndicator())
                : _error != null && _items == null
                    ? ListView(children: [Padding(padding: const EdgeInsets.all(24), child: Text(_error!, key: const Key('media-error')))])
                    : shown.isEmpty
                        ? ListView(children: [
                            Padding(
                              padding: const EdgeInsets.all(24),
                              child: Text(all.isEmpty ? 'Nothing shared yet.' : 'Nothing of this kind.', key: const Key('media-empty'), textAlign: TextAlign.center),
                            ),
                          ])
                        : GridView.builder(
                            key: const Key('media-grid'),
                            padding: const EdgeInsets.all(8),
                            gridDelegate: const SliverGridDelegateWithMaxCrossAxisExtent(maxCrossAxisExtent: 140, mainAxisSpacing: 6, crossAxisSpacing: 6),
                            itemCount: shown.length,
                            itemBuilder: (context, i) => _MediaTile(item: shown[i], characterName: name),
                          ),
          ),
        ),
      ]),
    );
  }
}

String _when(DateTime at) {
  final now = DateTime.now();
  final sameDay = at.year == now.year && at.month == now.month && at.day == now.day;
  final hm = '${at.hour.toString().padLeft(2, '0')}:${at.minute.toString().padLeft(2, '0')}';
  return sameDay ? hm : '${at.day}/${at.month}/${at.year} $hm';
}

class _MediaTile extends StatefulWidget {
  const _MediaTile({required this.item, required this.characterName});
  final ChatMediaItem item;
  final String characterName;

  @override
  State<_MediaTile> createState() => _MediaTileState();
}

class _MediaTileState extends State<_MediaTile> {
  Future<File?>? _file;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (widget.item.kind == AttachmentKind.image) {
      _file ??= CompanionScope.of(context).blobs.get(widget.item.blob, timeout: attachmentFetchTimeout);
    }
  }

  void _open() => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => _MediaViewer(item: widget.item, characterName: widget.characterName)));

  @override
  Widget build(BuildContext context) {
    final item = widget.item;
    final scheme = Theme.of(context).colorScheme;
    final who = item.fromUser ? 'You' : widget.characterName;
    Widget body;
    if (item.kind == AttachmentKind.image) {
      body = FutureBuilder<File?>(
        future: _file,
        builder: (context, snap) {
          if (snap.connectionState != ConnectionState.done) return const Center(child: CircularProgressIndicator(strokeWidth: 2));
          final f = snap.data;
          if (f == null) {
            return InkWell(
              onTap: () => setState(() => _file = CompanionScope.of(context).blobs.get(item.blob, timeout: attachmentFetchTimeout)),
              child: const Center(child: Icon(Icons.broken_image_outlined)),
            );
          }
          return Image.file(f, fit: BoxFit.cover, cacheWidth: 280);
        },
      );
    } else {
      body = ColoredBox(
        color: item.kind == AttachmentKind.video ? Colors.black87 : scheme.secondaryContainer,
        child: Center(
          child: Icon(
            item.kind == AttachmentKind.video ? Icons.play_circle_outline : Icons.mic_none_outlined,
            size: 40,
            color: item.kind == AttachmentKind.video ? Colors.white : scheme.onSecondaryContainer,
          ),
        ),
      );
    }
    return Semantics(
      button: true,
      label: '${item.kind == AttachmentKind.video ? 'Video' : item.kind == AttachmentKind.audio ? 'Voice note' : 'Picture'} from $who, ${_when(item.at)}',
      child: InkWell(
        key: Key('media-tile-${item.blob}'),
        onTap: _open,
        child: ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: Stack(fit: StackFit.expand, children: [
            body,
            Positioned(
              left: 0,
              right: 0,
              bottom: 0,
              child: Container(
                color: Colors.black54,
                padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 2),
                child: Text('$who · ${_when(item.at)}', style: const TextStyle(color: Colors.white, fontSize: 10), overflow: TextOverflow.ellipsis),
              ),
            ),
          ]),
        ),
      ),
    );
  }
}

/// One item full screen: a picture to zoom, a video or a voice note to play.
class _MediaViewer extends StatelessWidget {
  const _MediaViewer({required this.item, required this.characterName});
  final ChatMediaItem item;
  final String characterName;

  @override
  Widget build(BuildContext context) {
    final core = CompanionScope.of(context);
    Future<File?> fetch(String blob) => core.blobs.get(blob, timeout: attachmentFetchTimeout);
    final who = item.fromUser ? 'You' : characterName;
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        foregroundColor: Colors.white,
        title: Text('$who · ${_when(item.at)}', style: const TextStyle(fontSize: 16)),
      ),
      body: Center(
        child: switch (item.kind) {
          AttachmentKind.image => FutureBuilder<File?>(
              future: fetch(item.blob),
              builder: (context, snap) => snap.data == null
                  ? (snap.connectionState == ConnectionState.done
                      ? const Text('Picture not loaded', style: TextStyle(color: Colors.white))
                      : const CircularProgressIndicator())
                  : InteractiveViewer(child: Image.file(snap.data!)),
            ),
          AttachmentKind.video => AttachedVideo(attachment: item.attachment, fetch: fetch, newPlayer: newPluginClipPlayer, color: Colors.white),
          AttachmentKind.audio => AttachedSound(attachment: item.attachment, fetch: fetch, newPlayer: core.audio.newPlayer, color: Colors.white),
        },
      ),
    );
  }
}
