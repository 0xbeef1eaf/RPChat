// `voice-call` (sdk.voice.call) on the phone: ringing, answering, the microphone handed out by
// `listen`, playback, hanging up, Stop and driving, against a fake microphone, player and screen;
// then the call screen itself.
import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:companion/src/abilities/ability.dart';
import 'package:companion/src/abilities/voice_call.dart';
import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/ui/call_screen.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

class FakeMic implements CallMic {
  bool allow = true;
  StreamController<Uint8List>? live;
  int starts = 0;

  @override
  Future<bool> permitted() async => allow;

  @override
  Future<Stream<Uint8List>> start(int sampleRate) async {
    starts++;
    live = StreamController<Uint8List>();
    return live!.stream;
  }

  @override
  Future<void> stop() async {
    await live?.close();
    live = null;
  }

  void say(int ms) => live?.add(Uint8List(callSampleRate * 2 * ms ~/ 1000));
}

class FakePlayer implements CallPlayer {
  final log = <String>[];
  @override
  Future<void> play(Uint8List wav) async => log.add('play:${wav.length}');
  @override
  Future<void> stop() async => log.add('stop');
}

class FakeUi implements CallUi {
  final shown = <CallSession>[];
  @override
  void show(CallSession call) => shown.add(call);
}

void main() {
  late FakeMic mic;
  late FakePlayer player;
  late FakeUi ui;
  late DrivingGuard guard;
  late VoiceCallAbility ability;
  var on = true;

  setUp(() {
    mic = FakeMic();
    player = FakePlayer();
    ui = FakeUi();
    guard = DrivingGuard();
    on = true;
    ability = VoiceCallAbility(on: () => on, allowed: (ref) => ref != 'p/off', drivingGuard: guard, ui: () => ui, mic: mic, player: player);
  });

  Future<Object?> ring({String ref = 'p/luna', int timeoutMs = 45000, bool picture = true}) => ability.call('ring', {
        'callId': 'c1',
        'characterRef': ref,
        'name': 'Luna',
        if (picture) 'picture': 'data:image/png;base64,AQID',
        'timeoutMs': timeoutMs,
      });

  test('rings, answers, streams the microphone, plays and hangs up', () async {
    final ringing = ring();
    expect(ui.shown.single.name, 'Luna');
    expect(ui.shown.single.picture, [1, 2, 3]);
    expect(mic.starts, 0, reason: 'nothing listens before the answer');
    ui.shown.single.answer();
    expect(await ringing, {'answered': true});
    expect(ui.shown.single.phase, CallPhase.connected);

    final heard = ability.call('listen', {'callId': 'c1', 'ms': 300});
    mic.say(100);
    mic.say(250);
    final got = await heard as Map<String, Object?>;
    expect(got['sampleRate'], callSampleRate);
    expect(base64Decode(got['pcm'] as String).length, callSampleRate * 2 * 350 ~/ 1000);

    expect(await ability.call('play', {'callId': 'c1', 'wav': base64Encode(Uint8List(100))}), true);
    await ability.call('stop', {'callId': 'c1'});
    expect(player.log, ['play:100', 'stop']);

    final waiting = ability.call('listen', {'callId': 'c1', 'ms': 300});
    ui.shown.single.hangUp();
    expect(await waiting, {'hungUp': true, 'reason': 'hung-up'});
    expect(ui.shown.single.phase, CallPhase.ended);
    expect(ui.shown.single.endedReason, 'hung-up');
    expect(mic.live, isNull, reason: 'the microphone is closed');
    expect(ability.current, isNull);
  });

  test('declines, times out, refuses a second call and switched-off characters', () {
    fakeAsync((async) {
      Object? first;
      unawaited(ring().then((v) => first = v));
      expect(() => ability.call('ring', {'callId': 'c2', 'characterRef': 'p/luna'}), throwsA(isA<AbilityError>()));
      ui.shown.single.decline();
      async.flushMicrotasks();
      expect(first, {'answered': false, 'reason': 'declined'});
      expect(ui.shown.single.endedReason, 'declined');

      Object? second;
      unawaited(ring(timeoutMs: 45000).then((v) => second = v));
      async.elapse(const Duration(seconds: 45));
      expect(second, {'answered': false, 'reason': 'timeout'});
      expect(ui.shown.last.endedReason, 'unanswered');
    });
    expect(() => ring(ref: 'p/off'), throwsA(isA<AbilityError>().having((e) => e.code, 'code', ErrorCodes.permissionDenied)));
    on = false;
    expect(ability.enabled, false);
  });

  test('refuses to ring while driving, and ends a call when driving starts', () async {
    guard.update(true);
    expect(() => ring(), throwsA(isA<AbilityError>().having((e) => e.details?['reason'], 'reason', 'driving')));
    guard.update(false);
    final ringing = ring();
    ui.shown.single.answer();
    await ringing;
    guard.update(true);
    expect(await ability.call('listen', {'callId': 'c1', 'ms': 300}), {'hungUp': true, 'reason': 'driving'});
    expect(ui.shown.single.endedReason, 'driving');
  });

  test('without the microphone the answer is a refusal', () async {
    mic.allow = false;
    final ringing = ring();
    ui.shown.single.answer();
    expect(await ringing, {'answered': false, 'reason': 'microphone'});
  });

  test('Stop and the server end the call', () async {
    var ringing = ring();
    ui.shown.single.answer();
    await ringing;
    await ability.call('end', {'callId': 'c1', 'reason': 'time-limit'});
    expect(ui.shown.single.endedReason, 'time-limit');
    expect(await ability.call('listen', {'callId': 'c1'}), {'hungUp': true});

    ringing = ring();
    await ability.onSafeStop();
    expect(await ringing, {'answered': false, 'reason': 'stopped'});
    expect(ui.shown.last.endedReason, 'stopped');
  });

  test('keeps only the last seconds of audio', () async {
    final ringing = ring();
    ui.shown.single.answer();
    await ringing;
    for (var i = 0; i < callBufferSeconds + 3; i++) {
      mic.say(1000);
    }
    await Future<void>.delayed(Duration.zero);
    final got = await ability.call('listen', {'callId': 'c1', 'ms': 300}) as Map<String, Object?>;
    expect(base64Decode(got['pcm'] as String).length, callBufferSeconds * callSampleRate * 2);
  });

  test('reads a picture only from an image data: URL', () {
    expect(pictureFrom('data:image/png;base64,AQID'), [1, 2, 3]);
    expect(pictureFrom('https://example.com/a.png'), isNull);
    expect(pictureFrom('data:image/png;base64,***'), isNull);
  });

  testWidgets('the call screen: Answer and Decline, then Hang up, then it closes', (tester) async {
    final nav = GlobalKey<NavigatorState>();
    ability = VoiceCallAbility(on: () => true, allowed: (_) => true, drivingGuard: guard, ui: () => NavigatorCallUi(nav), mic: mic, player: player);
    await tester.pumpWidget(MaterialApp(navigatorKey: nav, home: const Scaffold(body: Text('home'))));
    final ringing = ring(picture: false);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('call-name')), findsOneWidget);
    expect(find.text('is calling…'), findsOneWidget);
    expect(find.byKey(const Key('call-hangup')), findsNothing);

    await tester.tap(find.byKey(const Key('call-answer')));
    await tester.pump();
    expect(await ringing, {'answered': true});
    await tester.pump();
    expect(find.byKey(const Key('call-hangup')), findsOneWidget);
    expect(find.byKey(const Key('call-answer')), findsNothing);

    await tester.tap(find.byKey(const Key('call-hangup')));
    await tester.pump();
    expect(await ability.call('listen', {'callId': 'c1'}), {'hungUp': true, 'reason': 'hung-up'});
    await tester.pump();
    expect(find.text('Call ended'), findsOneWidget);
    await tester.pump(callEndedShownFor);
    await tester.pumpAndSettle();
    expect(find.text('home'), findsOneWidget);
    expect(find.byKey(const Key('call-name')), findsNothing);
    // The grace timer of the hang-up has nothing left to close.
    await tester.pump(const Duration(seconds: 3));
  });
}
