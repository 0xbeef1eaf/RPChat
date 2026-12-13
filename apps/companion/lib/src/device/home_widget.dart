/// The Kotlin side of the home-screen widget (`WidgetChannel.kt`, `CharacterWidgetProvider.kt`).
/// Dart keeps the widget's state and pushes all of it on every change; Kotlin stores it so the
/// launcher can draw the widget while the app is not running, and hands taps back.
library;

import 'dart:io';

import 'package:flutter/services.dart';

/// One character's widget content, as the provider draws it.
class WidgetEntry {
  const WidgetEntry({
    required this.characterRef,
    required this.widgetId,
    required this.setAt,
    this.title,
    this.line,
    this.imagePath,
    this.buttonId,
    this.until,
    this.discreetTitle,
    this.discreetLine,
  });

  final String characterRef;

  /// The server's id for this content: a tap's `notify-action` names it.
  final String widgetId;
  final int setAt;
  final String? title;
  final String? line;
  final String? imagePath;

  /// A tap raises this button; null: a tap opens the app.
  final String? buttonId;

  /// Epoch ms after which the widget drops this entry.
  final int? until;
  final String? discreetTitle;
  final String? discreetLine;

  bool expired(int now) => until != null && until! <= now;

  Map<String, Object?> toJson() => {
        'characterRef': characterRef,
        'widgetId': widgetId,
        'setAt': setAt,
        if (title != null) 'title': title,
        if (line != null) 'line': line,
        if (imagePath != null) 'imagePath': imagePath,
        if (buttonId != null) 'buttonId': buttonId,
        if (until != null) 'until': until,
        if (discreetTitle != null) 'discreetTitle': discreetTitle,
        if (discreetLine != null) 'discreetLine': discreetLine,
      };

  static WidgetEntry? fromJson(Object? j) {
    if (j is! Map) return null;
    final ref = j['characterRef'];
    final id = j['widgetId'];
    final setAt = j['setAt'];
    if (ref is! String || id is! String || setAt is! int) return null;
    String? s(String k) => j[k] is String ? j[k] as String : null;
    return WidgetEntry(
      characterRef: ref,
      widgetId: id,
      setAt: setAt,
      title: s('title'),
      line: s('line'),
      imagePath: s('imagePath'),
      buttonId: s('buttonId'),
      until: j['until'] is int ? j['until'] as int : null,
      discreetTitle: s('discreetTitle'),
      discreetLine: s('discreetLine'),
    );
  }
}

/// A tap on a widget with a tap action. [tapId]: one per tap, so a tap delivered twice is sent once
/// (null from an app that queued it before tap ids existed).
typedef WidgetTap = ({String widgetId, String buttonId, String? tapId});

String? _tapId(Object? v) => v is String && v.isNotEmpty ? v : null;

abstract interface class HomeWidget implements PackHomeWidget {
  /// Where the widget's pictures are kept (one per character).
  Directory get dir;

  /// Every entry, oldest first: the widget shows the newest that has not expired. [neutral]: the
  /// user's "Neutral widget" setting.
  Future<void> update(List<WidgetEntry> entries, {required bool neutral});

  /// How many widgets the user placed on the home screen.
  Future<int> placed();

  /// Taps made while Dart was not listening.
  Future<List<WidgetTap>> drainTaps();

  /// Called for each tap while Dart listens.
  set onTap(void Function(WidgetTap tap)? fn);

  /// A tap on a placed pack widget that has a page opened the app to show it: called with the widget's id.
  set onOpenPage(void Function(String id)? fn);

  /// The page a tap asked for while Dart was not listening, if any.
  Future<String?> drainOpenPage();
}

class PlatformHomeWidget implements HomeWidget {
  PlatformHomeWidget(this.dir) {
    _ch.setMethodCallHandler((call) async {
      if (call.method == 'openPage') {
        final fn = _onOpenPage;
        final a = call.arguments;
        // Not listening yet: Kotlin keeps it for drainOpenPage.
        if (fn == null || a is! Map || a['id'] is! String) throw PlatformException(code: 'not-ready');
        fn(a['id'] as String);
        return true;
      }
      if (call.method != 'tap') throw MissingPluginException();
      final fn = _onTap;
      final a = call.arguments;
      // Not listening yet: Kotlin keeps the tap for drainTaps.
      if (fn == null || a is! Map) throw PlatformException(code: 'not-ready');
      fn((widgetId: '${a['widgetId']}', buttonId: '${a['buttonId']}', tapId: _tapId(a['tapId'])));
      return true;
    });
  }

  static const _ch = MethodChannel('app.rpchat.companion/widget');

  @override
  final Directory dir;
  void Function(WidgetTap tap)? _onTap;
  void Function(String id)? _onOpenPage;

  @override
  set onTap(void Function(WidgetTap tap)? fn) => _onTap = fn;

  @override
  set onOpenPage(void Function(String id)? fn) => _onOpenPage = fn;

  @override
  Future<String?> drainOpenPage() => _ch.invokeMethod<String>('drainOpenPage');

  @override
  Future<void> update(List<WidgetEntry> entries, {required bool neutral}) =>
      _ch.invokeMethod('update', {'entries': [for (final e in entries) e.toJson()], 'neutral': neutral});

  @override
  Future<int> placed() async => await _ch.invokeMethod<int>('placed') ?? 0;

  @override
  Future<List<WidgetTap>> drainTaps() async {
    final list = await _ch.invokeListMethod<Object?>('drainTaps') ?? const [];
    return [
      for (final t in list)
        if (t is Map && t['widgetId'] is String && t['buttonId'] is String) (widgetId: t['widgetId'] as String, buttonId: t['buttonId'] as String, tapId: _tapId(t['tapId'])),
    ];
  }

  @override
  Future<void> updatePack(List<PackWidget> widgets, {required bool neutral, required List<String> changed}) =>
      _ch.invokeMethod('packUpdate', {'widgets': [for (final w in widgets) w.toJson()], 'neutral': neutral, 'changed': changed});

  @override
  Future<List<PackPlacement>> packPlaced() async {
    final list = await _ch.invokeListMethod<Object?>('packPlaced') ?? const [];
    return [
      for (final p in list)
        if (p is Map && p['appWidgetId'] is int) (appWidgetId: p['appWidgetId'] as int, pin: p['pin'] is String ? p['pin'] as String : null),
    ];
  }

  @override
  Future<void> storePicture(File from, File to) => _ch.invokeMethod('storePicture', {'from': from.path, 'to': to.path});
}

// ---- pack widgets ("Character widgets", `sdk.widgets.show({ phone })`) ----------------------

/// One pack widget as the phone keeps and draws it: data, not HTML. [id] is the server's id for
/// it (`pw:…`, the `notificationId` of its taps); [slot] names the pack widget itself
/// (`characterRef#key`), so a placed widget the user pinned to it fills again when the pack shows
/// the same widget after closing it.
class PackWidget {
  const PackWidget({
    required this.characterRef,
    required this.id,
    required this.key,
    required this.rev,
    required this.setAt,
    this.who,
    this.title,
    this.lines = const [],
    this.progress = const [],
    this.buttons = const [],
    this.accent,
    this.discreetTitle,
    this.discreetLines = const [],
    this.imagePath,
    this.pictureSha,
    this.page = false,
  });

  final String characterRef;
  final String id;

  /// The pack's own id for the widget.
  final String key;

  /// The server's version: a `packSet` with an older or equal one changes nothing.
  final int rev;

  /// When this phone first got it: the newest is the one an unpinned widget shows.
  final int setAt;

  /// The character's name, for the picker.
  final String? who;
  final String? title;
  final List<String> lines;

  /// Bars as thousandths (0..1000), with an optional label.
  final List<({int permille, String? label})> progress;
  final List<({String id, String label})> buttons;

  /// `#RRGGBB` or `#AARRGGBB`.
  final String? accent;
  final String? discreetTitle;
  final List<String> discreetLines;
  final String? imagePath;
  final String? pictureSha;

  /// It has an HTML page: a tap on the widget opens it in the app.
  final bool page;

  String get slot => '$characterRef#$key';

  PackWidget copyWith({int? setAt}) => PackWidget(
        characterRef: characterRef,
        id: id,
        key: key,
        rev: rev,
        setAt: setAt ?? this.setAt,
        who: who,
        title: title,
        lines: lines,
        progress: progress,
        buttons: buttons,
        accent: accent,
        discreetTitle: discreetTitle,
        discreetLines: discreetLines,
        imagePath: imagePath,
        pictureSha: pictureSha,
        page: page,
      );

  Map<String, Object?> toJson() => {
        'characterRef': characterRef,
        'id': id,
        'key': key,
        'slot': slot,
        'rev': rev,
        'setAt': setAt,
        if (who != null) 'who': who,
        if (title != null) 'title': title,
        if (lines.isNotEmpty) 'lines': lines,
        if (progress.isNotEmpty) 'progress': [for (final p in progress) {'permille': p.permille, if (p.label != null) 'label': p.label}],
        if (buttons.isNotEmpty) 'buttons': [for (final b in buttons) {'id': b.id, 'label': b.label}],
        if (accent != null) 'accent': accent,
        if (discreetTitle != null) 'discreetTitle': discreetTitle,
        if (discreetLines.isNotEmpty) 'discreetLines': discreetLines,
        if (imagePath != null) 'imagePath': imagePath,
        if (pictureSha != null) 'pictureSha': pictureSha,
        if (page) 'page': true,
      };

  static PackWidget? fromJson(Object? j) {
    if (j is! Map) return null;
    final ref = j['characterRef'];
    final id = j['id'];
    final key = j['key'];
    final rev = j['rev'];
    final setAt = j['setAt'];
    if (ref is! String || id is! String || key is! String || rev is! int || setAt is! int) return null;
    String? s(String k) => j[k] is String ? j[k] as String : null;
    List<String> strings(String k) => [for (final v in (j[k] is List ? j[k] as List : const [])) if (v is String) v];
    return PackWidget(
      characterRef: ref,
      id: id,
      key: key,
      rev: rev,
      setAt: setAt,
      who: s('who'),
      title: s('title'),
      lines: strings('lines'),
      progress: [
        for (final p in (j['progress'] is List ? j['progress'] as List : const []))
          if (p is Map && p['permille'] is int) (permille: p['permille'] as int, label: p['label'] is String ? p['label'] as String : null),
      ],
      buttons: [
        for (final b in (j['buttons'] is List ? j['buttons'] as List : const []))
          if (b is Map && b['id'] is String && b['label'] is String) (id: b['id'] as String, label: b['label'] as String),
      ],
      accent: s('accent'),
      discreetTitle: s('discreetTitle'),
      discreetLines: strings('discreetLines'),
      imagePath: s('imagePath'),
      pictureSha: s('pictureSha'),
      page: j['page'] == true,
    );
  }
}

/// One "Character widgets" widget on the home screen: its launcher id and the pack widget the
/// user picked for it ([pin] is a [PackWidget.slot]; null: none picked).
typedef PackPlacement = ({int appWidgetId, String? pin});

/// Which pack widget a placed widget shows (`PackWidgetProvider.kt` does the same):
///
/// - picked ([pin]): that one, or nothing (the empty state) while the pack has it closed;
/// - not picked: the newest the phone got.
PackWidget? choosePackWidget(List<PackWidget> widgets, String? pin) {
  if (pin != null) return widgets.where((w) => w.slot == pin).firstOrNull;
  PackWidget? newest;
  for (final w in widgets) {
    if (newest == null || w.setAt > newest.setAt || (w.setAt == newest.setAt && w.rev > newest.rev)) newest = w;
  }
  return newest;
}

/// The pack widgets' side of the Kotlin widget code (`PackWidgetProvider.kt`).
abstract interface class PackHomeWidget {
  /// Every pack widget to draw (the ones whose character may use the widget), and the ids that
  /// changed: only placed widgets showing one of those (or whose choice changed) are drawn again.
  Future<void> updatePack(List<PackWidget> widgets, {required bool neutral, required List<String> changed});

  /// The "Character widgets" on the home screen.
  Future<List<PackPlacement>> packPlaced();

  /// Keeps [from] as [to], scaled down to widget size (a picture is fetched once and drawn from there).
  Future<void> storePicture(File from, File to);
}
