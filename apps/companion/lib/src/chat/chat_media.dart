/// The Media tab of a conversation: every picture, video and voice note shared between the user
/// and one character, newest first, as the server's `chat:media` answers it (shared
/// `collectChatMedia` in `@rp/shared`). Asked fresh each time the screen opens.
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class ChatMediaItem {
  const ChatMediaItem({required this.blob, required this.kind, required this.mime, this.size, required this.name, required this.at, required this.fromUser});

  /// The blob id to fetch it by (the blob cache turns it into a wire id).
  final String blob;
  final AttachmentKind kind;
  final String mime;
  final int? size;
  final String name;
  final DateTime at;

  /// Shared by the user (a photo, selfie, video or voice note from this phone); else by the character.
  final bool fromUser;

  /// As the attachment widgets take it.
  MessageAttachment get attachment => MessageAttachment(kind: kind, blob: blob, mime: mime, size: size ?? 0, name: name);

  /// One item of the answer, or null when it is not one this app can show.
  static ChatMediaItem? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final blob = raw['blob'];
    final mime = raw['mime'];
    final at = raw['at'] is String ? DateTime.tryParse(raw['at'] as String) : null;
    final kind = switch (raw['kind']) {
      'image' => AttachmentKind.image,
      'video' => AttachmentKind.video,
      'audio' => AttachmentKind.audio,
      _ => null,
    };
    if (blob is! String || blob.isEmpty || mime is! String || kind == null || at == null) return null;
    final size = raw['size'];
    final name = raw['name'];
    return ChatMediaItem(
      blob: blob,
      kind: kind,
      mime: mime,
      size: size is num ? size.toInt() : null,
      name: name is String && name.isNotEmpty ? name : blob.substring(blob.lastIndexOf('/') + 1),
      at: at.toLocal(),
      fromUser: raw['from'] == 'user',
    );
  }

  static List<ChatMediaItem> listFromJson(Object? raw) =>
      raw is List ? raw.map(ChatMediaItem.fromJson).whereType<ChatMediaItem>().toList() : const [];
}

/// A server RPC the server answered with an error.
class RpcFailure implements Exception {
  const RpcFailure(this.code, this.message);
  final String code;
  final String message;

  @override
  String toString() => message;
}
