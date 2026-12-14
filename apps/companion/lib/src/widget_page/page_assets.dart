/// The pure parts of a widget page on the phone: its client-neutral asset URLs, the blob each
/// names, and the HTML as the web view gets it (asset URLs pointed at the page server, the bridge
/// script and the viewport put in).
///
/// The server sends a page's HTML and messages with every picture and video as
/// `rpchat-asset://home/<path>` (a file in the character's own home) or `rpchat-asset://pack/<path>`
/// (a file of the character's pack, from its root), each path segment percent-encoded. The phone
/// fetches the file by the blob id the server already serves (`home:<ref>/<path>`,
/// `pack:<packId>/<path>`), and only for the page's own character: a page cannot name another's.
library;

import 'dart:convert';

const neutralAssetPrefix = 'rpchat-asset://';

/// One neutral URL: its source (`home` or `pack`) and its encoded path.
final _neutralUrl = RegExp('rpchat-asset://(home|pack)/([^\\s"\'<>()\\\\`#?]+)');

/// What a page may load: pictures and videos, by extension (as the desktop and the server check).
const _assetMimes = {
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'gif': 'image/gif',
  'webp': 'image/webp',
  'avif': 'image/avif',
  'bmp': 'image/bmp',
  'svg': 'image/svg+xml',
  'mp4': 'video/mp4',
  'm4v': 'video/mp4',
  'webm': 'video/webm',
  'mov': 'video/quicktime',
  'ogv': 'video/ogg',
};

/// The MIME type of a page asset, or null when it is not a picture or a video.
String? pageAssetMime(String path) {
  final dot = path.lastIndexOf('.');
  if (dot < 0 || dot == path.length - 1) return null;
  return _assetMimes[path.substring(dot + 1).toLowerCase()];
}

/// The decoded relative path of an asset from its encoded URL path (`images/a%20b.png`), or null
/// when it is not a safe relative path (empty, `.`/`..`, a backslash or NUL) or not a picture or video.
String? decodeAssetPath(String encoded) {
  final segments = <String>[];
  for (final raw in encoded.split('/')) {
    String s;
    try {
      s = Uri.decodeComponent(raw);
    } on Object {
      return null;
    }
    if (s.isEmpty || s == '.' || s == '..' || s.contains('/') || s.contains('\\') || s.contains('\u0000')) return null;
    segments.add(s);
  }
  if (segments.isEmpty) return null;
  final path = segments.join('/');
  return pageAssetMime(path) == null ? null : path;
}

/// The blob id of an asset of [characterRef] (`<packId>/<characterId>`), or null when [source] is not
/// `home` or `pack` or the ref has no pack. Home ids carry the ref encoded, as the server's attachments do.
String? pageAssetBlobId(String characterRef, String source, String path) {
  final slash = characterRef.indexOf('/');
  if (slash <= 0) return null;
  return switch (source) {
    'home' => 'home:${Uri.encodeComponent(characterRef)}/$path',
    'pack' => 'pack:${characterRef.substring(0, slash)}/$path',
    _ => null,
  };
}

/// The blob ids of every asset a page's HTML names (each once), for fetching ahead; with
/// [picturesOnly], its pictures only (videos stream when played).
List<String> pageAssetBlobIds(String html, String characterRef, {bool picturesOnly = false}) {
  final out = <String>{};
  for (final m in _neutralUrl.allMatches(html)) {
    final path = decodeAssetPath(m.group(2)!);
    if (picturesOnly && path != null && !pageAssetMime(path)!.startsWith('image/')) continue;
    final id = path == null ? null : pageAssetBlobId(characterRef, m.group(1)!, path);
    if (id != null) out.add(id);
  }
  return [...out];
}

/// Every neutral asset URL in [text] pointed at [base] (the page server's `http://127.0.0.1:<port>/<token>/`).
String localizeAssetUrls(String text, String base) => text.contains(neutralAssetPrefix) ? text.replaceAll(neutralAssetPrefix, base) : text;

/// Every string in a JSON value (keys left alone) with its asset URLs pointed at [base].
Object? localizeMessage(Object? message, String base) => switch (message) {
      String s => localizeAssetUrls(s, base),
      List l => [for (final v in l) localizeMessage(v, base)],
      Map m => {for (final e in m.entries) e.key: localizeMessage(e.value, base)},
      _ => message,
    };

/// The name of the JavaScript channel the bridge posts through.
const bridgeChannel = 'RPChatWidgetBridge';

/// The page's side of the bridge, run before the page's own scripts:
///
/// - `parent.postMessage(msg, "*")` (the desktop page API) checks `msg` is plain JSON of at most
///   [maxBytes] and hands it to the app;
/// - `window.__rpchatDeliver(json)` (the app) raises a `message` event on `window` with the data;
/// - WebRTC goes (a way out to the network no Content-Security-Policy covers).
String bridgeScript({int maxBytes = 16 * 1024}) => '''
(function () {
  'use strict';
  var ch = window.$bridgeChannel;
  var MAX = $maxBytes;
  function post(msg) {
    var text;
    try {
      text = JSON.stringify(msg, function (k, v) {
        if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') throw new Error('unsupported value');
        if (typeof v === 'number' && !isFinite(v)) throw new Error('non-finite number');
        return v;
      });
    } catch (e) { console.warn('widget message dropped: ' + e.message); return; }
    if (text === undefined) { console.warn('widget message dropped: undefined message'); return; }
    if (new TextEncoder().encode(text).length > MAX) { console.warn('widget message dropped: message too large'); return; }
    if (ch) ch.postMessage(text);
  }
  var shim = { postMessage: function (msg) { post(msg); } };
  try { Object.defineProperty(window, 'parent', { configurable: false, enumerable: true, get: function () { return shim; } }); } catch (e) {}
  if (window.parent !== shim) {
    // The page is its own parent: its postMessage is the way out.
    window.postMessage = function (msg) { post(msg); };
  }
  Object.defineProperty(window, '__rpchatDeliver', { value: function (text) {
    var data;
    try { data = JSON.parse(text); } catch (e) { return; }
    window.dispatchEvent(new MessageEvent('message', { data: data, origin: 'null' }));
  } });
  ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate'].forEach(function (k) {
    try { Object.defineProperty(window, k, { value: undefined, configurable: false, writable: false }); } catch (e) {}
  });
})();
''';

final _head = RegExp(r'<head(?:\s[^>]*)?>', caseSensitive: false);
final _doctype = RegExp(r'^\s*<!doctype[^>]*>', caseSensitive: false);

/// The viewport for a page laid out [width] CSS px wide on a screen [screenWidth] logical px wide
/// (null [width]: the screen's own width).
String viewportContent(int? width, double screenWidth) {
  if (width == null || screenWidth <= 0) return 'width=device-width, initial-scale=1';
  final scale = (screenWidth / width).clamp(0.1, 10.0);
  return 'width=$width, initial-scale=${scale.toStringAsFixed(4)}';
}

/// The page's HTML as the web view gets it: asset URLs at [base], and the viewport and the bridge
/// at the start of the head (before any script of the page; a viewport of the page's own wins).
String renderPageHtml(String html, {required String base, required String viewport}) {
  final inject = '<meta charset="utf-8"><meta name="viewport" content="${const HtmlEscape(HtmlEscapeMode.attribute).convert(viewport)}"><script>${bridgeScript()}</script>';
  final body = localizeAssetUrls(html, base);
  final head = _head.firstMatch(body);
  if (head != null) return body.replaceRange(head.end, head.end, inject);
  final doctype = _doctype.firstMatch(body);
  if (doctype != null) return body.replaceRange(doctype.end, doctype.end, inject);
  return '$inject$body';
}

/// The Content-Security-Policy every page is served with (a header the page cannot loosen): its
/// own scripts and styles, the page server's files, `data:` and `blob:`, and nothing from the network.
const pageCsp = "default-src 'none'; "
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data:; "
    "style-src 'self' 'unsafe-inline' blob: data:; "
    "img-src 'self' blob: data:; "
    "media-src 'self' blob: data:; "
    "font-src 'self' blob: data:; "
    "connect-src 'self' blob: data:; "
    "worker-src 'self' blob: data:; "
    "frame-src 'self' blob: data:; "
    "child-src 'self' blob: data:; "
    "object-src 'none'; base-uri 'none'; form-action 'none'; manifest-src 'none'";
