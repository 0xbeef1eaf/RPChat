/// How the phone is physically held, for the camera screen.
///
/// The camera plugin tags a photo with the screen's rotation. With auto-rotate off (or a screen
/// that does not turn), a photo taken with the phone held sideways came out with upright pixels and
/// an EXIF orientation saying to turn them, so it showed on its side everywhere the tag is
/// honoured (the vision model included). The camera screen locks the capture orientation to
/// [current] before each shot instead.
///
/// Android (`HoldOrientationChannel`) reads the accelerometer while [setEnabled] is on.
library;

import 'package:flutter/services.dart';

class HoldOrientation {
  const HoldOrientation({MethodChannel channel = const MethodChannel(channelName)}) : _ch = channel;

  static const channelName = 'app.rpchat.companion/hold-orientation';

  static const platform = HoldOrientation();

  final MethodChannel _ch;

  /// On while the camera screen is open: the sensor runs only then.
  Future<void> setEnabled(bool on) async {
    try {
      await _ch.invokeMethod<void>('setEnabled', {'on': on});
    } on Object {
      // No native side (iOS, tests): captures follow the screen, as the plugin does.
    }
  }

  /// How the phone is held now; null when it lies flat or nobody knows (then follow the screen).
  Future<DeviceOrientation?> current() async {
    try {
      final angle = await _ch.invokeMethod<int>('angle');
      return orientationForAngle(angle ?? -1);
    } on Object {
      return null;
    }
  }
}

/// Android's `OrientationEventListener` angle (degrees clockwise from the natural position, 90 =
/// left side up) → the [DeviceOrientation] the camera plugin locks to. The bands are CameraX's own
/// (45° either side), and the plugin turns portraitUp, landscapeLeft, portraitDown and
/// landscapeRight into Surface rotations 0, 90, 180 and 270. A negative angle (flat, unknown) is null.
DeviceOrientation? orientationForAngle(int angle) {
  if (angle < 0) return null;
  final a = angle % 360;
  if (a >= 45 && a < 135) return DeviceOrientation.landscapeRight; // Surface.ROTATION_270
  if (a >= 135 && a < 225) return DeviceOrientation.portraitDown; // Surface.ROTATION_180
  if (a >= 225 && a < 315) return DeviceOrientation.landscapeLeft; // Surface.ROTATION_90
  return DeviceOrientation.portraitUp;
}
