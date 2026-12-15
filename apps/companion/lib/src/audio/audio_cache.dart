/// Audio files from the desktop, kept by content hash.
///
/// The desktop offers each file under a fresh blob id per call, with its SHA-256 and size. A file
/// already here (same hash) is used as it is; otherwise it is fetched from the server (`/blob`), its
/// hash checked, and moved in. The oldest files go when the cache grows past [maxBytes].
library;

import 'dart:io';

import 'package:cryptography/cryptography.dart';

import '../abilities/ability.dart';
import '../chat/blob_cache.dart';

/// A track as `audio.play` / `audio.playlist` name it.
class TrackRef {
  const TrackRef({required this.blob, required this.sha256, required this.size, this.mime});
  final String blob;

  /// Lowercase hex.
  final String sha256;
  final int size;
  final String? mime;
}

const _extensions = {
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/flac': '.flac',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
};

class AudioCache {
  AudioCache(this.dir, this.blobs, {this.maxBytes = 512 * 1024 * 1024});

  final Directory dir;
  final BlobCache blobs;
  final int maxBytes;

  File fileOf(TrackRef t) => File('${dir.path}/${t.sha256}${_extensions[t.mime] ?? ''}');

  /// The local path of [t], fetching it when needed (waiting up to [timeout]). Throws
  /// `CAPABILITY_FAILED` with `reason: 'fetch-failed'` or `'hash-mismatch'`.
  Future<String> path(TrackRef t, {Duration timeout = const Duration(seconds: 60)}) async {
    final f = fileOf(t);
    if (await f.exists() && await f.length() == t.size) {
      await f.setLastModified(DateTime.now()).catchError((Object _) {});
      return f.path;
    }
    final got = await blobs.get(t.blob, timeout: timeout);
    if (got == null) {
      throw const AbilityError(ErrorCodes.capabilityFailed, 'could not fetch the audio from the server', details: {'reason': 'fetch-failed'});
    }
    final bytes = await got.readAsBytes();
    final hash = await Sha256().hash(bytes);
    final hex = hash.bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
    if (hex != t.sha256 || bytes.length != t.size) {
      await got.delete().catchError((Object _) => got);
      throw const AbilityError(ErrorCodes.capabilityFailed, 'the audio from the server was damaged on the way', details: {'reason': 'hash-mismatch'});
    }
    await dir.create(recursive: true);
    try {
      await got.rename(f.path);
    } on FileSystemException {
      await got.copy(f.path);
      await got.delete().catchError((Object _) => got);
    }
    await _prune(keep: f.path);
    return f.path;
  }

  Future<void> _prune({required String keep}) async {
    final files = <File>[];
    await for (final e in dir.list()) {
      if (e is File) files.add(e);
    }
    var total = 0;
    final stats = <File, FileStat>{};
    for (final f in files) {
      final s = await f.stat();
      stats[f] = s;
      total += s.size;
    }
    if (total <= maxBytes) return;
    files.sort((a, b) => stats[a]!.modified.compareTo(stats[b]!.modified));
    for (final f in files) {
      if (total <= maxBytes) break;
      if (f.path == keep) continue;
      total -= stats[f]!.size;
      await f.delete().catchError((Object _) => f);
    }
  }
}
