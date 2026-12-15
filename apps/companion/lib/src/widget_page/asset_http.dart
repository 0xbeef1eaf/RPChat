/// Blobs straight from the server over HTTPS (`GET /blob/<wire id>`, the device's bearer token):
/// the phone's one way to load pictures, avatars, audio, attachments and pack and home media.
/// It goes the socket's way (the app's tailnet tunnel when it uses one) and pins the same TLS
/// certificate.
///
/// - [open] passes a web view's Range, If-Range and If-None-Match on and hands back the answer
///   unread, for the widget page server to stream;
/// - [download] fetches a whole blob into a file for the blob cache, picking up where an earlier
///   try stopped (`Range: bytes=<have>-`).
///
/// A server without the route (its plain "rpchat server" 404, or a 401) is not asked again on that
/// address: the caller falls back to the socket's `blob.request`, which only such a server needs.
library;

import 'dart:async';
import 'dart:io';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show blobWireId, maxBlobBytes;

import '../protocol/transport.dart' show sha256Hex;

/// Where and how to reach the server right now: the socket's https base, the token, the pin.
class AssetHttpTarget {
  const AssetHttpTarget({required this.base, required this.token, this.tlsFingerprint});

  /// `https://host:port` of the live socket (the tunnel's local address when it goes through one).
  final Uri base;
  final String token;
  final String? tlsFingerprint;
}

/// How a [AssetHttp.download] ended.
enum AssetDownload {
  /// The whole blob is in the file.
  done,

  /// The server has no such blob.
  missing,

  /// The server has no `/blob` route (an older one): use the socket.
  unsupported,

  /// Offline, cut off or refused: try again later (what came is kept for the next try).
  failed,
}

/// Request headers passed through from a web view.
const _passHeaders = [HttpHeaders.rangeHeader, HttpHeaders.ifRangeHeader, HttpHeaders.ifNoneMatchHeader];

class AssetHttp {
  AssetHttp({required this.target, this.timeout = const Duration(seconds: 10)});

  /// The current target; null while offline or unpaired.
  final AssetHttpTarget? Function() target;
  final Duration timeout;

  HttpClient? _client;
  String? _clientPin;

  /// Bases that answered that they have no such route (an older server).
  final Set<String> _unsupported = {};

  HttpClient _clientFor(String? pin) {
    final c = _client;
    if (c != null && _clientPin == pin) return c;
    c?.close(force: true);
    final expected = pin?.toLowerCase();
    final next = HttpClient()
      ..connectionTimeout = timeout
      ..autoUncompress = false
      ..idleTimeout = const Duration(seconds: 30);
    if (expected != null && expected.isNotEmpty) {
      next.badCertificateCallback = (X509Certificate cert, String host, int port) => sha256Hex(cert.der) == expected;
    }
    _client = next;
    _clientPin = pin;
    return next;
  }

  /// Asks for [blobId]: the answer (200, 206, 304 or 416, body unread), or why not.
  Future<(HttpClientResponse?, AssetDownload?)> _send(String blobId, String method, Map<String, String> headers) async {
    final t = target();
    if (t == null) return (null, AssetDownload.failed);
    final key = t.base.toString();
    if (_unsupported.contains(key)) return (null, AssetDownload.unsupported);
    final url = t.base.replace(path: '/blob/${Uri.encodeComponent(blobWireId(blobId))}');
    try {
      final req = await _clientFor(t.tlsFingerprint).openUrl(method, url).timeout(timeout);
      req.followRedirects = false;
      req.headers.set(HttpHeaders.authorizationHeader, 'Bearer ${t.token}');
      for (final h in _passHeaders) {
        final v = headers[h];
        if (v != null) req.headers.set(h, v);
      }
      final res = await req.close().timeout(timeout);
      final status = res.statusCode;
      if (status == HttpStatus.ok || status == HttpStatus.partialContent || status == HttpStatus.notModified || status == HttpStatus.requestedRangeNotSatisfiable) {
        return (res, null);
      }
      if (status == HttpStatus.unauthorized) {
        await res.drain<void>().catchError((Object _) {});
        _unsupported.add(key);
        return (null, AssetDownload.unsupported);
      }
      if (status == HttpStatus.notFound) {
        // The route's own 404 ("Not found") is a missing blob; an older server answers "rpchat server".
        final body = await res.fold<List<int>>([], (a, b) => a..addAll(b)).catchError((Object _) => <int>[]);
        if (String.fromCharCodes(body).startsWith('rpchat server')) {
          _unsupported.add(key);
          return (null, AssetDownload.unsupported);
        }
        return (null, AssetDownload.missing);
      }
      await res.drain<void>().catchError((Object _) {});
      return (null, AssetDownload.failed);
    } on Object {
      return (null, AssetDownload.failed);
    }
  }

  /// The server's answer for [blobId] with a web view's [headers] (body unread), or null when it
  /// cannot answer (the caller fetches the blob another way).
  Future<HttpClientResponse?> open(String blobId, {required String method, Map<String, String> headers = const {}}) async {
    final (res, _) = await _send(blobId, method, headers);
    return res;
  }

  /// Fetches the whole of [blobId] into [part], after what [part] already holds.
  Future<AssetDownload> download(String blobId, File part) async {
    final have = await part.exists() ? await part.length() : 0;
    final (res, miss) = await _send(blobId, 'GET', have > 0 ? {HttpHeaders.rangeHeader: 'bytes=$have-'} : const {});
    if (res == null) return miss ?? AssetDownload.failed;
    final resumed = res.statusCode == HttpStatus.partialContent;
    if (res.statusCode == HttpStatus.requestedRangeNotSatisfiable || (resumed && !(res.headers.value(HttpHeaders.contentRangeHeader) ?? '').startsWith('bytes $have-'))) {
      // What is here does not fit what the server has: start over next time.
      await res.drain<void>().catchError((Object _) {});
      await part.delete().catchError((Object _) => part);
      return AssetDownload.failed;
    }
    if (res.statusCode != HttpStatus.ok && !resumed) {
      await res.drain<void>().catchError((Object _) {});
      return AssetDownload.failed;
    }
    final from = resumed ? have : 0;
    if (res.contentLength >= 0 && from + res.contentLength > maxBlobBytes) {
      await res.drain<void>().catchError((Object _) {});
      return AssetDownload.failed;
    }
    final sink = part.openWrite(mode: resumed ? FileMode.append : FileMode.write);
    try {
      var written = from;
      await sink.addStream(
        res.map((chunk) {
          written += chunk.length;
          if (written > maxBlobBytes) throw const FileSystemException('blob too large');
          return chunk;
        }),
      );
      await sink.flush();
      await sink.close();
      if (res.contentLength >= 0 && written != from + res.contentLength) return AssetDownload.failed;
      return AssetDownload.done;
    } on Object {
      await sink.close().catchError((Object _) {});
      return AssetDownload.failed;
    }
  }

  void close() {
    _client?.close(force: true);
    _client = null;
  }
}
