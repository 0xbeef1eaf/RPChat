/// Pack widgets on the home screen (`sdk.widgets.show({ phone })`), the `packSet`, `packRemove`, `packRetain` methods of the
/// `widget` ability. The server keeps every widget and pushes each change; this side keeps what it
/// got (so the "Character widgets" redraw after a reboot without the server), checks the limits
/// again, and tells Kotlin which ids changed, so only the placed widgets showing those redraw.
///
/// - `packSet { characterRef, id, key, rev, who?, title?, lines?, progress?, buttons?, accent?, discreet?, picture? }`
///   adds or replaces one. `picture { sha, blob }` is fetched only when no widget here has that
///   picture yet, then kept at widget size.
/// - `packRemove { id }` takes one away.
/// - `packRetain { keep: [{ id, rev }] }` (each connection) drops what is not named and answers
///   `{ have }`: the ids already here at that rev. The server sends the rest.
///
/// Stop and panic hide clear every pack widget. What they cleared is remembered by rev, so a sync
/// on the next connection does not bring it back; a newer version from the pack does show.
library;

import 'dart:io';

import '../device/home_widget.dart';
import '../store/store.dart';
import 'ability.dart';
import 'args.dart';

const _doc = 'phone-pack-widgets';

/// The widget ability's methods for pack widgets. Call method names are letters and digits only
/// (the protocol's `CallFrame.method` pattern): a dotted name never reaches the phone.
const packWidgetMethods = {'packSet', 'packRemove', 'packRetain'};
const packTitleMax = 60;
const packLinesMax = 4;
const packLineMax = 120;
const packProgressMax = 3;
const packProgressLabelMax = 40;
const packButtonsMax = 4;
const packButtonLabelMax = 24;

/// The protocol's `ButtonId`: what a tap's `notify-action.actionId` may be.
final _buttonId = RegExp(r'^[A-Za-z0-9_.:-]{1,48}$');
final _accent = RegExp(r'^#(?:[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$');
final _sha = RegExp(r'^[0-9a-f]{64}$');

/// A `packSet`'s widget, checked against the limits. [imagePath] and [setAt] come from this side.
PackWidget parsePackWidget(Map<String, Object?> args, {required int setAt, String? imagePath, String? pictureSha}) {
  final ref = stringArg(args, 'characterRef', max: 300);
  if (ref == null || ref.isEmpty) invalid('characterRef is required');
  final id = stringArg(args, 'id', max: 128);
  if (id == null || id.isEmpty) invalid('id is required');
  final key = stringArg(args, 'key', max: 128);
  if (key == null || key.isEmpty) invalid('key is required');
  final rev = intArg(args, 'rev', min: 0);
  if (rev == null) invalid('rev is required');
  String? text(String? s) => s == null || s.isEmpty ? null : s;
  List<String> lines(Object? v, String what) {
    if (v == null) return const [];
    if (v is! List) invalid('$what must be a list of strings');
    if (v.length > packLinesMax) invalid('$what may have at most $packLinesMax lines');
    return [
      for (final l in v)
        if (l is! String) invalid('$what must be a list of strings') else if (l.length > packLineMax) invalid('a line must be at most $packLineMax characters') else l,
    ];
  }

  final progress = <({int permille, String? label})>[];
  final rawProgress = args['progress'];
  if (rawProgress != null) {
    if (rawProgress is! List) invalid('progress must be a list');
    if (rawProgress.length > packProgressMax) invalid('progress may have at most $packProgressMax bars');
    for (final p in rawProgress) {
      if (p is! Map) invalid('progress must be a list of { permille, label? }');
      final bar = Map<String, Object?>.from(p);
      final permille = intArg(bar, 'permille', min: 0, max: 1000) ?? invalid('progress.permille is required');
      progress.add((permille: permille, label: text(stringArg(bar, 'label', max: packProgressLabelMax))));
    }
  }
  final buttons = <({String id, String label})>[];
  final rawButtons = args['buttons'];
  if (rawButtons != null) {
    if (rawButtons is! List) invalid('buttons must be a list');
    if (rawButtons.length > packButtonsMax) invalid('buttons may have at most $packButtonsMax buttons');
    for (final b in rawButtons) {
      if (b is! Map) invalid('buttons must be a list of { id, label }');
      final button = Map<String, Object?>.from(b);
      final bid = button['id'];
      if (bid is! String || !_buttonId.hasMatch(bid)) invalid('a button id must be 1-48 letters, digits, "_", ".", ":" or "-"');
      final label = text(stringArg(button, 'label', max: packButtonLabelMax)) ?? invalid('a button needs a label');
      buttons.add((id: bid, label: label));
    }
  }
  final accent = stringArg(args, 'accent', max: 9);
  if (accent != null && !_accent.hasMatch(accent)) invalid('accent must be #RRGGBB or #AARRGGBB');
  String? discreetTitle;
  var discreetLines = const <String>[];
  final d = args['discreet'];
  if (d != null) {
    if (d is! Map) invalid('discreet must be { title?, lines? }');
    final dm = Map<String, Object?>.from(d);
    discreetTitle = text(stringArg(dm, 'title', max: packTitleMax));
    discreetLines = lines(dm['lines'], 'discreet.lines');
  }
  final w = PackWidget(
    characterRef: ref,
    id: id,
    key: key,
    rev: rev,
    setAt: setAt,
    who: text(stringArg(args, 'who', max: 100)),
    title: text(stringArg(args, 'title', max: packTitleMax)),
    lines: lines(args['lines'], 'lines'),
    progress: progress,
    buttons: buttons,
    accent: accent?.toUpperCase(),
    discreetTitle: discreetTitle,
    discreetLines: discreetLines,
    imagePath: imagePath,
    pictureSha: pictureSha,
    page: args['page'] == true,
  );
  if (w.title == null && w.lines.isEmpty && w.progress.isEmpty && imagePath == null) invalid('give a title, lines, a picture or a progress bar');
  return w;
}

class PackWidgets {
  PackWidgets({
    required this.home,
    required this.docs,
    required this.fetchBlob,
    required this.neutral,
    required this.allowed,
    required this.now,
  });

  final HomeWidget home;
  final DocStore docs;
  final Future<File?> Function(String id, Duration timeout) fetchBlob;
  final bool Function() neutral;

  /// Whether a character may use the home screen widget now (its per-character switch).
  final bool Function(String characterRef) allowed;
  final int Function() now;

  final Map<String, PackWidget> _widgets = {};

  /// Cleared by Stop or panic hide: id → the rev that was cleared.
  final Map<String, int> _hidden = {};

  /// Every pack widget kept here, oldest first.
  List<PackWidget> get all => [..._widgets.values]..sort((a, b) => a.setAt.compareTo(b.setAt));

  /// The ones drawn: their character may use the widget.
  List<PackWidget> get visible => [for (final w in all) if (allowed(w.characterRef)) w];

  Future<void> load() async {
    final j = await docs.read(_doc);
    if (j is! Map) return;
    for (final w in (j['widgets'] is List ? j['widgets'] as List : const []).map(PackWidget.fromJson).whereType<PackWidget>()) {
      _widgets[w.id] = w;
    }
    final hidden = j['hidden'];
    if (hidden is Map) {
      for (final e in hidden.entries) {
        if (e.key is String && e.value is int) _hidden[e.key as String] = e.value as int;
      }
    }
  }

  Future<void> _save() => docs.write(_doc, {
        'widgets': [for (final w in all) w.toJson()],
        'hidden': _hidden,
      });

  /// Draws again: [changed] are the ids whose placed widgets need it (empty: all of them).
  Future<void> push({List<String> changed = const []}) => home.updatePack(visible, neutral: neutral(), changed: changed);

  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'packSet':
        return _set(args);
      case 'packRemove':
        final id = stringArg(args, 'id', max: 128) ?? invalid('id is required');
        final gone = _widgets.remove(id);
        if (gone != null) {
          await _dropPictures();
          await _save();
          await push(changed: [id]);
        }
        return {'removed': gone != null};
      case 'packRetain':
        return _retain(args);
      default:
        unknownMethod('widget', method);
    }
  }

  Future<Map<String, Object?>> _set(Map<String, Object?> args) async {
    final id = stringArg(args, 'id', max: 128) ?? invalid('id is required');
    final rev = intArg(args, 'rev', min: 0) ?? invalid('rev is required');
    final old = _widgets[id];
    // Stale (a resend crossing a newer one), or what Stop cleared coming back with the same version.
    if ((old != null && old.rev >= rev) || (_hidden[id] != null && _hidden[id]! >= rev)) return _report(id);
    String? imagePath;
    String? sha;
    final picture = args['picture'];
    if (picture != null) {
      if (picture is! Map) invalid('picture must be { sha, blob }');
      final p = Map<String, Object?>.from(picture);
      sha = stringArg(p, 'sha', max: 64);
      if (sha == null || !_sha.hasMatch(sha)) invalid('picture.sha must be a sha-256 in hex');
      imagePath = await _picture(sha, stringArg(p, 'blob', max: 128));
    }
    final w = parsePackWidget(args, setAt: old?.setAt ?? now(), imagePath: imagePath, pictureSha: sha);
    _hidden.remove(id);
    _widgets[id] = w;
    await _dropPictures();
    await _save();
    await push(changed: [id]);
    return _report(id);
  }

  /// `{ placed, shown }`: a "Character widgets" widget is on the home screen, and one shows [id].
  Future<Map<String, Object?>> _report(String id) async {
    var placements = const <PackPlacement>[];
    try {
      placements = await home.packPlaced();
    } on Object {
      // Unknown: say not placed.
    }
    final shown = placements.any((p) => choosePackWidget(visible, p.pin)?.id == id);
    return {'placed': placements.isNotEmpty, 'shown': shown};
  }

  Future<Map<String, Object?>> _retain(Map<String, Object?> args) async {
    final keep = <String, int>{};
    final raw = args['keep'];
    if (raw is! List) invalid('keep must be a list of { id, rev }');
    for (final k in raw) {
      if (k is Map && k['id'] is String && k['rev'] is int) keep[k['id'] as String] = k['rev'] as int;
    }
    final gone = [for (final id in _widgets.keys) if (!keep.containsKey(id)) id];
    for (final id in gone) {
      _widgets.remove(id);
    }
    _hidden.removeWhere((id, _) => !keep.containsKey(id));
    final have = [
      for (final e in keep.entries)
        if (_widgets[e.key]?.rev == e.value || _hidden[e.key] == e.value) e.key,
    ];
    await _dropPictures();
    await _save();
    if (gone.isNotEmpty) await push(changed: gone);
    return {'have': have};
  }

  /// The file for picture [sha]: kept already (by any widget), or fetched once through the blob
  /// cache and stored at widget size.
  Future<String> _picture(String sha, String? blob) async {
    final dest = File('${home.dir.path}/pack-$sha.img');
    if (await dest.exists()) return dest.path;
    if (blob == null || blob.isEmpty) invalid('picture.blob is required for a picture the phone does not have');
    final file = await fetchBlob(blob, const Duration(seconds: 50));
    if (file == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the picture did not arrive from the server', details: {'reason': 'blob'});
    try {
      await home.dir.create(recursive: true);
      await home.storePicture(file, dest);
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

  /// Pictures no widget uses any more go.
  Future<void> _dropPictures() async {
    final used = {for (final w in _widgets.values) if (w.imagePath != null) w.imagePath!};
    if (!await home.dir.exists()) return;
    await for (final f in home.dir.list()) {
      final name = f.uri.pathSegments.last;
      if (f is File && name.startsWith('pack-') && !used.contains(f.path)) {
        try {
          await f.delete();
        } on Object {
          // Already gone.
        }
      }
    }
  }

  /// Stop or panic hide ([remember]: what was cleared stays cleared at its version), or the
  /// widget switched off (nothing remembered: the next connection brings everything back).
  Future<void> clear({required bool remember}) async {
    if (remember) {
      for (final w in _widgets.values) {
        _hidden[w.id] = w.rev;
      }
    }
    final gone = [..._widgets.keys];
    _widgets.clear();
    await _dropPictures();
    await _save();
    await push(changed: gone);
  }
}
