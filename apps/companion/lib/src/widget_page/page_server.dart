/// Serves an open widget page to its web view from a loopback HTTP server, so the page loads its
/// pictures, videos and sounds like any web page (a video seeks with Range requests) while it
/// reaches nothing else:
///
/// - it listens on 127.0.0.1 only, on a port the system picks;
/// - every page open gets an unguessable token; only `/<token>/page` and `/<token>/home/…`,
///   `/<token>/pack/…` answer, and only while that page is open;
/// - an asset is a file of the page's own character (`home:<ref>/<path>`, `pack:<packId>/<path>`).
///   One already whole in the blob cache is served from disk; any other goes to the server's
///   `/blob` route over HTTPS ([proxy]) with the web view's Range, If-Range and If-None-Match, and
///   its answer streams back as it comes (a video starts at once whatever its size, and a seek
///   fetches only from where it lands). Only a server without that route has it fetched whole
///   into the blob cache first ([fetch]);
/// - every answer carries the page's Content-Security-Policy ([pageCsp]), `nosniff` and no referrer.
library;

import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show toBase64Url;

import 'page_assets.dart';

/// The file behind a blob id (fetched into the cache when it is not there yet), or null.
typedef PageAssetFetch = Future<File?> Function(String blobId);

/// A blob from the server over HTTP: its answer (200, 206, 304 or 416, body unread), or null when the server cannot.
typedef PageAssetProxy = Future<HttpClientResponse?> Function(String blobId, {required String method, Map<String, String> headers});

/// The server's headers a proxied answer keeps.
const _proxiedHeaders = [
  HttpHeaders.contentRangeHeader,
  HttpHeaders.acceptRangesHeader,
  HttpHeaders.etagHeader,
  HttpHeaders.lastModifiedHeader,
  HttpHeaders.cacheControlHeader,
];

/// One open page: [url] is what the web view loads, [base] what its asset URLs start with.
class PageSession {
  PageSession._(this.token, this.characterRef, this.html, this.origin);

  final String token;
  final String characterRef;

  /// The rendered HTML ([renderPageHtml]).
  final String html;
  final String origin;

  String get base => '$origin/$token/';
  Uri get url => Uri.parse('$origin/$token/page');
}

class PageServer {
  PageServer({required this.fetch, this.cached, this.proxy, Random? random}) : _random = random ?? Random.secure();

  /// The whole file, fetched into the blob cache: only for a server without the `/blob` route.
  final PageAssetFetch fetch;

  /// A blob already whole in the cache (no fetching), served from disk.
  final File? Function(String blobId)? cached;

  /// Assets over HTTP from the server ([PageAssetProxy]).
  final PageAssetProxy? proxy;
  final Random _random;
  HttpServer? _server;
  Future<HttpServer>? _starting;
  final Map<String, PageSession> _sessions = {};

  /// The port, once listening.
  int? get port => _server?.port;

  Future<HttpServer> _ensure() async {
    final s = _server;
    if (s != null) return s;
    return _starting ??= () async {
      final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.autoCompress = false;
      server.serverHeader = null;
      server.listen((r) => unawaited(_handle(r)), onError: (Object _) {});
      _server = server;
      _starting = null;
      return server;
    }();
  }

  /// Opens a page of [characterRef]: [render] gets the session's asset base and returns the HTML.
  Future<PageSession> open(String characterRef, String Function(String base) render) async {
    final server = await _ensure();
    final token = toBase64Url(List<int>.generate(24, (_) => _random.nextInt(256)));
    final origin = 'http://127.0.0.1:${server.port}';
    final session = PageSession._(token, characterRef, render('$origin/$token/'), origin);
    _sessions[token] = session;
    return session;
  }

  /// The page closed: its URLs answer no more, and the server stops when no page is open.
  Future<void> close(PageSession session) async {
    _sessions.remove(session.token);
    if (_sessions.isEmpty) await stop();
  }

  Future<void> stop() async {
    _sessions.clear();
    final s = _server;
    _server = null;
    await s?.close(force: true);
  }

  Future<void> _handle(HttpRequest req) async {
    final res = req.response;
    try {
      res.headers
        ..set('Content-Security-Policy', pageCsp)
        ..set('X-Content-Type-Options', 'nosniff')
        ..set('Referrer-Policy', 'no-referrer')
        ..set('Cross-Origin-Resource-Policy', 'same-origin');
      // Only the address the web view uses (no other name pointed at this port).
      final host = req.headers.value(HttpHeaders.hostHeader);
      if (host != '127.0.0.1:${_server?.port}' || (req.method != 'GET' && req.method != 'HEAD')) {
        return await _fail(res, HttpStatus.forbidden);
      }
      final segs = req.uri.pathSegments;
      final session = segs.isEmpty ? null : _sessions[segs.first];
      if (session == null || segs.length < 2) return await _fail(res, HttpStatus.notFound);
      if (segs.length == 2 && segs[1] == 'page') {
        res.headers
          ..contentType = ContentType.html
          ..set(HttpHeaders.cacheControlHeader, 'no-store');
        if (req.method == 'GET') res.write(session.html);
        return await res.close();
      }
      final source = segs[1];
      // Raw (still-encoded) path after `/<token>/<source>/`, decoded and checked segment by segment.
      final raw = req.uri.path.split('/').skip(3).join('/');
      final path = decodeAssetPath(raw);
      final blob = path == null ? null : pageAssetBlobId(session.characterRef, source, path);
      if (path == null || blob == null) return await _fail(res, HttpStatus.notFound);
      final mime = pageAssetMime(path)!;
      final whole = cached?.call(blob);
      if (whole != null && await whole.exists()) return await _sendFile(req, res, whole, mime);
      if (await _proxy(req, res, blob, mime)) return;
      final file = await fetch(blob);
      if (file == null || !await file.exists()) return await _fail(res, HttpStatus.notFound);
      await _sendFile(req, res, file, mime);
    } on Object {
      try {
        await _fail(res, HttpStatus.internalServerError);
      } on Object {
        // The web view went away.
      }
    }
  }

  Future<void> _fail(HttpResponse res, int status) async {
    res.statusCode = status;
    await res.close();
  }

  /// An asset straight from the server's HTTP route, the web view's Range passed on. False when it
  /// cannot (no proxy, an older server, offline): nothing was sent and [fetch] takes over.
  Future<bool> _proxy(HttpRequest req, HttpResponse res, String blob, String mime) async {
    final p = proxy;
    if (p == null) return false;
    final headers = <String, String>{
      for (final h in const [HttpHeaders.rangeHeader, HttpHeaders.ifRangeHeader, HttpHeaders.ifNoneMatchHeader])
        if (req.headers.value(h) case final String v) h: v,
    };
    final up = await p(blob, method: req.method, headers: headers);
    if (up == null) return false;
    res.statusCode = up.statusCode;
    res.headers.contentType = ContentType.parse(mime);
    for (final h in _proxiedHeaders) {
      final v = up.headers.value(h);
      if (v != null) res.headers.set(h, v);
    }
    if (up.contentLength >= 0) res.contentLength = up.contentLength;
    try {
      if (req.method == 'HEAD') {
        await up.drain<void>();
      } else {
        await res.addStream(up);
      }
      await res.close();
    } on Object {
      // The player went away (a seek, the page closed): stop the download.
      unawaited(up.drain<void>().catchError((Object _) {}));
      try {
        await res.close();
      } on Object {
        // Already broken.
      }
    }
    return true;
  }

  /// The file, whole or the one byte range asked for (`Range: bytes=a-b`, `a-`, `-n`).
  Future<void> _sendFile(HttpRequest req, HttpResponse res, File file, String mime) async {
    final length = await file.length();
    res.headers
      ..contentType = ContentType.parse(mime)
      ..set(HttpHeaders.acceptRangesHeader, 'bytes')
      ..set(HttpHeaders.cacheControlHeader, 'private, max-age=3600');
    var start = 0;
    var end = length - 1;
    final range = req.headers.value(HttpHeaders.rangeHeader);
    if (range != null) {
      final r = parseRange(range, length);
      if (r == null) {
        res.statusCode = HttpStatus.requestedRangeNotSatisfiable;
        res.headers.set(HttpHeaders.contentRangeHeader, 'bytes */$length');
        return res.close();
      }
      (start, end) = r;
      res.statusCode = HttpStatus.partialContent;
      res.headers.set(HttpHeaders.contentRangeHeader, 'bytes $start-$end/$length');
    }
    res.contentLength = length == 0 ? 0 : end - start + 1;
    if (req.method == 'HEAD' || length == 0) return res.close();
    await res.addStream(file.openRead(start, end + 1));
    await res.close();
  }
}

/// One byte range of a resource [length] bytes long, inclusive, or null when it cannot be served
/// (several ranges are answered with the first).
(int, int)? parseRange(String header, int length) {
  final m = RegExp(r'^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)').firstMatch(header);
  if (m == null || length == 0) return null;
  final a = m.group(1)!;
  final b = m.group(2)!;
  if (a.isEmpty && b.isEmpty) return null;
  if (a.isEmpty) {
    final n = int.parse(b);
    if (n == 0) return null;
    return (max(0, length - n), length - 1);
  }
  final start = int.parse(a);
  if (start >= length) return null;
  final end = b.isEmpty ? length - 1 : min(int.parse(b), length - 1);
  if (end < start) return null;
  return (start, end);
}
