/// Serves an open widget page to its web view from a loopback HTTP server, so the page loads its
/// pictures and videos like any web page (a video seeks with Range requests) while it reaches
/// nothing else:
///
/// - it listens on 127.0.0.1 only, on a port the system picks;
/// - every page open gets an unguessable token; only `/<token>/page` and `/<token>/home/…`,
///   `/<token>/pack/…` answer, and only while that page is open;
/// - an asset is a picture or a video of the page's own character (`home:<ref>/<path>`,
///   `pack:<packId>/<path>`): a picture is fetched once through the blob cache and served from the
///   cached file; a video (unless already cached) is streamed, each byte range the player asks for
///   read from the server as it is needed ([PageAssetStream]), so it starts at once whatever its
///   size and a seek fetches only from where it lands;
///   With [proxy] (a server that serves blobs over HTTPS), a video's requests go to the server as
///   they are, Range and all, and its answer comes back as it streams; without, or when it says no,
///   the socket's ranged reads do;
/// - every answer carries the page's Content-Security-Policy ([pageCsp]), `nosniff` and no referrer.
library;

import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show toBase64Url;

import '../chat/blob_streams.dart';
import 'page_assets.dart';

/// The file behind a blob id (fetched into the cache when it is not there yet), or null.
typedef PageAssetFetch = Future<File?> Function(String blobId);

/// A ranged read of a blob: the bytes [start, end) (end clamped to its size) as they arrive.
typedef PageAssetStream = Future<BlobRangeRead> Function(String blobId, int start, int end);

/// A blob from the server over HTTP: its answer (200, 206, 304 or 416, body unread), or null to use the socket.
typedef PageAssetProxy = Future<HttpClientResponse?> Function(String blobId, {required String method, Map<String, String> headers});

/// The server's headers a proxied answer keeps.
const _proxiedHeaders = [
  HttpHeaders.contentRangeHeader,
  HttpHeaders.acceptRangesHeader,
  HttpHeaders.etagHeader,
  HttpHeaders.lastModifiedHeader,
  HttpHeaders.cacheControlHeader,
];

/// How much of a video one ranged read asks the server for; the next is asked for while this one plays.
const videoReadWindow = 2 * 1024 * 1024;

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
  PageServer({required this.fetch, this.stream, this.cached, this.proxy, Random? random}) : _random = random ?? Random.secure();

  final PageAssetFetch fetch;

  /// Streams videos; absent, they are fetched whole like pictures.
  final PageAssetStream? stream;

  /// A blob already whole in the cache (no fetching), served from disk even when it is a video.
  final File? Function(String blobId)? cached;

  /// Videos over HTTP from the server, when it can ([PageAssetProxy]); tried before [stream].
  final PageAssetProxy? proxy;

  /// Each streamed video's size, once a read has told it.
  final Map<String, int> _sizes = {};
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
      final streamer = stream;
      if (streamer != null && mime.startsWith('video/')) {
        final whole = cached?.call(blob);
        if (whole != null && await whole.exists()) return await _sendFile(req, res, whole, mime);
        if (await _proxyVideo(req, res, blob, mime)) return;
        return await _streamVideo(req, res, streamer, blob, mime);
      }
      final file = await fetch(blob);
      if (file == null || !await file.exists()) return await _fail(res, HttpStatus.notFound);
      await _sendFile(req, res, file, pageAssetMime(path)!);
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

  /// A video straight from the server's HTTP route, the player's Range passed on. False when it
  /// cannot (no proxy, an older server, offline): nothing was sent and the socket takes over.
  Future<bool> _proxyVideo(HttpRequest req, HttpResponse res, String blob, String mime) async {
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

  /// A video read from the server range by range: the range asked for (or all of it), sent as the
  /// bytes arrive, with the next window asked for while the current one is sent.
  Future<void> _streamVideo(HttpRequest req, HttpResponse res, PageAssetStream streamer, String blob, String mime) async {
    final header = req.headers.value(HttpHeaders.rangeHeader);
    final m = header == null ? null : RegExp(r'^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)').firstMatch(header);
    final from = m == null || m.group(1)!.isEmpty ? null : int.parse(m.group(1)!);
    final to = m == null || m.group(2)!.isEmpty ? null : int.parse(m.group(2)!);
    // The first window: from where the player asked, when it said; the size comes with it.
    BlobRangeRead? first;
    var size = _sizes[blob];
    if (size == null || from != null) {
      final start = from ?? 0;
      final end = to != null && to >= start ? min(to + 1, start + videoReadWindow) : start + videoReadWindow;
      try {
        first = await streamer(blob, start, end);
        size = await first.total;
      } on Object {
        return _fail(res, HttpStatus.notFound);
      }
      _sizes[blob] = size;
    }
    res.headers
      ..contentType = ContentType.parse(mime)
      ..set(HttpHeaders.acceptRangesHeader, 'bytes')
      ..set(HttpHeaders.cacheControlHeader, 'no-store');
    var start = 0;
    var end = size - 1;
    if (header != null) {
      final r = parseRange(header, size);
      if (r == null) {
        _discard(first);
        res.statusCode = HttpStatus.requestedRangeNotSatisfiable;
        res.headers.set(HttpHeaders.contentRangeHeader, 'bytes */$size');
        return res.close();
      }
      (start, end) = r;
      res.statusCode = HttpStatus.partialContent;
      res.headers.set(HttpHeaders.contentRangeHeader, 'bytes $start-$end/$size');
    }
    res.contentLength = size == 0 ? 0 : end - start + 1;
    if (req.method == 'HEAD' || size == 0) {
      _discard(first);
      return res.close();
    }
    final stop = end + 1;
    // The probe window only fits when it starts where the answer does (a suffix range does not).
    if (first != null && first.start != start) {
      _discard(first);
      first = null;
    }
    Future<BlobRangeRead>? next = first != null ? Future.value(first) : streamer(blob, start, min(start + videoReadWindow, stop));
    var at = start;
    try {
      while (next != null) {
        final read = await next;
        final readEnd = min(read.end, stop);
        next = readEnd < stop ? streamer(blob, readEnd, min(readEnd + videoReadWindow, stop)) : null;
        // A window asked for past where this response ends is cut there.
        await res.addStream(read.bytes.transform(_Take(readEnd - read.start)));
        at = readEnd;
      }
      await res.close();
    } on Object {
      // The player went away (a seek, the page closed) or the read failed: stop reading ahead.
      final pending = next;
      if (pending != null) unawaited(pending.then(_discard, onError: (Object _) {}));
      try {
        await res.close();
      } on Object {
        // Already broken.
      }
    }
    assert(at <= stop);
  }

  void _discard(BlobRangeRead? r) {
    if (r == null || r.done) return;
    unawaited(r.bytes.listen(null, onError: (Object _) {}).cancel());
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

/// At most [count] bytes of a byte stream, then done.
class _Take extends StreamTransformerBase<List<int>, List<int>> {
  _Take(this.count);
  final int count;

  @override
  Stream<List<int>> bind(Stream<List<int>> stream) {
    var left = count;
    late StreamController<List<int>> out;
    StreamSubscription<List<int>>? sub;
    out = StreamController<List<int>>(
      onListen: () {
        if (left <= 0) {
          unawaited(out.close());
          return;
        }
        sub = stream.listen(
          (data) {
            if (left <= 0) return;
            final piece = data.length <= left ? data : data.sublist(0, left);
            left -= piece.length;
            out.add(piece);
            if (left <= 0) {
              unawaited(sub?.cancel());
              unawaited(out.close());
            }
          },
          onError: out.addError,
          onDone: () {
            if (left > 0) out.addError(StateError('the read ended $left bytes short'));
            unawaited(out.close());
          },
        );
      },
      onPause: () => sub?.pause(),
      onResume: () => sub?.resume(),
      onCancel: () => sub?.cancel(),
    );
    return out.stream;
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
