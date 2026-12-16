/// Runs one open widget page: serves it ([PageServer]), carries messages both ways between the web
/// view and [WidgetPages], keeps the web view on the page, and follows changes (new HTML reloads
/// it; a page that goes, or whose character is switched off, ends it). The web view itself is
/// behind [WidgetPageView], so this runs in tests without one.
library;

import 'dart:async';
import 'dart:convert';

import '../abilities/widget_pages.dart';
import 'page_assets.dart';
import 'page_server.dart';

/// What [PageHost] needs of a web view.
abstract interface class WidgetPageView {
  Future<void> load(Uri url);

  /// Runs [js] in the page.
  Future<void> run(String js);
}

/// Whether the web view may go to [url]: the main frame only to the page itself, a frame inside it
/// to the page server, `about:blank`/`about:srcdoc`, `data:` or `blob:`. Never anywhere else.
bool allowPageNavigation(String url, {required Uri page, required bool mainFrame}) {
  final u = Uri.tryParse(url);
  if (u == null) return false;
  if (mainFrame) return u.removeFragment() == page.removeFragment();
  if (url == 'about:blank' || url == 'about:srcdoc') return true;
  if (u.scheme == 'data' || u.scheme == 'blob') return true;
  return u.scheme == page.scheme && u.host == page.host && u.port == page.port;
}

class PageHost {
  PageHost({required this.pages, required this.server, required this.view, required this.pageId, required this.screenWidth, this.onEnd});

  final WidgetPages pages;
  final PageServer server;
  final WidgetPageView view;
  final String pageId;

  /// The screen's width in logical px (the page's `width` scales to it).
  final double screenWidth;

  /// The page went (removed, Stop, its character switched off): the screen closes.
  final void Function()? onEnd;

  WidgetPage? _page;
  PageSession? _session;
  bool _loaded = false;
  bool _ended = false;
  final List<Object?> _queue = [];

  WidgetPage? get page => _page;
  PageSession? get session => _session;

  /// Opens the page. False when there is no such page (or it may not show).
  Future<bool> start() async {
    final p = pages.page(pageId);
    if (p == null) return false;
    pages.attach(pageId, deliver);
    // Opened by a chat button with a message (`MessageButton.open`): it goes in once the page loads.
    final opening = pages.takeOpening(pageId);
    if (opening != null) _queue.add(opening.message);
    pages.addListener(_changed);
    await _load(p);
    return true;
  }

  Future<void> _load(WidgetPage p) async {
    _page = p;
    _loaded = false;
    final old = _session;
    final viewport = viewportContent(p.width, screenWidth);
    final session = await server.open(p.characterRef, (base) => renderPageHtml(p.html, base: base, viewport: viewport));
    _session = session;
    if (old != null) await server.close(old);
    if (_ended) return;
    await view.load(session.url);
  }

  void _changed() {
    if (_ended) return;
    final p = pages.page(pageId);
    if (p == null) {
      end();
      return;
    }
    // New HTML (update/navigate): the page starts again, like on the desktop.
    if (p.rev != _page?.rev) unawaited(_load(p));
  }

  /// The web view finished loading [url]: queued messages go in now.
  Future<void> loaded(String url) async {
    final s = _session;
    if (s == null || Uri.tryParse(url)?.removeFragment() != s.url) return;
    _loaded = true;
    final queued = [..._queue];
    _queue.clear();
    for (final m in queued) {
      await _post(m);
    }
  }

  /// A message for the page (`pagePost`), its asset URLs pointed at this page's server.
  void deliver(Object? message) {
    if (_ended) return;
    if (!_loaded) {
      _queue.add(message);
      return;
    }
    unawaited(_post(message));
  }

  Future<void> _post(Object? message) async {
    final s = _session;
    if (s == null) return;
    final text = jsonEncode(localizeMessage(message, s.base));
    await view.run('window.__rpchatDeliver && window.__rpchatDeliver(${jsonEncode(text)});');
  }

  /// What the page's bridge posted (JSON text): to the server.
  Future<bool> fromPage(String text) async {
    if (_ended || utf8.encode(text).length > pageMessageMax) return false;
    Object? message;
    try {
      message = jsonDecode(text);
    } on FormatException {
      return false;
    }
    return pages.send(pageId, message);
  }

  bool allowNavigation(String url, {required bool mainFrame}) {
    final s = _session;
    return s != null && allowPageNavigation(url, page: s.url, mainFrame: mainFrame);
  }

  /// The page closes: no more messages, its URLs stop answering.
  Future<void> end() async {
    if (_ended) return;
    _ended = true;
    pages.removeListener(_changed);
    pages.detach(pageId);
    _queue.clear();
    final s = _session;
    _session = null;
    onEnd?.call();
    if (s != null) await server.close(s);
  }
}
