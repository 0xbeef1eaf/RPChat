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

abstract interface class HomeWidget {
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
}

class PlatformHomeWidget implements HomeWidget {
  PlatformHomeWidget(this.dir) {
    _ch.setMethodCallHandler((call) async {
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

  @override
  set onTap(void Function(WidgetTap tap)? fn) => _onTap = fn;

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
}
