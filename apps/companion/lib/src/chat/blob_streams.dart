/// Ranged reads of a blob, for playing a video without fetching the whole file first.
///
/// `read(blob, start, end)` sends a `blob.request` with `offset: start`, `end` and a fresh `stream`
/// token. The server answers with the bytes [start, end) as `blob.chunk` frames carrying that
/// token, read from disk a chunk at a time (a pack or home video of any size). Nothing is cached:
/// the bytes go straight to whoever reads (the widget page server, into a `<video>` response).
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

/// One ranged read: the blob's full size once the first chunk is in, and the bytes as they come.
class BlobRangeRead {
  BlobRangeRead._(this.stream, this.start, this.end);

  final String stream;
  final int start;

  /// As asked (exclusive); the server clamps it to the blob's size.
  final int end;

  final _total = Completer<int>();
  final _bytes = StreamController<List<int>>();
  late int _next = start;
  Timer? _idle;

  /// The blob's full size (from the first chunk). Fails like [bytes] when the read fails first.
  Future<int> get total => _total.future;

  /// The bytes from [start], in order, until the end of the range (or the blob).
  Stream<List<int>> get bytes => _bytes.stream;

  bool get done => _bytes.isClosed;

  void _fail(Object error) {
    _idle?.cancel();
    if (!_total.isCompleted) {
      _total.completeError(error);
      // Nobody may be listening yet: the error is the total's to report.
      unawaited(_total.future.catchError((Object _) => 0));
    }
    if (!_bytes.isClosed) {
      if (_bytes.hasListener) _bytes.addError(error);
      unawaited(_bytes.close());
    }
  }
}

class BlobStreams {
  BlobStreams({this.idleTimeout = const Duration(seconds: 30), Random? random}) : _random = random ?? Random.secure();

  /// A read that hears nothing for this long fails.
  final Duration idleTimeout;
  final Random _random;

  /// Sends a blob.request. Set by the core; returns false when offline.
  Future<bool> Function(BlobRequestFrame frame)? send;

  final Map<String, BlobRangeRead> _reads = {};

  /// Reads [blob] from [start] up to [end] (exclusive).
  Future<BlobRangeRead> read(String blob, int start, int end) async {
    final token = toBase64Url(List<int>.generate(12, (_) => _random.nextInt(256)));
    final r = BlobRangeRead._(token, start, end);
    _reads[token] = r;
    r._bytes.onCancel = () => _drop(token);
    _armIdle(r);
    final s = send;
    final sent = s != null && await s(BlobRequestFrame(seq: 0, id: blobWireId(blob), offset: start, end: end, stream: token));
    if (!sent) {
      _drop(token);
      r._fail(StateError('offline'));
    }
    return r;
  }

  void _armIdle(BlobRangeRead r) {
    r._idle?.cancel();
    r._idle = Timer(idleTimeout, () {
      _drop(r.stream);
      r._fail(TimeoutException('no bytes for ${idleTimeout.inSeconds} s'));
    });
  }

  void _drop(String token) {
    final r = _reads.remove(token);
    r?._idle?.cancel();
  }

  /// A chunk of a ranged read (it carries a stream token). One for no read here is dropped.
  void onChunk(BlobChunkFrame c) {
    final token = c.stream;
    if (token == null) return;
    final r = _reads[token];
    if (r == null) return;
    final err = c.error;
    if (err != null) {
      _drop(token);
      r._fail(StateError('${err.code}: ${err.message}'));
      return;
    }
    if (c.offset != r._next) {
      _drop(token);
      r._fail(StateError('chunk at ${c.offset}, expected ${r._next}'));
      return;
    }
    if (!r._total.isCompleted) r._total.complete(c.total);
    final data = base64.decode(c.data);
    r._next += data.length;
    if (data.isNotEmpty && !r._bytes.isClosed) r._bytes.add(data);
    if (c.last) {
      _drop(token);
      unawaited(r._bytes.close());
    } else {
      _armIdle(r);
    }
  }

  /// The connection went down: every read in flight fails (the player asks again).
  void failAll() {
    for (final token in [..._reads.keys]) {
      final r = _reads.remove(token)!;
      r._fail(StateError('disconnected'));
    }
  }
}
