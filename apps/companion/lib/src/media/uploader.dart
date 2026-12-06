/// Phone to desktop uploads (`upload.start` / `upload.chunk` / `upload.done`, protocol README
/// "Uploads"). One file at a time per id; resumes from the offset the desktop reports.
library;

import 'dart:async';
import 'dart:typed_data';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../protocol/connection.dart' show NotOnlineException;

/// The desktop refused an upload (`upload.error`). Starting again may help (`hash-mismatch`).
class UploadRefused implements Exception {
  UploadRefused(this.code, this.message, this.reason);
  final String code;
  final String message;
  final String? reason;

  @override
  String toString() => 'UploadRefused($code: $message)';
}

class _Answers {
  final List<Frame> _items = [];
  Completer<void>? _wake;
  Object? _error;

  void add(Frame f) {
    _items.add(f);
    _wake?.complete();
    _wake = null;
  }

  void fail(Object e) {
    _error = e;
    _wake?.complete();
    _wake = null;
  }

  Future<Frame> next(Duration timeout) async {
    final deadline = DateTime.now().add(timeout);
    while (true) {
      if (_items.isNotEmpty) return _items.removeAt(0);
      if (_error != null) throw _error!;
      final left = deadline.difference(DateTime.now());
      if (left <= Duration.zero) throw TimeoutException('no upload.ack from the desktop');
      final w = _wake = Completer<void>();
      await w.future.timeout(left, onTimeout: () {});
    }
  }
}

class UploadClient {
  UploadClient(this._send, {this.ackTimeout = const Duration(seconds: 30)});

  /// Sends an ephemeral frame now; throws [NotOnlineException] when offline.
  final Future<void> Function(Frame f) _send;
  final Duration ackTimeout;
  final Map<String, _Answers> _open = {};

  /// Feed every `upload.ack` and `upload.error` from the desktop here.
  void onFrame(Frame f) {
    switch (f) {
      case UploadAckFrame(:final id):
        _open[id]?.add(f);
      case UploadErrorFrame(:final id):
        _open[id]?.add(f);
      default:
        break;
    }
  }

  /// The connection went away: every upload in progress fails (and resumes on the next one).
  void failAll() {
    for (final a in _open.values) {
      a.fail(NotOnlineException());
    }
  }

  Future<UploadAckFrame> _ack(_Answers a) async {
    final f = await a.next(ackTimeout);
    if (f is UploadErrorFrame) {
      final d = f.error.details;
      throw UploadRefused(f.error.code, f.error.message, d is Map ? d['reason'] as String? : null);
    }
    return f as UploadAckFrame;
  }

  /// Uploads [data] under [id]. Returns once the desktop has it all and checked it. Throws
  /// [NotOnlineException], [TimeoutException] or [UploadRefused].
  Future<void> upload({required String id, required Uint8List data, required String mime, required UploadPurpose purpose, String? sha256}) async {
    final answers = _open[id] = _Answers();
    try {
      final digest = sha256 ?? await sha256Hex(data);
      await _send(UploadStartFrame(seq: 0, id: id, mime: mime, size: data.length, sha256: digest, purpose: purpose));
      var ack = await _ack(answers);
      while (!ack.complete) {
        var held = ack.offset;
        while (held < data.length) {
          final batch = uploadChunks(id, data, held).take(uploadWindow).toList();
          for (final c in batch) {
            await _send(c);
          }
          // One ack per chunk, in order; the last one says how far the desktop really is.
          for (var i = 0; i < batch.length; i++) {
            ack = await _ack(answers);
          }
          held = ack.offset;
        }
        await _send(UploadDoneFrame(seq: 0, id: id));
        ack = await _ack(answers);
      }
    } finally {
      if (identical(_open[id], answers)) _open.remove(id);
    }
  }
}
