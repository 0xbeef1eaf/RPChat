/// The phone's volume keys as a shutter, while the camera screen asks for them. Bluetooth selfie
/// remotes send volume-up, so they work the same way.
///
/// Android (`MainActivity.dispatchKeyEvent`) keeps the keys from changing the volume only while
/// [setEnabled] is on, and sends each press here as `press { key: "up" | "down" }`.
library;

import 'dart:async';

import 'package:flutter/services.dart';

class VolumeKeys {
  VolumeKeys({MethodChannel channel = const MethodChannel(channelName)}) : _ch = channel {
    _ch.setMethodCallHandler(_onCall);
  }

  static const channelName = 'app.rpchat.companion/volume-keys';

  /// The app's one instance (made when the camera screen first opens).
  static final VolumeKeys platform = VolumeKeys();

  final MethodChannel _ch;
  final _presses = StreamController<String>.broadcast();

  /// "up" or "down", once per press (held keys do not repeat).
  Stream<String> get presses => _presses.stream;

  /// On: the keys are a shutter and do not change the volume. Off: they work as usual.
  Future<void> setEnabled(bool on) async {
    try {
      await _ch.invokeMethod<void>('setEnabled', {'on': on});
    } on Object {
      // No native side (iOS, tests): the keys stay the volume keys.
    }
  }

  Future<Object?> _onCall(MethodCall call) async {
    if (call.method != 'press') return null;
    final args = call.arguments;
    final key = args is Map ? args['key'] : null;
    _presses.add(key == 'down' ? 'down' : 'up');
    return null;
  }
}
