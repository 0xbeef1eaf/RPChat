/// `overlay.show` / `overlay.hide`: a short overlay above other apps (`sdk.phone.flash`), through
/// Android's "display over other apps". Off by default with its own switch, and refused while
/// driving or on a call. It never takes touches, so it cannot block the phone.
library;

import 'dart:async';
import 'dart:io';

import '../core/driving_guard.dart';
import '../device/phone_actions.dart';
import 'ability.dart';
import 'args.dart';

/// Named `overlay` so the driving guard's list covers it (`sdk.phone.flash` on the desktop).
const overlayAbility = 'overlay';

const overlayDefaultMs = 1500;
const overlayMinMs = 50;
const overlayMaxMs = 5000;
const overlayTextMax = 200;
const overlayMaxOpacity = 0.8;

class OverlayAbility with AbilityHooks implements Ability {
  OverlayAbility({required this.phone, required this.caps, required this.on, required this.drivingGuard, required this.fetchBlob});

  final PhoneActions phone;
  final PhoneCaps Function() caps;
  final bool Function() on;
  final DrivingGuard drivingGuard;
  final Future<File?> Function(String id, Duration timeout) fetchBlob;

  @override
  String get name => overlayAbility;

  @override
  bool get enabled => on() && caps().canDrawOverlays;

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    switch (method) {
      case 'show':
        return _show(args);
      case 'hide':
        await phone.hideOverlay();
        return {'hidden': true};
      default:
        unknownMethod(name, method);
    }
  }

  Future<Object?> _show(Map<String, Object?> args) async {
    if (!on()) switchedOff('Overlays from the desktop');
    if (!caps().canDrawOverlays) notPermitted('"Display over other apps" is not allowed for this app', 'overlay-permission');
    drivingGuard.check(name);
    if (await phone.inCall()) notPermitted('overlays are refused during a call', 'on-call');
    final text = stringArg(args, 'text', max: overlayTextMax);
    final blob = stringArg(args, 'blob', max: 128);
    if ((text == null || text.isEmpty) == (blob == null || blob.isEmpty)) invalid('give either an image (asset) or text');
    final ms = intArg(args, 'durationMs', min: 1) ?? overlayDefaultMs;
    final durationMs = ms.clamp(overlayMinMs, overlayMaxMs);
    // Above 0.8, Android 12+ blocks touches to the app underneath.
    final opacity = (numArg(args, 'opacity', min: 0, max: 1) ?? overlayMaxOpacity).clamp(0.05, overlayMaxOpacity);
    File? image;
    if (blob != null && blob.isNotEmpty) {
      image = await fetchBlob(blob, const Duration(seconds: 20));
      if (image == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the image did not arrive from the desktop', details: {'reason': 'blob'});
    }
    try {
      await phone.showOverlay(imagePath: image?.path, text: image == null ? text : null, durationMs: durationMs, opacity: opacity);
    } on Object catch (e) {
      throw AbilityError(ErrorCodes.capabilityFailed, 'the overlay could not be shown: $e');
    }
    final shown = image;
    if (shown != null) {
      // The window has decoded it by now; drop the file once it is gone.
      unawaited(Future<void>.delayed(Duration(milliseconds: durationMs + 1000), () async {
        try {
          await shown.delete();
        } on Object {
          // Already gone.
        }
      }));
    }
    return {'durationMs': durationMs, 'clamped': durationMs != ms, 'opacity': opacity};
  }

  @override
  Future<void> onSafeStop() => phone.hideOverlay();
}
