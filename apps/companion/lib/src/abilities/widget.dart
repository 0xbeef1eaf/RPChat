/// `widget.set` / `widget.clear`: the companion's home-screen widget (`sdk.phone.widget`). One
/// entry per character; the widget shows the newest that has not expired.
///
/// - The picture comes as a blob, like an overlay or a wallpaper, and is kept in the widget's
///   folder until the character replaces or clears it.
/// - `until` drops an entry; the widget redraws itself then, even with the app closed.
/// - The "Neutral widget" setting draws a neutral card: no picture, the pack's `discreet` words
///   or the app's name.
/// - A tap with a tap action becomes `notify-action { notificationId: widgetId, actionId }`, which
///   the server turns into `message-button` for that character. Without one a tap opens the app.
/// - Stop clears every widget.
/// - `packSet`, `packRemove`, `packRetain`: pack widgets on the "Character widgets" (`sdk.widgets.show({ phone })`), kept by
///   [PackWidgets]. Their taps take the same path (`notify-action` on their `pw:` id).
/// - `pageSet`, `pageRemove`, `pageRetain`, `pagePost`: a pack widget's HTML page (`phone: { page }`), kept by
///   [WidgetPages] and opened full screen in the app; a tap on a placed widget that has one opens it.
library;

import 'dart:io';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show EventData, NotifyActionEventData;

import '../device/home_widget.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';
import 'pack_widgets.dart';
import 'widget_pages.dart';

const widgetAbility = 'widget';
const _doc = 'phone-widgets';

class WidgetAbility with AbilityHooks implements Ability {
  WidgetAbility({
    required this.home,
    required this.on,
    required this.neutral,
    required this.docs,
    required this.fetchBlob,
    required this.sendEvent,
    required this.now,
    bool Function(String characterRef)? allowed,
    Future<void> Function(String blobId)? prefetchAsset,
  })  : packs = PackWidgets(home: home, docs: docs, fetchBlob: fetchBlob, neutral: neutral, allowed: allowed ?? ((_) => true), now: now),
        pages = WidgetPages(docs: docs, allowed: allowed ?? ((_) => true), sendEvent: sendEvent, now: now, prefetch: prefetchAsset);

  final HomeWidget home;
  final bool Function() on;

  /// The user's "Neutral widget" setting.
  final bool Function() neutral;
  final DocStore docs;
  final Future<File?> Function(String id, Duration timeout) fetchBlob;
  final Future<void> Function(EventData data, {String? id}) sendEvent;

  /// Taps already sent, newest last: the same tap again is not sent twice.
  final _sentTaps = <String>[];
  final int Function() now;

  final Map<String, WidgetEntry> _entries = {};

  /// The pack widgets (`packSet`, `packRemove`, `packRetain`).
  final PackWidgets packs;

  /// Their HTML pages (`pageSet`, `pageRemove`, `pageRetain`, `pagePost`).
  final WidgetPages pages;

  /// Every entry, oldest first.
  List<WidgetEntry> get entries => [..._entries.values]..sort((a, b) => a.setAt.compareTo(b.setAt));

  @override
  String get name => widgetAbility;

  @override
  bool get enabled => on();

  @override
  Future<void> start() async {
    final j = await docs.read(_doc);
    if (j is List) {
      for (final e in j.map(WidgetEntry.fromJson).whereType<WidgetEntry>()) {
        _entries[e.characterRef] = e;
      }
    }
    await packs.load();
    await pages.load();
    home.onTap = _tapped;
    home.onOpenPage = pages.requestOpen;
    await refresh();
    for (final t in await home.drainTaps()) {
      _tapped(t);
    }
    final open = await home.drainOpenPage();
    if (open != null) pages.requestOpen(open);
  }

  void _tapped(WidgetTap t) {
    final tapId = t.tapId;
    if (tapId != null) {
      if (_sentTaps.contains(tapId)) return;
      _sentTaps.add(tapId);
      if (_sentTaps.length > 32) _sentTaps.removeAt(0);
    }
    // The tap's id is the event's id, so the host counts a resent tap once.
    sendEvent(NotifyActionEventData(notificationId: t.widgetId, actionId: t.buttonId), id: tapId == null ? null : 'widget-tap-$tapId');
  }

  /// Drops what expired and draws the widget again (the neutral setting changed, the app started).
  Future<void> refresh({bool withPacks = true}) async {
    final t = now();
    for (final e in [..._entries.values.where((e) => e.expired(t))]) {
      await _remove(e.characterRef);
    }
    await docs.write(_doc, [for (final e in entries) e.toJson()]);
    await home.update(entries, neutral: neutral());
    if (withPacks) await packs.push();
    // A character switched off closes its open page.
    pages.permissionsChanged();
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    if (packWidgetMethods.contains(method)) {
      // Removing and syncing always work, so the switch never keeps an old widget up.
      if (method == 'packSet' && !on()) switchedOff('The home screen widget');
      final result = await packs.call(method, args);
      // A widget that goes takes its page with it.
      if (method == 'packRemove') await pages.remove(stringArg(args, 'id', max: 128) ?? '');
      return result;
    }
    if (pageMethods.contains(method)) {
      if (method == 'pageSet' && !on()) switchedOff('The home screen widget');
      return pages.call(method, args);
    }
    switch (method) {
      case 'set':
        return _set(args);
      case 'clear':
        final ref = _ref(args);
        final had = _entries.containsKey(ref);
        await _remove(ref);
        await refresh(withPacks: false);
        return {'cleared': had};
      default:
        unknownMethod(name, method);
    }
  }

  String _ref(Map<String, Object?> args) {
    final ref = stringArg(args, 'characterRef', max: 300);
    if (ref == null || ref.isEmpty) invalid('characterRef is required');
    return ref;
  }

  Future<Map<String, Object?>> _set(Map<String, Object?> args) async {
    if (!on()) switchedOff('The home screen widget');
    final ref = _ref(args);
    final widgetId = stringArg(args, 'widgetId', max: 128);
    if (widgetId == null || widgetId.isEmpty) invalid('widgetId is required');
    final title = _text(stringArg(args, 'title', max: 60));
    final line = _text(stringArg(args, 'line', max: 200));
    final until = intArg(args, 'until');
    if (until != null && until <= now()) invalid('until must be in the future');
    final tap = args['tap'];
    String? buttonId;
    if (tap != null) {
      if (tap is! Map) invalid('tap must be { buttonId }');
      buttonId = _text(stringArg(Map<String, Object?>.from(tap), 'buttonId', max: 64)) ?? invalid('tap.buttonId is required');
    }
    final discreet = args['discreet'];
    String? discreetTitle;
    String? discreetLine;
    if (discreet != null) {
      if (discreet is! Map) invalid('discreet must be { title?, line? }');
      final d = Map<String, Object?>.from(discreet);
      discreetTitle = _text(stringArg(d, 'title', max: 60));
      discreetLine = _text(stringArg(d, 'line', max: 200));
    }
    final blob = stringArg(args, 'blob', max: 128);
    String? imagePath;
    if (blob != null && blob.isNotEmpty) imagePath = await _image(ref, blob);
    if (title == null && line == null && imagePath == null) invalid('give a title, a line or a picture');
    final old = _entries[ref];
    if (old?.imagePath != null && old!.imagePath != imagePath) await _delete(old.imagePath!);
    _entries[ref] = WidgetEntry(
      characterRef: ref,
      widgetId: widgetId,
      setAt: now(),
      title: title,
      line: line,
      imagePath: imagePath,
      buttonId: buttonId,
      until: until,
      discreetTitle: discreetTitle,
      discreetLine: discreetLine,
    );
    await refresh(withPacks: false);
    final shown = entries.lastOrNull?.characterRef == ref;
    var placed = false;
    try {
      placed = await home.placed() > 0;
    } on Object {
      // Unknown: say not placed.
    }
    return {'placed': placed, 'shown': shown};
  }

  static String? _text(String? s) => s == null || s.isEmpty ? null : s;

  /// The blob, moved into the widget's folder under a name of its own (a new name each time, so
  /// the launcher never shows a half-written file).
  Future<String> _image(String ref, String blob) async {
    final file = await fetchBlob(blob, const Duration(seconds: 50));
    if (file == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the picture did not arrive from the server', details: {'reason': 'blob'});
    try {
      await home.dir.create(recursive: true);
      final safe = ref.replaceAll(RegExp(r'[^A-Za-z0-9._-]'), '_');
      final dest = File('${home.dir.path}/$safe-${now()}.img');
      await file.copy(dest.path);
      return dest.path;
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the picture could not be kept: $e');
    } finally {
      try {
        await file.delete();
      } on Object {
        // The blob cache tidies up later.
      }
    }
  }

  Future<void> _remove(String ref) async {
    final e = _entries.remove(ref);
    if (e?.imagePath != null) await _delete(e!.imagePath!);
  }

  Future<void> _delete(String path) async {
    try {
      await File(path).delete();
    } on Object {
      // Already gone.
    }
  }

  /// Stop or panic hide: every widget goes blank, and the pack widgets cleared stay so until the
  /// pack sends a newer version.
  @override
  Future<void> onSafeStop() => _blank(remember: true);

  /// The switch turned off: every widget goes blank; the next connection brings the pack widgets back.
  Future<void> turnedOff() => _blank(remember: false);

  Future<void> _blank({required bool remember}) async {
    for (final ref in [..._entries.keys]) {
      await _remove(ref);
    }
    await packs.clear(remember: remember);
    await pages.clear(remember: remember);
    await refresh(withPacks: false);
  }
}
