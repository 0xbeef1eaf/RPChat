// The media-control ability: the phone's music player (sdk.media.control / openUri with device "phone").
import 'package:companion/src/abilities/media_control.dart';
import 'package:companion/src/core/calls.dart';
import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/device/media_remote.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/fakes.dart';

class FakeRemote implements MediaRemote {
  MediaRemoteResult answer = MediaRemoteResult.ok;
  MediaOpenResult openAnswer = MediaOpenResult.ok;
  Map<String, Object?>? playing = {'title': 'Song B', 'status': 'playing', 'app': 'Spotify'};
  final List<(String, double?)> sent = [];
  final List<String> opened = [];

  @override
  Future<MediaRemoteResult> control(String action, double? value) async {
    sent.add((action, value));
    return answer;
  }

  @override
  Future<Map<String, Object?>?> nowPlaying() async => playing;

  @override
  Future<MediaOpenResult> open(String uri) async {
    opened.add(uri);
    return openAnswer;
  }
}

void main() {
  late FakeRemote remote;
  late FakePhone phone;
  late DrivingGuard guard;
  var on = true;
  final slept = <Duration>[];

  MediaControlAbility ability() => MediaControlAbility(remote: remote, phone: phone, on: () => on, drivingGuard: guard, sleep: (d) async => slept.add(d));
  Matcher code(String c, [String? reason]) => throwsA(isA<AbilityError>()
      .having((e) => e.code, 'code', c)
      .having((e) => e.details?['reason'], 'reason', reason ?? anything));

  setUp(() {
    remote = FakeRemote();
    phone = FakePhone();
    guard = DrivingGuard();
    on = true;
    slept.clear();
  });

  test('sends the action, waits for the player and answers with what plays', () async {
    final r = await ability().call('control', {'action': 'next', 'settleMs': 250});
    expect(remote.sent, [('next', null)]);
    expect(slept, [const Duration(milliseconds: 250)]);
    expect(r, {'nowPlaying': {'title': 'Song B', 'status': 'playing', 'app': 'Spotify'}});
    await ability().call('control', {'action': 'volume', 'value': 0.4});
    expect(remote.sent.last, ('volume', 0.4));
  });

  test('no player, no access, bad arguments and a call are refused', () async {
    remote.answer = MediaRemoteResult.noSession;
    await expectLater(ability().call('control', {'action': 'play'}), code(ErrorCodes.notFound));
    remote.answer = MediaRemoteResult.noAccess;
    await expectLater(ability().call('control', {'action': 'play'}), code(ErrorCodes.permissionDenied, 'notification-access'));
    remote.answer = MediaRemoteResult.ok;
    await expectLater(ability().call('control', {'action': 'rewind'}), code(ErrorCodes.invalidArgument));
    await expectLater(ability().call('control', {'action': 'volume'}), code(ErrorCodes.invalidArgument));
    await expectLater(ability().call('control', {'action': 'volume', 'value': 2}), code(ErrorCodes.invalidArgument));
    phone.calling = true;
    await expectLater(ability().call('control', {'action': 'play'}), code(ErrorCodes.permissionDenied, 'on-call'));
    expect(remote.sent, hasLength(2), reason: 'nothing is sent during a call');
  });

  test('switched off: not offered, and refused', () async {
    on = false;
    expect(ability().enabled, isFalse);
    await expectLater(ability().call('control', {'action': 'pause'}), code(ErrorCodes.permissionDenied, 'ability-off'));
  });

  test('opens only music links, and not while driving, on a call or from the background', () async {
    expect(await ability().call('open', {'uri': 'spotify:playlist:37i9dQZF1DX4sWSpwq3LiO'}), {'opened': true});
    await ability().call('open', {'uri': 'https://artist.bandcamp.com/album/x'});
    expect(remote.opened, ['spotify:playlist:37i9dQZF1DX4sWSpwq3LiO', 'https://artist.bandcamp.com/album/x']);
    for (final bad in ['https://evil.example/x', 'http://open.spotify.com/x', 'spotify:track:a b', 'https://user@open.spotify.com/x', 'intent://x']) {
      await expectLater(ability().call('open', {'uri': bad}), code(ErrorCodes.invalidArgument), reason: bad);
    }
    remote.openAnswer = MediaOpenResult.background;
    await expectLater(ability().call('open', {'uri': 'spotify:track:1'}), code(ErrorCodes.capabilityFailed, 'background'));
    remote.openAnswer = MediaOpenResult.noApp;
    await expectLater(ability().call('open', {'uri': 'spotify:track:1'}), code(ErrorCodes.capabilityFailed, 'no-app'));
    guard.update(true);
    await expectLater(ability().call('open', {'uri': 'spotify:track:1'}), code(ErrorCodes.permissionDenied, 'driving'));
    // Pausing stays allowed while driving.
    expect(await ability().call('control', {'action': 'pause'}), isA<Map>());
  });
}
