/// A blob straight from the server over HTTPS (`GET /blob/<wire id>`, the device's bearer token),
/// with the player's own Range headers: a video plays and seeks at the network's speed instead of
/// in base64 socket frames. It goes the socket's way (the app's tailnet tunnel when it uses one)
/// and pins the same TLS certificate.
///
/// A server without the route (404 for the route itself, 401, or no answer) gets null, and the
/// caller falls back to the socket ([BlobStreams]); after a 404 or 401 the route is not tried again
/// on that address.
library;

import 'dart:async';
import 'dart:io';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show blobWireId;

import '../protocol/transport.dart' show sha256Hex;

/// Where and how to reach the server right now: the socket's https base, the token, the pin.
class AssetHttpTarget {
  const AssetHttpTarget({required this.base, required this.token, this.tlsFingerprint});

  /// `https://host:port` of the live socket (the tunnel's local address when it goes through one).
  final Uri base;
  final String token;
  final String? tlsFingerprint;
}

/// Request headers passed through from the player.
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

  /// The server's answer for [blobId] (status 200, 206, 304 or 416, body unread), or null to use the socket instead.
  Future<HttpClientResponse?> open(String blobId, {required String method, Map<String, String> headers = const {}}) async {
    final t = target();
    if (t == null) return null;
    final key = t.base.toString();
    if (_unsupported.contains(key)) return null;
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
        return res;
      }
      // An older server (no route: a plain-text 404 "rpchat server") or a token it does not take.
      if (status == HttpStatus.unauthorized || (status == HttpStatus.notFound && res.headers.contentType?.mimeType == 'text/plain')) {
        final body = await res.fold<List<int>>([], (a, b) => a..addAll(b)).catchError((Object _) => <int>[]);
        if (status == HttpStatus.unauthorized || String.fromCharCodes(body).startsWith('rpchat server')) _unsupported.add(key);
        return null;
      }
      await res.drain<void>().catchError((Object _) {});
      return null;
    } on Object {
      return null;
    }
  }

  void close() {
    _client?.close(force: true);
    _client = null;
  }
}
