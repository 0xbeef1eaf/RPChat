/// `voice-call`: the phone's side of `sdk.voice.call`. The server rings (`ring`) and the app shows
/// an incoming call from the character (name, picture, Answer, Decline); in the background a
/// notification says who is calling and the call screen is waiting when the app opens. Only once
/// the user answers is the microphone opened; the server then pulls what it heard a little at a
/// time (`listen`, 16-bit mono PCM) and sends the character's lines to play (`play`, `stop` when
/// the user talks over one). Hang up is on screen for the whole call; it, Stop, or driving answer
/// the next `listen` with `hungUp`. `end` closes the call from the server's side. Nothing is kept:
/// the microphone stream lives in memory and each line's file is deleted after it plays.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart';

import '../core/driving_guard.dart';
import 'ability.dart';

/// The ability name the server calls, and that `hello.abilities` offers.
const voiceCallAbility = 'voice-call';

/// The microphone rate asked for: what the server's speech to text takes.
const callSampleRate = 16000;

/// Audio kept for the server between two `listen`s; older audio is dropped.
const callBufferSeconds = 10;

/// How long past its `ms` a `listen` waits for audio before answering what it has.
const _listenSlack = Duration(milliseconds: 1500);
const _maxRing = Duration(minutes: 2);

/// How long a hung-up call waits for the server to notice before the screen closes anyway.
const _hangUpGrace = Duration(seconds: 3);

enum CallPhase { ringing, connected, ended }

/// One call, as the call screen shows it. The ability fills in what the buttons do.
class CallSession extends ChangeNotifier {
  CallSession({required this.callId, required this.characterRef, required this.name, this.picture});

  final String callId;
  final String characterRef;
  final String name;

  /// The character's picture (image bytes), when the server sent one.
  final Uint8List? picture;

  CallPhase _phase = CallPhase.ringing;
  CallPhase get phase => _phase;

  /// Why it ended ('hung-up', 'declined', 'unanswered', 'stopped', 'driving', 'microphone', …).
  String? endedReason;

  /// When the user answered.
  DateTime? answeredAt;

  void Function() _answer = () {};
  void Function() _decline = () {};
  void Function() _hangUp = () {};

  void answer() => _answer();
  void decline() => _decline();
  void hangUp() => _hangUp();

  void _set(CallPhase p) {
    _phase = p;
    notifyListeners();
  }
}

/// The call screen.
abstract interface class CallUi {
  /// Shows [call] (an incoming call, then the call in progress). The screen closes itself once
  /// the call has ended.
  void show(CallSession call);
}

/// The microphone, as a stream of 16-bit little-endian mono PCM.
abstract interface class CallMic {
  /// Asks for the microphone if needed.
  Future<bool> permitted();
  Future<Stream<Uint8List>> start(int sampleRate);
  Future<void> stop();
}

/// Plays the character's lines.
abstract interface class CallPlayer {
  Future<void> play(Uint8List wav);
  Future<void> stop();
}

class VoiceCallAbility with AbilityHooks implements Ability {
  VoiceCallAbility({
    required this.on,
    required this.allowed,
    required this.drivingGuard,
    required this.ui,
    required this.mic,
    required this.player,
    this.alert,
  });

  /// The user's switch: calls go with "characters may ask for a voice recording".
  final bool Function() on;

  /// That switch for one character.
  final bool Function(String characterRef) allowed;
  final DrivingGuard drivingGuard;

  /// The call screen; null until the app has a navigator.
  final CallUi? Function() ui;
  final CallMic mic;
  final CallPlayer player;

  /// Tells the user someone is calling when the app is not in front (a notification).
  final Future<void> Function(CallSession call)? alert;

  _Active? _active;

  /// The call ringing or in progress, if any (tests, status).
  CallSession? get current => _active?.session;

  @override
  String get name => voiceCallAbility;

  @override
  bool get enabled => on();

  /// Stop ends the call, ringing or answered.
  @override
  Future<void> onSafeStop() async {
    final a = _active;
    if (a == null) return;
    a.ring?.call({'answered': false, 'reason': 'stopped'});
    if (a.session.phase == CallPhase.connected) {
      a.hungUp = 'stopped';
      a.wake();
      await _closeAudio(a);
      Timer(_hangUpGrace, () => unawaited(_finish(a, 'stopped')));
    } else {
      await _finish(a, 'stopped');
    }
  }

  @override
  Future<Object?> call(String method, Map<String, Object?> args) async {
    final callId = args['callId'];
    if (callId is! String || callId.isEmpty) throw const AbilityError(ErrorCodes.invalidArgument, 'voice-call expects a callId');
    switch (method) {
      case 'ring':
        return _ring(callId, args);
      case 'listen':
        final ms = args['ms'];
        return _listen(callId, ms is num ? ms.toInt().clamp(50, 5000) : 300);
      case 'play':
        final a = _mine(callId);
        if (a == null || a.session.phase != CallPhase.connected) return false;
        final wav = args['wav'];
        final Uint8List bytes;
        try {
          bytes = base64Decode(wav is String ? wav : '');
        } on FormatException {
          throw const AbilityError(ErrorCodes.invalidArgument, 'voice-call.play expects a wav');
        }
        if (bytes.length < 44) throw const AbilityError(ErrorCodes.invalidArgument, 'voice-call.play expects a wav');
        unawaited(player.play(bytes).catchError((Object _) {}));
        return true;
      case 'stop':
        if (_mine(callId) != null) await player.stop().catchError((Object _) {});
        return true;
      case 'end':
        final a = _mine(callId);
        if (a == null) return false;
        final reason = args['reason'];
        await _finish(a, reason is String ? reason : 'ended');
        return true;
      default:
        throw AbilityError(ErrorCodes.capabilityUnknown, 'no method "$method" in $name');
    }
  }

  _Active? _mine(String callId) => _active?.session.callId == callId ? _active : null;

  Future<Object?> _ring(String callId, Map<String, Object?> args) {
    if (!on()) throw const AbilityError(ErrorCodes.permissionDenied, 'calls are switched off on the phone');
    final ref = args['characterRef'];
    final characterRef = ref is String ? ref : '';
    if (characterRef.isNotEmpty && !allowed(characterRef)) {
      throw const AbilityError(ErrorCodes.permissionDenied, 'calls are switched off for this character', details: {'reason': 'ability-off'});
    }
    drivingGuard.check(name);
    if (_active != null) throw const AbilityError(ErrorCodes.capabilityFailed, 'a call is already in progress on this phone', details: {'reason': 'busy'});
    final screen = ui();
    if (screen == null) throw const AbilityError(ErrorCodes.capabilityFailed, 'the call screen is not ready', details: {'reason': 'no-screen'});
    final rawName = args['name'];
    final session = CallSession(
      callId: callId,
      characterRef: characterRef,
      name: rawName is String && rawName.trim().isNotEmpty ? rawName.trim() : 'Your character',
      picture: pictureFrom(args['picture']),
    );
    final timeoutMs = args['timeoutMs'];
    final timeout = Duration(milliseconds: timeoutMs is num ? timeoutMs.toInt() : 45000);
    final a = _Active(session);
    _active = a;
    final done = Completer<Map<String, Object?>>();
    a.ring = (answer) {
      a.ring = null;
      a.ringTimer?.cancel();
      if (!done.isCompleted) done.complete(answer);
    };
    a.ringTimer = Timer(timeout > _maxRing ? _maxRing : timeout, () {
      a.ring?.call({'answered': false, 'reason': 'timeout'});
      unawaited(_finish(a, 'unanswered'));
    });
    session._answer = () => unawaited(_answer(a));
    session._decline = () {
      if (_active != a || session.phase != CallPhase.ringing) return;
      a.ring?.call({'answered': false, 'reason': 'declined'});
      unawaited(_finish(a, 'declined'));
    };
    session._hangUp = () {
      if (_active != a) return;
      if (session.phase == CallPhase.ringing) return session._decline();
      a.hungUp ??= 'hung-up';
      a.wake();
      unawaited(_closeAudio(a));
      // The server asks again within a moment; if it does not, the screen still closes.
      Timer(_hangUpGrace, () => unawaited(_finish(a, a.hungUp ?? 'hung-up')));
    };
    screen.show(session);
    if (alert case final alert?) unawaited(alert(session).catchError((Object _) {}));
    return done.future;
  }

  Future<void> _answer(_Active a) async {
    if (_active != a || a.session.phase != CallPhase.ringing) return;
    if (drivingGuard.active || !await mic.permitted().catchError((Object _) => false)) {
      final why = drivingGuard.active ? 'driving' : 'microphone';
      a.ring?.call({'answered': false, 'reason': why});
      await _finish(a, why);
      return;
    }
    if (_active != a) return;
    try {
      final stream = await mic.start(callSampleRate);
      a.mic = stream.listen((bytes) => _push(a, bytes), onError: (Object _) {
        a.hungUp ??= 'microphone';
        a.wake();
      });
    } on Object {
      a.ring?.call({'answered': false, 'reason': 'microphone'});
      await _finish(a, 'microphone');
      return;
    }
    if (_active != a) {
      await _closeAudio(a);
      return;
    }
    a.session.answeredAt = DateTime.now();
    a.session._set(CallPhase.connected);
    a.ring?.call({'answered': true});
  }

  void _push(_Active a, Uint8List bytes) {
    if (_active != a || a.session.phase != CallPhase.connected || bytes.isEmpty) return;
    a.parts.add(bytes);
    a.bytes += bytes.length;
    const keep = callBufferSeconds * callSampleRate * 2;
    while (a.parts.length > 1 && a.bytes - a.parts.first.length >= keep) {
      a.bytes -= a.parts.removeAt(0).length;
    }
    a.wake();
  }

  Future<Object?> _listen(String callId, int ms) async {
    final a = _mine(callId);
    if (a == null) return {'hungUp': true};
    if (drivingGuard.active && a.session.phase == CallPhase.connected) a.hungUp ??= 'driving';
    final need = callSampleRate * 2 * ms ~/ 1000;
    if (a.session.phase == CallPhase.connected && a.hungUp == null && a.bytes < need) {
      final waited = Completer<void>();
      late final Timer timer;
      void check() {
        if (a.bytes >= need || a.hungUp != null || _active != a) {
          a.waiters.remove(check);
          timer.cancel();
          if (!waited.isCompleted) waited.complete();
        }
      }

      timer = Timer(Duration(milliseconds: ms) + _listenSlack, () {
        a.waiters.remove(check);
        if (!waited.isCompleted) waited.complete();
      });
      a.waiters.add(check);
      await waited.future;
    }
    if (a.hungUp != null || _active != a) {
      final why = a.hungUp ?? 'ended';
      if (_active == a) await _finish(a, why);
      return {'hungUp': true, 'reason': why};
    }
    final out = BytesBuilder(copy: false);
    for (final p in a.parts) {
      out.add(p);
    }
    a.parts.clear();
    a.bytes = 0;
    return {'pcm': base64Encode(out.takeBytes()), 'sampleRate': callSampleRate};
  }

  Future<void> _closeAudio(_Active a) async {
    final sub = a.mic;
    a.mic = null;
    await sub?.cancel();
    if (sub != null) await mic.stop().catchError((Object _) {});
    await player.stop().catchError((Object _) {});
  }

  Future<void> _finish(_Active a, String reason) async {
    if (_active != a) return;
    _active = null;
    a.ringTimer?.cancel();
    a.wake();
    a.session.endedReason = reason;
    a.session._set(CallPhase.ended);
    await _closeAudio(a);
  }
}

/// The picture of a `ring` (a data: URL), as image bytes; null when there is none or it is not one.
Uint8List? pictureFrom(Object? raw) {
  if (raw is! String || !raw.startsWith('data:image/')) return null;
  final comma = raw.indexOf(',');
  if (comma < 0 || !raw.substring(0, comma).endsWith(';base64')) return null;
  try {
    return base64Decode(raw.substring(comma + 1));
  } on FormatException {
    return null;
  }
}

class _Active {
  _Active(this.session);
  final CallSession session;
  void Function(Map<String, Object?> answer)? ring;
  Timer? ringTimer;
  StreamSubscription<Uint8List>? mic;
  final List<Uint8List> parts = [];
  int bytes = 0;
  String? hungUp;
  final Set<void Function()> waiters = {};

  void wake() {
    for (final w in [...waiters]) {
      w();
    }
  }
}
