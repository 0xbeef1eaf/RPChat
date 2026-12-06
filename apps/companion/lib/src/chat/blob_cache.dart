/// Avatars (and later other blobs) fetched with blob.request / blob.chunk, cached as files so a
/// notification can use them as its large icon.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/ids.dart';

class BlobCache extends ChangeNotifier {
  BlobCache(this.dir, {this.maxAge = const Duration(days: 1)});

  final Directory dir;

  /// Cached files older than this are fetched again (in the background) when asked for.
  final Duration maxAge;

  /// Sends a blob.request. Set by the core; returns false when offline.
  Future<bool> Function(String id, int offset)? request;

  final Map<String, List<Completer<File?>>> _waiters = {};
  final Set<String> _inFlight = {};
  final Map<String, Future<void>> _writes = {};
  final Set<Future<void>> _fetches = {};
  bool _closed = false;

  /// Stop fetching and wait for the file work already running (the app is going away, or a test
  /// is about to delete [dir]).
  Future<void> close() async {
    _closed = true;
    await Future.wait([..._fetches, ..._writes.values]);
  }

  File _file(String id) => File('${dir.path}/${fileKey(id)}');
  File _part(String id) => File('${dir.path}/${fileKey(id)}.part');

  /// The cached file, if there is one (no fetching).
  File? cached(String id) {
    final f = _file(id);
    return f.existsSync() ? f : null;
  }

  /// The file for [id]: from the cache, or fetched (waiting up to [timeout]). Null when it cannot
  /// be had in time.
  Future<File?> get(String id, {Duration timeout = const Duration(seconds: 5)}) async {
    final f = _file(id);
    if (await f.exists()) {
      final age = DateTime.now().difference(await f.lastModified());
      if (age > maxAge) unawaited(_fetch(id));
      return f;
    }
    final c = Completer<File?>();
    _waiters.putIfAbsent(id, () => []).add(c);
    unawaited(_fetch(id));
    return c.future.timeout(timeout, onTimeout: () => null);
  }

  /// Starts fetching [id] unless it is already on its way.
  Future<void> prefetch(String id) async {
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
    final send = request;
    if (send == null) return;
    await dir.create(recursive: true);
    final part = _part(id);
    final offset = await part.exists() ? await part.length() : 0;
    _inFlight.add(id);
    if (!await send(id, offset)) _inFlight.remove(id);
  }

  /// After a reconnect: ask again for what was in flight, from the bytes already here.
  Future<void> resume() async {
    final ids = [..._inFlight, ..._waiters.keys.where((k) => !_inFlight.contains(k))];
    _inFlight.clear();
    for (final id in ids) {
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
