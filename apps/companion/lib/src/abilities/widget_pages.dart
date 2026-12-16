/// Pack widget pages (`sdk.widgets.show({ html, phone: { page } })`): the widget's HTML page itself,
/// which the app shows full screen in a sandboxed web view ([WidgetPageScreen]). The server keeps
/// every page and pushes each change with the `widget` ability's page methods; this side keeps what
/// it got, so a page opens while the server or the desktop is away.
///
/// - `pageSet { characterRef, id, key, rev, who?, title?, html, width? }` adds or replaces the page
///   of widget `id` (the same `pw:` id as its card). Its pictures and videos are fetched ahead.
/// - `pageRemove { id }` takes one away (`packRemove` takes the card's page with it).
/// - `pageRetain { keep: [{ id, rev }] }` (each connection) drops what is not named and answers
///   `{ have }`: the ids already here at that rev.
/// - `pagePost { id, message }` hands a message to the page while it is open (`{ open: true }`);
///   a closed page drops it (`{ open: false }`): a page asks for its data when it loads.
///
/// What the page posts ([send]) goes to the server as `widget-page-message { id, message }`.
/// Stop and panic hide clear every page (what they cleared stays cleared at its rev, like the
/// cards), and an open page closes. A character whose "Home screen widget" switch is off has its
/// pages hidden: not listed, not opened, no messages either way.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show EventData, WidgetPageMessageEventData;

import '../store/store.dart';
import '../widget_page/page_assets.dart';
import 'args.dart';

const _doc = 'phone-widget-pages';

/// The widget ability's page methods (letters and digits only, like every call method).
const pageMethods = {'pageSet', 'pageRemove', 'pageRetain', 'pagePost'};

/// A page's HTML, like a desktop widget's.
const pageHtmlMax = 256 * 1024;

/// A message to or from a page, as UTF-8 JSON (a desktop widget's limit).
const pageMessageMax = 16 * 1024;
const pageWidthMin = 240;
const pageWidthMax = 2400;

/// One page as the phone keeps it. [html] carries client-neutral asset URLs (`rpchat-asset://…`).
class WidgetPage {
  const WidgetPage({
    required this.characterRef,
    required this.id,
    required this.key,
    required this.rev,
    required this.setAt,
    required this.html,
    this.who,
    this.title,
    this.width,
  });

  final String characterRef;

  /// The server's id for the widget (`pw:…`).
  final String id;

  /// The pack's own id for the widget.
  final String key;
  final int rev;
  final int setAt;
  final String html;

  /// The character's name.
  final String? who;
  final String? title;

  /// The CSS width to lay the page out at; null: the phone's width.
  final int? width;

  /// What the header and the list call it.
  String get label => title ?? key;

  Map<String, Object?> toJson() => {
        'characterRef': characterRef,
        'id': id,
        'key': key,
        'rev': rev,
        'setAt': setAt,
        'html': html,
        if (who != null) 'who': who,
        if (title != null) 'title': title,
        if (width != null) 'width': width,
      };

  static WidgetPage? fromJson(Object? j) {
    if (j is! Map) return null;
    final ref = j['characterRef'];
    final id = j['id'];
    final key = j['key'];
    final rev = j['rev'];
    final setAt = j['setAt'];
    final html = j['html'];
    if (ref is! String || id is! String || key is! String || rev is! int || setAt is! int || html is! String) return null;
    return WidgetPage(
      characterRef: ref,
      id: id,
      key: key,
      rev: rev,
      setAt: setAt,
      html: html,
      who: j['who'] is String ? j['who'] as String : null,
      title: j['title'] is String ? j['title'] as String : null,
      width: j['width'] is int ? j['width'] as int : null,
    );
  }
}

/// A `pageSet`'s page, checked against the limits.
WidgetPage parseWidgetPage(Map<String, Object?> args, {required int setAt}) {
  final ref = stringArg(args, 'characterRef', max: 300);
  if (ref == null || ref.isEmpty || !ref.contains('/')) invalid('characterRef is required');
  final id = stringArg(args, 'id', max: 128);
  if (id == null || id.isEmpty) invalid('id is required');
  final key = stringArg(args, 'key', max: 128);
  if (key == null || key.isEmpty) invalid('key is required');
  final rev = intArg(args, 'rev', min: 0) ?? invalid('rev is required');
  final html = args['html'];
  if (html is! String || html.isEmpty) invalid('html is required');
  if (html.length > pageHtmlMax) invalid('html must be at most $pageHtmlMax characters');
  String? text(String? s) => s == null || s.isEmpty ? null : s;
  return WidgetPage(
    characterRef: ref,
    id: id,
    key: key,
    rev: rev,
    setAt: setAt,
    html: html,
    who: text(stringArg(args, 'who', max: 100)),
    title: text(stringArg(args, 'title', max: 120)),
    width: intArg(args, 'width', min: pageWidthMin, max: pageWidthMax),
  );
}

/// A page message as JSON text, or null when it is not plain JSON or is too big.
String? encodePageMessage(Object? message) {
  String text;
  try {
    text = jsonEncode(message);
  } on Object {
    return null;
  }
  return utf8.encode(text).length > pageMessageMax ? null : text;
}

/// The page on screen: messages for it go to [deliver].
typedef OpenPage = ({String id, void Function(Object? message) deliver});

class WidgetPages extends ChangeNotifier {
  WidgetPages({
    required this.docs,
    required this.allowed,
    required this.sendEvent,
    required this.now,
    this.prefetch,
  });

  final DocStore docs;

  /// Whether a character may use the home screen widget now (its per-character switch).
  final bool Function(String characterRef) allowed;
  final Future<void> Function(EventData data, {String? id}) sendEvent;
  final int Function() now;

  /// Fetches a page's asset into the cache ahead of time (the blob id of one `rpchat-asset://` URL).
  final Future<void> Function(String blobId)? prefetch;

  final Map<String, WidgetPage> _pages = {};

  /// Cleared by Stop or panic hide: id → the rev that was cleared.
  final Map<String, int> _hidden = {};
  OpenPage? _open;

  /// A page to open as soon as the UI can (a tap on its home-screen widget); the UI clears it.
  final openRequest = ValueNotifier<String?>(null);

  /// Every page kept here, oldest first.
  List<WidgetPage> get all => [..._pages.values]..sort((a, b) => a.setAt.compareTo(b.setAt));

  /// The pages that may show: their character may use the widget.
  List<WidgetPage> get visible => [for (final p in all) if (allowed(p.characterRef)) p];

  /// The page with [id], if it may show.
  WidgetPage? page(String id) {
    final p = _pages[id];
    return p != null && allowed(p.characterRef) ? p : null;
  }

  /// The id of the page on screen.
  String? get openId => _open?.id;

  Future<void> load() async {
    final j = await docs.read(_doc);
    if (j is! Map) return;
    for (final p in (j['pages'] is List ? j['pages'] as List : const []).map(WidgetPage.fromJson).whereType<WidgetPage>()) {
      _pages[p.id] = p;
    }
    final hidden = j['hidden'];
    if (hidden is Map) {
      for (final e in hidden.entries) {
        if (e.key is String && e.value is int) _hidden[e.key as String] = e.value as int;
      }
    }
    notifyListeners();
  }

  Future<void> _save() => docs.write(_doc, {
        'pages': [for (final p in all) p.toJson()],
        'hidden': _hidden,
      });

  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'pageSet':
        return _set(args);
      case 'pageRemove':
        final id = stringArg(args, 'id', max: 128) ?? invalid('id is required');
        return {'removed': await remove(id)};
      case 'pageRetain':
        return _retain(args);
      case 'pagePost':
        return _post(args);
      default:
        unknownMethod('widget', method);
    }
  }

  Future<Map<String, Object?>> _set(Map<String, Object?> args) async {
    final id = stringArg(args, 'id', max: 128) ?? invalid('id is required');
    final rev = intArg(args, 'rev', min: 0) ?? invalid('rev is required');
    final old = _pages[id];
    // Stale (a resend crossing a newer one), or what Stop cleared coming back with the same version.
    if ((old != null && old.rev >= rev) || (_hidden[id] != null && _hidden[id]! >= rev)) return {'kept': true};
    final p = parseWidgetPage(args, setAt: old?.setAt ?? now());
    _hidden.remove(id);
    _pages[id] = p;
    await _save();
    notifyListeners();
    _prefetch(p);
    return {'kept': true};
  }

  /// Fetch the page's pictures now, so it opens with them while the server is away. Videos are
  /// not fetched ahead: they stream from the server when the page plays them, at any size.
  void _prefetch(WidgetPage p) {
    final fetch = prefetch;
    if (fetch == null) return;
    for (final blob in pageAssetBlobIds(p.html, p.characterRef, picturesOnly: true)) {
      unawaited(fetch(blob).catchError((Object _) {}));
    }
  }

  /// Takes one page away. Resolves whether there was one.
  Future<bool> remove(String id) async {
    final gone = _pages.remove(id);
    if (gone == null) return false;
    await _save();
    notifyListeners();
    return true;
  }

  Future<Map<String, Object?>> _retain(Map<String, Object?> args) async {
    final keep = <String, int>{};
    final raw = args['keep'];
    if (raw is! List) invalid('keep must be a list of { id, rev }');
    for (final k in raw) {
      if (k is Map && k['id'] is String && k['rev'] is int) keep[k['id'] as String] = k['rev'] as int;
    }
    final gone = [for (final id in _pages.keys) if (!keep.containsKey(id)) id];
    for (final id in gone) {
      _pages.remove(id);
    }
    _hidden.removeWhere((id, _) => !keep.containsKey(id));
    final have = [
      for (final e in keep.entries)
        if (_pages[e.key]?.rev == e.value || _hidden[e.key] == e.value) e.key,
    ];
    await _save();
    if (gone.isNotEmpty) notifyListeners();
    return {'have': have};
  }

  Map<String, Object?> _post(Map<String, Object?> args) {
    final id = stringArg(args, 'id', max: 128) ?? invalid('id is required');
    if (!args.containsKey('message')) invalid('message is required');
    final message = args['message'];
    if (encodePageMessage(message) == null) invalid('message must be at most $pageMessageMax bytes of JSON');
    final open = _open;
    if (open == null || open.id != id || page(id) == null) return {'open': false};
    open.deliver(message);
    return {'open': true};
  }

  /// The screen showing page [id] takes its messages until [detach].
  void attach(String id, void Function(Object? message) deliver) => _open = (id: id, deliver: deliver);

  void detach(String id) {
    if (_open?.id == id) _open = null;
  }

  /// What the open page posted (`parent.postMessage`): to the server, when it is plain JSON of at
  /// most [pageMessageMax] bytes and the page may still show. Resolves whether it was sent.
  Future<bool> send(String id, Object? message) async {
    if (page(id) == null || encodePageMessage(message) == null) return false;
    await sendEvent(WidgetPageMessageEventData(id: id, message: message));
    return true;
  }

  /// Open page [id] in the app (a tap on its home-screen widget, or on a chat button that opens it),
  /// with [message] posted to it once it loads when [withMessage]. False for a page not here.
  bool requestOpen(String id, {Object? message, bool withMessage = false}) {
    if (page(id) == null) return false;
    _opening = withMessage ? (id: id, message: message) : null;
    // A request for the page already asked for (and not yet opened) must still be heard.
    if (openRequest.value == id) openRequest.value = null;
    openRequest.value = id;
    return true;
  }

  ({String id, Object? message})? _opening;

  /// The message to post to page [id] as it opens ([requestOpen]), taken once.
  ({Object? message})? takeOpening(String id) {
    final o = _opening;
    if (o == null || o.id != id) return null;
    _opening = null;
    return (message: o.message);
  }

  /// Stop or panic hide ([remember]: what was cleared stays cleared at its version), or the widget
  /// switched off (nothing remembered: the next connection brings everything back). An open page closes.
  Future<void> clear({required bool remember}) async {
    if (remember) {
      for (final p in _pages.values) {
        _hidden[p.id] = p.rev;
      }
    }
    _pages.clear();
    _open = null;
    openRequest.value = null;
    await _save();
    notifyListeners();
  }

  /// The per-character switch changed: listeners close a page that may no longer show.
  void permissionsChanged() => notifyListeners();

  @override
  void dispose() {
    openRequest.dispose();
    super.dispose();
  }
}
