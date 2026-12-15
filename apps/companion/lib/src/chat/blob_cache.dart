/// Every blob the phone shows or plays (avatars, attachments, pictures, audio, widget assets),
/// cached as files (a notification can use an avatar as its large icon). Each is fetched over
/// HTTPS from the server's `/blob` route ([http]); only a server without it gets a
/// `blob.request` over the socket ([request]) and answers with `blob.chunk` frames.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/ids.dart';
import '../widget_page/asset_http.dart' show AssetDownload;

class BlobCache extends ChangeNotifier {
  BlobCache(this.dir, {this.maxAge = const Duration(days: 1)});

  final Directory dir;

  /// Cached files older than this are fetched again (in the background) when asked for.
  final Duration maxAge;

  /// Fetches a blob into its `.part` file over HTTPS (after what is there). Set by the core.
  Future<AssetDownload> Function(String id, File part)? http;

  /// Sends a blob.request: for a server without the `/blob` route. Set by the core; returns false when offline.
  Future<bool> Function(String id, int offset)? request;

  final Map<String, List<Completer<File?>>> _waiters = {};
  final Set<String> _inFlight = {};
  final Map<String, Future<void>> _writes = {};
  final Set<Future<void>> _fetches = {};

  /// Fetches of an id that ended without its file (an error chunk, a dropped session), so a blob
  /// that keeps failing is not asked for again after every reconnect.
  final Map<String, int> _failures = {};
  static const _maxAttempts = 3;
  bool _closed = false;

  /// Stop fetching and wait for the file work already running (the app is going away, or a test
  /// is about to delete [dir]).
  Future<void> close() async {
    _closed = true;
    await Future.wait([..._fetches, ..._writes.values]);
  }

  File _file(String id) => File('${dir.path}/${fileKey(id)}');
  File _part(String id) => File('${dir.path}/${fileKey(id)}.part');

  /// The cached file, if there is one (no fetching). Every id is keyed by its wire id
  /// ([blobWireId]): an attachment's id may hold characters a `blob.chunk` id cannot.
  File? cached(String id) {
    final f = _file(blobWireId(id));
    return f.existsSync() ? f : null;
  }

  /// The file for [id]: from the cache, or fetched (waiting up to [timeout]). Null when it cannot
  /// be had in time.
  Future<File?> get(String blob, {Duration timeout = const Duration(seconds: 5)}) async {
    final id = blobWireId(blob);
    final f = _file(id);
    if (await f.exists()) {
      final age = DateTime.now().difference(await f.lastModified());
      if (age > maxAge) unawaited(_fetch(id));
      return f;
    }
    final c = Completer<File?>();
    _waiters.putIfAbsent(id, () => []).add(c);
    // Asked for afresh: a blob that failed before gets its attempts back.
    _failures.remove(id);
    unawaited(_fetch(id));
    return c.future.timeout(timeout, onTimeout: () {
      // Nobody waits for it any more: a reconnect does not ask for it again on this waiter's behalf.
      final ws = _waiters[id];
      ws?.remove(c);
      if (ws != null && ws.isEmpty) _waiters.remove(id);
      return null;
    });
  }

  /// Starts fetching [id] unless it is already on its way.
  Future<void> prefetch(String blob) async {
    final id = blobWireId(blob);
    if (!await _file(id).exists()) await _fetch(id);
  }

  Future<void> _fetch(String id) {
    if (_closed) return Future.value();
    final f = _fetchNow(id);
    _fetches.add(f);
    return f.whenComplete(() => _fetches.remove(f));
  }

  Future<void> _fetchNow(String id) async {
    if (_inFlight.contains(id)) return;
    final h = http;
    final send = request;
    if (h == null && send == null) return;
    await dir.create(recursive: true);
    final part = _part(id);
    _inFlight.add(id);
    if (h != null) {
      final got = await h(id, part);
      if (_closed) return;
      switch (got) {
        case AssetDownload.done:
          final f = await part.rename(_file(id).path);
          _failures.remove(id);
          _finish(id, f);
          notifyListeners();
          return;
        case AssetDownload.missing:
          await part.delete().catchError((Object _) => part);
          _finish(id, null);
          return;
        case AssetDownload.failed:
        case AssetDownload.unsupported:
          // An older server, or the HTTPS fetch broke: the socket (if up) goes on from what came;
          // offline, the next reconnect asks again (resume).
          break;
      }
    }
    if (send == null) {
      _inFlight.remove(id);
      return;
    }
    final offset = await part.exists() ? await part.length() : 0;
    if (!await send(id, offset)) _inFlight.remove(id);
  }

  /// After a reconnect: ask again, from the bytes already here, for what someone still waits for
  /// (a picture whose waiter timed out is asked for again only when it is shown again).
  Future<void> resume() async {
    final ids = [..._waiters.keys];
    _inFlight.clear();
    for (final id in ids) {
      // Each resume follows a session that ended with this blob still unfinished.
      final n = (_failures[id] ?? 0) + 1;
      _failures[id] = n;
      if (n >= _maxAttempts) {
        debugPrint('[blobs] giving up on $id after $n attempts');
        _finish(id, null);
        continue;
      }
      await _fetch(id);
    }
  }

  void onChunk(BlobChunkFrame c) {
    if (_closed) return;
    final prev = _writes[c.id] ?? Future.value();
    _writes[c.id] = prev.then((_) => _apply(c)).catchError((Object _) => _finish(c.id, null));
  }

  Future<void> _apply(BlobChunkFrame c) async {
    if (c.error != null) {
      await _part(c.id).delete().catchError((_) => _part(c.id));
      _finish(c.id, null);
      return;
    }
    await dir.create(recursive: true);
    final part = _part(c.id);
    final have = await part.exists() ? await part.length() : 0;
    if (c.offset != have) {
      // Out of step (a resend from 0, or a gap): start over from what is on disk.
      if (c.offset == 0) {
        await part.writeAsBytes(const [], flush: true);
      } else {
        _inFlight.remove(c.id);
        await _fetch(c.id);
        return;
      }
    }
    final bytes = base64.decode(c.data);
    if (c.offset + bytes.length > maxBlobBytes) throw const FormatException('blob too large');
    await part.writeAsBytes(bytes, mode: FileMode.append, flush: c.last);
    if (!c.last) return;
    final f = await part.rename(_file(c.id).path);
    _failures.remove(c.id);
    _finish(c.id, f);
    notifyListeners();
  }

  void _finish(String id, File? f) {
    _inFlight.remove(id);
    for (final w in _waiters.remove(id) ?? const <Completer<File?>>[]) {
      if (!w.isCompleted) w.complete(f);
    }
  }

  Future<void> clear() async {
    _inFlight.clear();
    for (final ws in _waiters.values) {
      for (final w in ws) {
        if (!w.isCompleted) w.complete(null);
      }
    }
    _waiters.clear();
    if (await dir.exists()) await dir.delete(recursive: true);
    notifyListeners();
  }
}
