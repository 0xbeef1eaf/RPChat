/// Windows above other apps, through Android's "display over other apps" (`OverlayWindow.kt`).
/// Off by default with one switch ("Overlays"), and refused while driving or on a call.
///
/// - `overlay.show`: the flash (a full-screen picture or words for a few seconds), or, with a
///   placement or a video, one window of a flood: a picture or a muted clip, placed and sized,
///   up to a minute. Several stay at once, each by its id; past ten the oldest close.
///   Click-through (≤0.8 opacity, so Android 12+ lets touches through to the app underneath)
///   unless `tapToClose`. `overlay.hide` closes one, a character's, or all.
/// - `pip.show` / `pip.hide` ([PipAbility]): a clip in a small window that stays over other apps;
///   the user drags it and closes it with ✕. With sound it follows the audio rules (headphones,
///   silent mode). One at a time.
///
/// A window that goes away by itself (a tap, its time, the clip's end) is reported as a
/// `host-event` `media-closed` `{ phoneMedia: id, reason }`, which the server turns into the
/// pack's `media-closed`.
library;

import 'dart:async';
import 'dart:io';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart' show EventData, HostEventEventData;

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import 'ability.dart';
import 'args.dart';

/// Named `overlay` so the driving guard's list covers it (`sdk.phone.flash` on the desktop).
const overlayAbility = 'overlay';
const pipAbility = 'pip';

const overlayDefaultMs = 1500;
const overlayMinMs = 50;
const overlayMaxMs = 5000;

/// A flood window (placed, or a video) may stay this long.
const overlayWindowMaxMs = 60000;
const overlayWindowDefaultMs = 5000;
const overlayTextMax = 200;
const overlayMaxOpacity = 0.8;
const overlayIdMax = 64;
const overlayPositions = {'random', 'center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'};

/// `placement: { position?, x?, y?, width? }`, or null when there is none.
OverlayPlacement? placementArg(Map<String, Object?> args) {
  final v = args['placement'];
  if (v == null) return null;
  if (v is! Map) invalid('placement must be an object');
  final m = v.cast<String, Object?>();
  final position = stringArg(m, 'position', max: 20);
  if (position != null && !overlayPositions.contains(position)) invalid('placement.position must be one of ${overlayPositions.join(', ')}');
  final x = numArg(m, 'x', min: 0, max: 10000);
  final y = numArg(m, 'y', min: 0, max: 10000);
  final width = numArg(m, 'width', min: 0.05, max: 4000);
  if (position == null && x == null && y == null && width == null) return null;
  return OverlayPlacement(position: position, x: x, y: y, width: width);
}

String? _idArg(Map<String, Object?> args) {
  final id = stringArg(args, 'id', max: overlayIdMax);
  return id == null || id.isEmpty ? null : id;
}

class OverlayAbility with AbilityHooks implements Ability {
  OverlayAbility({required this.phone, required this.caps, required this.on, required this.drivingGuard, required this.fetchBlob, this.sendEvent});

  final PhoneActions phone;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  final Future<File?> Function(String id, Duration timeout) fetchBlob;

  /// Reports windows that closed by themselves. Null: nothing is reported.
  final Future<void> Function(EventData data)? sendEvent;

  /// The files of open windows (by id), deleted once a window is gone.
  final Map<String, File> _files = {};
  StreamSubscription<OverlayClosed>? _closed;
  var _seq = 0;

  @override
  String get name => overlayAbility;

  @override
  bool get enabled => on() && caps().canDrawOverlays;

  @override
  Future<void> start() async {
    _closed ??= phone.overlayClosed.listen((c) {
      _drop(c.id);
      final send = sendEvent;
      if (send != null) unawaited(send(HostEventEventData(eventName: 'media-closed', data: {'phoneMedia': c.id, 'reason': c.reason})).catchError((Object _) {}));
    }, onError: (Object _) {});
  }

  void _drop(String id) {
    final f = _files.remove(id);
    if (f != null) unawaited(f.delete().then((_) {}, onError: (Object _) {}));
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'show':
        return _show(args);
      case 'hide':
        final id = _idArg(args);
        final ref = stringArg(args, 'characterRef', max: 300);
        await phone.hideOverlay(id: id, characterRef: id == null ? ref : null);
        if (id != null) {
          _drop(id);
        } else if (ref == null) {
          for (final k in [..._files.keys]) {
            _drop(k);
          }
        }
        return {'hidden': true};
      default:
        unknownMethod(name, method);
    }
  }

  /// The checks every window goes through.
  Future<void> check() async {
    if (!on()) switchedOff('Overlays from the server');
    if (!caps().canDrawOverlays) notPermitted('"Display over other apps" is not allowed for this app', 'overlay-permission');
    drivingGuard.check(overlayAbility);
    if (await phone.inCall()) notPermitted('overlays are refused during a call', 'on-call');
  }

  Future<Object?> _show(Map<String, Object?> args) async {
    await check();
    final text = stringArg(args, 'text', max: overlayTextMax);
    final blob = stringArg(args, 'blob', max: 128);
    if ((text == null || text.isEmpty) == (blob == null || blob.isEmpty)) invalid('give either an image (asset) or text');
    final video = args['video'] == true;
    if (video && (blob == null || blob.isEmpty)) invalid('a video needs a blob');
    final placement = placementArg(args);
    if (placement != null && blob == null) invalid('text fills the screen: no placement');
    final tapToClose = args['tapToClose'] == true;
    final windowed = placement != null || video;
    final ms = intArg(args, 'durationMs', min: 1) ?? (windowed ? overlayWindowDefaultMs : overlayDefaultMs);
    final durationMs = ms.clamp(overlayMinMs, windowed ? overlayWindowMaxMs : overlayMaxMs);
    // Above 0.8, Android 12+ blocks touches to the app underneath (a tap-to-close window takes its own).
    final maxOpacity = tapToClose ? 1.0 : overlayMaxOpacity;
    final opacity = (numArg(args, 'opacity', min: 0, max: 1) ?? overlayMaxOpacity).clamp(0.05, maxOpacity);
    final id = _idArg(args) ?? 'w${++_seq}';
    File? file;
    if (blob != null && blob.isNotEmpty) {
      file = await fetchBlob(blob, Duration(seconds: video ? 90 : 20));
      if (file == null) throw AbilityError(ErrorCodes.capabilityFailed, 'the ${video ? 'video' : 'image'} did not arrive from the server', details: const {'reason': 'blob'});
    }
    List<String> evicted;
    try {
      evicted = await phone.showOverlay(
        id: id,
        characterRef: stringArg(args, 'characterRef', max: 300),
        imagePath: video ? null : file?.path,
        videoPath: video ? file?.path : null,
        text: file == null ? text : null,
        durationMs: durationMs,
        opacity: opacity,
        placement: placement,
        tapToClose: tapToClose,
        loop: args['loop'] != false,
      );
    } on Object catch (e) {
      if (file != null) unawaited(file.delete().then((_) {}, onError: (Object _) {}));
      throw AbilityError(ErrorCodes.capabilityFailed, 'the overlay could not be shown: $e');
    }
    for (final e in evicted) {
      _drop(e);
    }
    if (file != null) {
      if (video) {
        _files[id] = file;
      } else {
        // The window has decoded it already.
        unawaited(file.delete().then((_) {}, onError: (Object _) {}));
      }
    }
    return {
      'id': id,
      'durationMs': durationMs,
      'clamped': durationMs != ms,
      'opacity': opacity,
      if (evicted.isNotEmpty) 'evicted': evicted,
    };
  }

  /// Keeps a PiP clip's file until its window is gone.
  void keep(String id, File file) => _files[id] = file;

  @override
  Future<void> onSafeStop() async {
    await phone.hideOverlay();
    for (final k in [..._files.keys]) {
      _drop(k);
    }
  }
}

/// `pip.show` / `pip.hide`: a clip in a small window over other apps that the user drags and
/// closes. The overlay switch and permission, driving and calls as for [OverlayAbility]; with
/// sound, [soundCheck] (the audio rules) too.
class PipAbility with AbilityHooks implements Ability {
  PipAbility({required this.overlay, required this.soundCheck});

  final OverlayAbility overlay;

  /// Throws when sound may not play now (the audio switch, headphones, silent mode).
  final Future<void> Function() soundCheck;

  /// The PiP showing (its file goes when another replaces it).
  String? _current;

  @override
  String get name => pipAbility;

  @override
  bool get enabled => overlay.enabled;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'show':
        return _show(args);
      case 'hide':
        final id = _idArg(args);
        await overlay.phone.hideOverlay(id: id, characterRef: id == null ? stringArg(args, 'characterRef', max: 300) : null);
        return {'hidden': true};
      default:
        unknownMethod(name, method);
    }
  }

  Future<Object?> _show(Map<String, Object?> args) async {
    await overlay.check();
    final id = _idArg(args) ?? invalid('id is required');
    final blob = stringArg(args, 'blob', max: 128);
    if (blob == null || blob.isEmpty) invalid('blob is required');
    final muted = args['muted'] != false;
    if (!muted) await soundCheck();
    final placement = placementArg(args);
    final file = await overlay.fetchBlob(blob, const Duration(seconds: 90));
    if (file == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the video did not arrive from the server', details: {'reason': 'blob'});
    try {
      await overlay.phone.showPip(id: id, characterRef: stringArg(args, 'characterRef', max: 300), path: file.path, muted: muted, loop: args['loop'] != false, placement: placement);
    } on Object catch (e) {
      unawaited(file.delete().then((_) {}, onError: (Object _) {}));
      throw AbilityError(ErrorCodes.capabilityFailed, 'the video could not be shown: $e');
    }
    final before = _current;
    if (before != null && before != id) overlay._drop(before);
    _current = id;
    overlay.keep(id, file);
    return {'id': id, 'muted': muted};
  }

  @override
  Future<void> onSafeStop() async {
    // The overlay ability's Stop closes every window, this one included.
  }
}
