/// The byte pipe under the Noise channel: one binary WebSocket message per Noise message.
library;

import 'dart:async';
import 'dart:typed_data';

import 'package:web_socket_channel/io.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

abstract interface class TransportSocket {
  /// Binary messages from the desktop. Done when the socket closes.
  Stream<Uint8List> get messages;

  void send(Uint8List bytes);

  Future<void> close([int? code, String? reason]);

  /// The close code the desktop sent, once [messages] is done.
  int? get closeCode;
  String? get closeReason;
}

abstract interface class Transport {
  /// Opens a socket. Throws when the endpoint cannot be reached in [timeout].
  Future<TransportSocket> connect(Uri url, {Duration timeout});
}

/// A text WebSocket message breaks the protocol: everything is binary.
class TextMessageException implements Exception {
  @override
  String toString() => 'TextMessageException: the desktop sent a text WebSocket message';
}

class WebSocketTransport implements Transport {
  const WebSocketTransport();

  @override
  Future<TransportSocket> connect(Uri url, {Duration timeout = const Duration(seconds: 10)}) async {
    final ch = IOWebSocketChannel.connect(url, connectTimeout: timeout);
    try {
      await ch.ready.timeout(timeout);
    } on Object {
      unawaited(ch.sink.close().catchError((_) {}));
      rethrow;
    }
    return _WsSocket(ch);
  }
}

class _WsSocket implements TransportSocket {
  _WsSocket(this._ch);
  final WebSocketChannel _ch;

  @override
  late final Stream<Uint8List> messages = _ch.stream.map((m) {
    if (m is Uint8List) return m;
    if (m is List<int>) return Uint8List.fromList(m);
    throw TextMessageException();
  });

  @override
  void send(Uint8List bytes) => _ch.sink.add(bytes);

  @override
  Future<void> close([int? code, String? reason]) => _ch.sink.close(code, reason).catchError((_) {});

  @override
  int? get closeCode => _ch.closeCode;

  @override
  String? get closeReason => _ch.closeReason;
}
