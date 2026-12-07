/// "Clear memory": after the wearer sets the combination, the screen flashes a run of random
/// numbers of the same length and the speaker reads other random numbers aloud, so the real
/// combination does not stay in their head. The real code is never flashed or spoken.
library;

import 'dart:math';

import 'package:flutter/services.dart';

import 'lock_model.dart' show randomCombination;

abstract final class MemoryClearLimits {
  static const defaultMs = 20000;
  static const minMs = 10000;
  static const maxMs = 60000;

  /// How long each flashed number stays on screen.
  static const flashMs = 300;
}

/// What to show and say, made up front from a secure source.
class MemoryClearPlan {
  MemoryClearPlan._(this.flashes, this.spoken, this.durationMs);

  /// One number per [MemoryClearLimits.flashMs], in order.
  final List<String> flashes;

  /// Numbers to read aloud one after another (more than will fit; the reading stops at the end).
  final List<String> spoken;
  final int durationMs;

  factory MemoryClearPlan.make({required int digits, required String code, int durationMs = MemoryClearLimits.defaultMs, Random? random}) {
    final r = random ?? Random.secure();
    final ms = durationMs.clamp(MemoryClearLimits.minMs, MemoryClearLimits.maxMs);
    String other() {
      var n = randomCombination(digits, r);
      // Never the real one, and (for short codes) not one that differs from it in a single digit either.
      while (n == code || (digits >= 3 && _differsByOne(n, code))) {
        n = randomCombination(digits, r);
      }
      return n;
    }

    final flashes = List.generate(ms ~/ MemoryClearLimits.flashMs, (_) => other());
    // About one number every 1.5 s read aloud; double that so a quick voice never runs out.
    final spoken = List.generate((ms ~/ 1500 + 1) * 2, (_) => other());
    return MemoryClearPlan._(flashes, spoken, ms);
  }

  static bool _differsByOne(String a, String b) {
    if (a.length != b.length) return false;
    var d = 0;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) d++;
    }
    return d <= 1;
  }

  /// How a number is read: digit by digit ("4, 7, 1, 9"), so it sounds like a combination.
  static String speakable(String number) => number.split('').join(', ');
}

/// Text to speech on the phone itself (Android `TextToSpeech`, iOS `AVSpeechSynthesizer`).
abstract interface class Speech {
  /// Reads [text] aloud; completes when it has been read (or could not be). False: no voice.
  Future<bool> speak(String text);
  Future<void> stop();
}

class PlatformSpeech implements Speech {
  const PlatformSpeech();
  static const _ch = MethodChannel('app.rpchat.companion/speech');

  @override
  Future<bool> speak(String text) async {
    try {
      return await _ch.invokeMethod<bool>('speak', {'text': text}) ?? false;
    } on Object {
      return false;
    }
  }

  @override
  Future<void> stop() async {
    try {
      await _ch.invokeMethod('stop');
    } on Object {
      // Nothing was speaking.
    }
  }
}

/// No voice (tests, and platforms without one): the flashes still run.
class SilentSpeech implements Speech {
  const SilentSpeech();
  @override
  Future<bool> speak(String text) async => false;
  @override
  Future<void> stop() async {}
}
