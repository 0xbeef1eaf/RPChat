// The `audio` ability: its rules (headphones, silent mode, the volume cap, driving, Stop), the
// player sequencing (fades, timers, playlists, crossfade, skipping), and the hash cache.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:companion/src/abilities/ability.dart';
import 'package:companion/src/abilities/audio.dart';
import 'package:companion/src/audio/audio_cache.dart';
import 'package:companion/src/audio/audio_play.dart';
import 'package:companion/src/audio/audio_platform.dart';
import 'package:companion/src/chat/blob_cache.dart';
import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/core/settings.dart';
import 'package:cryptography/cryptography.dart';
import 'package:fake_async/fake_async.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

class FakePlayer implements TrackPlayer {
  FakePlayer(this.lengths);
  final Map<String, Duration?> lengths;
  String? path;
  bool playing = false;
  bool looping = false;
  bool disposed = false;
  final List<double> volumes = [];
  final _done = StreamController<void>.broadcast(sync: true);

  double get volume => volumes.isEmpty ? 1 : volumes.last;

  @override
  Future<Duration?> load(String path) async {
    if (path.contains('broken')) throw Exception('cannot open');
    this.path = path;
    return lengths[path];
  }

  @override
  Future<void> play() async => playing = true;
  @override
  Future<void> setVolume(double volume) async => volumes.add(volume);
  @override
  Future<void> setLooping(bool on) async => looping = on;
  @override
  Stream<void> get completed => _done.stream;
  @override
  Future<void> dispose() async {
    disposed = true;
    playing = false;
  }

  void complete() => _done.add(null);
}

class FakeRoute implements AudioRoute {
  bool headphonesIn = true;
  RingerMode mode = RingerMode.normal;
  final noisy$ = StreamController<void>.broadcast(sync: true);
  @override
  Future<bool> headphones() async => headphonesIn;
  @override
  Future<RingerMode> ringer() async => mode;
  @override
  Stream<void> get noisy => noisy$.stream;
}

class FakeAudio implements AudioPlatform {
  final Map<String, Duration?> lengths = {};
  final List<FakePlayer> players = [];
  @override
  final FakeRoute route = FakeRoute();
  @override
  TrackPlayer newPlayer() {
    final p = FakePlayer(lengths);
    players.add(p);
    return p;
  }

  List<FakePlayer> get live => players.where((p) => !p.disposed).toList();
}

String hexOf(List<int> bytes) => bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();

Future<String> sha(List<int> bytes) async => hexOf((await Sha256().hash(bytes)).bytes);

void main() {
  group('AudioPlay', () {
    late FakeAudio audio;
    late List<int> tracks;
    late List<AudioEndReason> ended;
    setUp(() {
      audio = FakeAudio();
      tracks = [];
      ended = [];
    });

    AudioPlay make({
      int count = 1,
      bool playlist = false,
      bool loop = false,
      Duration fadeIn = Duration.zero,
      Duration fadeOut = Duration.zero,
      Duration? duration,
      Duration crossfade = Duration.zero,
      Set<int> broken = const {},
      double volume = 0.8,
    }) =>
        AudioPlay(
          playId: 'p1',
          count: count,
          fileFor: (i) async => broken.contains(i) ? '/broken$i' : '/t$i.mp3',
          newPlayer: audio.newPlayer,
          volume: volume,
          playlist: playlist,
          loop: loop,
          fadeIn: fadeIn,
          fadeOut: fadeOut,
          duration: duration,
          crossfade: crossfade,
          onTrack: tracks.add,
          onEnded: ended.add,
        );

    test('a sound plays at its volume and ends', () async {
      final p = make();
      await p.start();
      final pl = audio.players.single;
      expect(pl.playing, isTrue);
      expect(pl.volume, 0.8);
      expect(tracks, [0]);
      pl.complete();
      await pumpEventQueue();
      expect(ended, [AudioEndReason.ended]);
      expect(pl.disposed, isTrue);
    });

    test('a loop repeats in the player until durationMs, fading out over the last fadeOutMs', () {
      fakeAsync((fa) {
        final p = make(loop: true, duration: const Duration(seconds: 10), fadeOut: const Duration(seconds: 2));
        p.start();
        fa.flushMicrotasks();
        final pl = audio.players.single;
        expect(pl.looping, isTrue);
        fa.elapse(const Duration(seconds: 8));
        expect(pl.volume, 0.8);
        fa.elapse(const Duration(seconds: 1));
        expect(pl.volume, closeTo(0.4, 0.05));
        fa.elapse(const Duration(seconds: 1));
        fa.flushMicrotasks();
        expect(ended, [AudioEndReason.timeout]);
        expect(pl.disposed, isTrue);
      });
    });

    test('fades in, and fades out before the end of the file', () {
      fakeAsync((fa) {
        audio.lengths['/t0.mp3'] = const Duration(seconds: 6);
        make(fadeIn: const Duration(seconds: 1), fadeOut: const Duration(seconds: 2)).start();
        fa.flushMicrotasks();
        final pl = audio.players.single;
        expect(pl.volumes.first, 0);
        fa.elapse(const Duration(seconds: 1));
        expect(pl.volume, closeTo(0.8, 0.001));
        fa.elapse(const Duration(seconds: 3));
        expect(pl.volume, closeTo(0.8, 0.001));
        fa.elapse(const Duration(seconds: 2));
        expect(pl.volume, closeTo(0, 0.001));
      });
    });

    test('a playlist preloads the next track, plays in order, and ends after the last', () async {
      final p = make(count: 3, playlist: true);
      await p.start();
      await pumpEventQueue();
      expect(audio.players, hasLength(2), reason: 'the next track is loaded while the first plays');
      audio.players[0].complete();
      await pumpEventQueue();
      expect(audio.players[1].playing, isTrue);
      audio.players[1].complete();
      await pumpEventQueue();
      audio.players[2].complete();
      await pumpEventQueue();
      expect(tracks, [0, 1, 2]);
      expect(ended, [AudioEndReason.ended]);
      expect(audio.live, isEmpty);
    });

    test('a looping playlist wraps around; a broken track is skipped; a lap of failures is an error', () async {
      final p = make(count: 3, playlist: true, loop: true, broken: {1});
      await p.start();
      for (var i = 0; i < 3; i++) {
        await pumpEventQueue();
        audio.live.firstWhere((x) => x.playing).complete();
      }
      await pumpEventQueue();
      expect(tracks, [0, 2, 0, 2]);
      expect(ended, isEmpty);
      await p.stop(AudioEndReason.stopped);
      expect(ended, [AudioEndReason.stopped]);
      await pumpEventQueue(); // the preloaded next track is let go too
      expect(audio.live, isEmpty);

      ended.clear();
      final q = make(count: 2, playlist: true, broken: {1});
      await q.start();
      await pumpEventQueue();
      audio.live.firstWhere((x) => x.playing).complete();
      await pumpEventQueue();
      expect(ended, [AudioEndReason.error]);
    });

    test('crossfade starts the next track before the end, fading one in and the other out', () {
      fakeAsync((fa) {
        audio.lengths['/t0.mp3'] = const Duration(seconds: 10);
        audio.lengths['/t1.mp3'] = const Duration(seconds: 10);
        make(count: 2, playlist: true, crossfade: const Duration(seconds: 2)).start();
        fa.flushMicrotasks();
        final a = audio.players[0];
        final b = audio.players[1];
        expect(b.playing, isFalse);
        fa.elapse(const Duration(seconds: 8));
        fa.flushMicrotasks();
        expect(b.playing, isTrue);
        expect(tracks, [0, 1]);
        fa.elapse(const Duration(seconds: 1));
        expect(a.volume, closeTo(0.4, 0.05));
        expect(b.volume, closeTo(0.4, 0.05));
        fa.elapse(const Duration(seconds: 1));
        fa.flushMicrotasks();
        expect(a.disposed, isTrue);
        expect(b.volume, closeTo(0.8, 0.001));
        b.complete();
        fa.flushMicrotasks();
        expect(ended, [AudioEndReason.ended]);
      });
    });

    test('a track too short for the crossfade hands over at its end', () {
      fakeAsync((fa) {
        audio.lengths['/t0.mp3'] = const Duration(seconds: 3);
        make(count: 2, playlist: true, crossfade: const Duration(seconds: 2)).start();
        fa.flushMicrotasks();
        fa.elapse(const Duration(seconds: 5));
        expect(audio.players[1].playing, isFalse);
        audio.players[0].complete();
        fa.flushMicrotasks();
        expect(audio.players[1].playing, isTrue);
      });
    });

    test('a first track that cannot open throws and reports nothing', () async {
      final p = make(broken: {0});
      await expectLater(p.start(), throwsException);
      expect(ended, isEmpty);
      expect(audio.live, isEmpty);
    });
  });

  group('AudioAbility', () {
    late Directory tmp;
    late FakeAudio audio;
    late List<EventData> events;
    late AudioCache cache;
    var on = true;
    var speaker = false;
    var cap = 0.5;
    final guard = DrivingGuard();
    late AudioAbility ability;
    late Map<String, Object?> track;

    setUp(() async {
      tmp = await Directory.systemTemp.createTemp('audio-test');
      audio = FakeAudio();
      events = [];
      on = true;
      speaker = false;
      cap = 0.5;
      guard.update(false);
      cache = AudioCache(Directory('${tmp.path}/audio'), BlobCache(Directory('${tmp.path}/blobs')));
      final bytes = utf8.encode('ID3 a song');
      track = {'blob': 'offer:1', 'sha256': await sha(bytes), 'size': bytes.length, 'mime': 'audio/mpeg'};
      // Already cached by hash: nothing is fetched.
      final f = cache.fileOf(TrackRef(blob: 'offer:1', sha256: track['sha256']! as String, size: bytes.length, mime: 'audio/mpeg'));
      await f.parent.create(recursive: true);
      await f.writeAsBytes(bytes);
      ability = AudioAbility(
        platform: audio,
        cache: cache,
        rules: AudioRules(on: () => on, speakerAllowed: () => speaker, volumeCap: () => cap),
        driving: guard,
        sendEvent: (e) async => events.add(e),
      );
    });
    tearDown(() async {
      await ability.dispose();
      await tmp.delete(recursive: true);
    });

    Future<Object?> play([Map<String, Object?> extra = const {}]) => ability.call('play', {'playId': 'p1', 'track': track, ...extra});
    Future<AbilityError> refused([Map<String, Object?> extra = const {}]) async {
      try {
        await play(extra);
      } on AbilityError catch (e) {
        return e;
      }
      fail('it played');
    }

    List<String> names() => [for (final e in events) '${e.name.wire} ${jsonEncode(e.toJson())}'];

    test('plays with headphones, capped to the user\'s volume, and reports the track', () async {
      final r = await play({'volume': 0.9});
      expect(r, {'playing': true, 'playId': 'p1', 'volume': 0.5, 'route': 'headphones'});
      expect(audio.players.single.volume, 0.5);
      expect(audio.players.single.path, cache.fileOf(TrackRef(blob: 'x', sha256: track['sha256']! as String, size: 0, mime: 'audio/mpeg')).path);
      expect(names(), ['audio-track {"playId":"p1","index":0}']);
      expect(ability.enabled, isTrue);
    });

    test('the sensors\' headphone state wins over audio_session when known', () async {
      bool? sensed;
      final hinted = AudioAbility(
        platform: audio,
        cache: cache,
        rules: AudioRules(on: () => true, speakerAllowed: () => false, volumeCap: () => 1),
        driving: DrivingGuard(),
        sendEvent: (e) async => events.add(e),
        headphonesHint: () => sensed,
      );
      sensed = false; // the route says yes, the sensors say no
      await expectLater(hinted.call('play', {'playId': 'h1', 'track': track}), throwsA(isA<AbilityError>()));
      sensed = null; // unknown: audio_session decides
      expect(await hinted.call('play', {'playId': 'h1', 'track': track}), containsPair('route', 'headphones'));
      await hinted.dispose();
    });

    test('without headphones: refused unless the speaker is allowed', () async {
      audio.route.headphonesIn = false;
      final e = await refused();
      expect(e.code, ErrorCodes.capabilityFailed);
      expect(e.details, {'reason': 'headphones'});
      expect(audio.players, isEmpty);
      speaker = true;
      expect(await play(), containsPair('route', 'speaker'));
    });

    test('silent or vibrate mode: only with headphones, even when the speaker is allowed', () async {
      speaker = true;
      audio.route.headphonesIn = false;
      for (final m in [RingerMode.silent, RingerMode.vibrate]) {
        audio.route.mode = m;
        expect((await refused()).details, {'reason': 'silent'});
      }
      audio.route.headphonesIn = true;
      expect(await play(), containsPair('route', 'headphones'));
    });

    test('refused while driving and when switched off', () async {
      guard.update(true);
      final e = await refused();
      expect(e.code, ErrorCodes.permissionDenied);
      expect(e.details, {'reason': 'driving', 'ability': 'audio'});
      // Stopping and asking still work while driving.
      guard.checkListed('audio', 'stop'); // the router's check lets stop through
      guard.checkListed('audio', 'status');
      expect(await ability.call('stop', {}), {'stopped': 0});
      expect((await ability.call('status', {}) as Map)['driving'], isTrue);
      guard.update(false);
      on = false;
      expect((await refused()).code, ErrorCodes.permissionDenied);
      expect(ability.enabled, isFalse);
    });

    test('Stop ends every play at once', () async {
      await play();
      await ability.call('play', {'playId': 'p2', 'track': track, 'loop': true});
      expect(audio.live, hasLength(2));
      await ability.onSafeStop();
      expect(audio.live, isEmpty);
      expect(names().where((n) => n.startsWith('audio-ended')), [
        'audio-ended {"playId":"p1","reason":"stopped"}',
        'audio-ended {"playId":"p2","reason":"stopped"}',
      ]);
      expect(ability.playing, isEmpty);
    });

    test('unplugged headphones stop it unless the speaker is allowed', () async {
      await play();
      speaker = true;
      audio.route.noisy$.add(null);
      await pumpEventQueue();
      expect(audio.live, hasLength(1));
      speaker = false;
      audio.route.noisy$.add(null);
      await pumpEventQueue();
      expect(audio.live, isEmpty);
      expect(names().last, 'audio-ended {"playId":"p1","reason":"headphones"}');
    });

    test('stop one by id, status, and the argument checks', () async {
      await play();
      final s = await ability.call('status', {}) as Map;
      expect(s['plays'], [
        {'playId': 'p1', 'index': 0, 'count': 1},
      ]);
      expect(s['headphones'], isTrue);
      expect(s['volumeCap'], 0.5);
      expect(await ability.call('stop', {'playId': 'nope'}), {'stopped': 0});
      expect(await ability.call('stop', {'playId': 'p1'}), {'stopped': 1});
      Future<String> bad(Map<String, Object?> a, [String m = 'play']) async {
        try {
          await ability.call(m, a);
        } on AbilityError catch (e) {
          return e.code;
        }
        return 'ok';
      }

      expect(await bad({'playId': 'p', 'track': {...track, 'sha256': 'XYZ'}}), ErrorCodes.invalidArgument);
      expect(await bad({'playId': 'p', 'track': track, 'volume': 2}), ErrorCodes.invalidArgument);
      expect(await bad({'playId': 'p', 'track': track, 'fadeOutMs': 99999}), ErrorCodes.invalidArgument);
      expect(await bad({'playId': 'p', 'tracks': []}, 'playlist'), ErrorCodes.invalidArgument);
      expect(await bad({}, 'rewind'), ErrorCodes.capabilityUnknown);
    });

    test('a playlist reports every track and its end', () async {
      final r = await ability.call('playlist', {
        'playId': 'pl',
        'tracks': [track, track],
        'volume': 0.3,
      });
      expect(r, containsPair('volume', 0.3));
      // Each step waits for the event it causes: the next track's player may start before the
      // last one is disposed, so the newest playing player is the one to finish.
      Future<void> until(int count) async {
        for (var i = 0; i < 500 && names().length < count; i++) {
          await Future<void>.delayed(const Duration(milliseconds: 2));
        }
      }

      await until(1);
      audio.live.lastWhere((p) => p.playing).complete();
      await until(2);
      audio.live.lastWhere((p) => p.playing).complete();
      await until(3);
      expect(names(), [
        'audio-track {"playId":"pl","index":0}',
        'audio-track {"playId":"pl","index":1}',
        'audio-ended {"playId":"pl","reason":"ended"}',
      ]);
    });

    test('at most four plays at once', () async {
      for (var i = 0; i < maxPlays; i++) {
        await ability.call('play', {'playId': 'p$i', 'track': track});
      }
      try {
        await ability.call('play', {'playId': 'p9', 'track': track});
        fail('played a fifth');
      } on AbilityError catch (e) {
        expect(e.details, {'reason': 'busy'});
      }
    });
  });

  group('AudioCache', () {
    late Directory tmp;
    setUp(() async => tmp = await Directory.systemTemp.createTemp('audio-cache'));
    tearDown(() async => tmp.delete(recursive: true));

    test('fetches by blob id, checks the hash, keeps it by hash, and refuses damaged data', () async {
      final blobs = BlobCache(Directory('${tmp.path}/blobs'));
      final bytes = utf8.encode('OggS whisper');
      final served = <String, List<int>>{'offer:good': bytes, 'offer:bad': utf8.encode('OggS whispex')};
      final asked = <String>[];
      blobs.request = (id, offset) async {
        asked.add(id);
        scheduleMicrotask(() => blobs.onChunk(BlobChunkFrame(seq: 0, id: id, offset: 0, total: served[id]!.length, data: base64.encode(served[id]!), last: true)));
        return true;
      };
      final cache = AudioCache(Directory('${tmp.path}/blobs/audio'), blobs);
      final hash = await sha(bytes);
      final path = await cache.path(TrackRef(blob: 'offer:good', sha256: hash, size: bytes.length, mime: 'audio/ogg'));
      expect(path, endsWith('/audio/$hash.ogg'));
      expect(await File(path).readAsBytes(), bytes);
      // The same content under a new blob id: not fetched again.
      expect(await cache.path(TrackRef(blob: 'offer:other', sha256: hash, size: bytes.length, mime: 'audio/ogg')), path);
      expect(asked, ['offer:good']);
      try {
        await cache.path(TrackRef(blob: 'offer:bad', sha256: hash.replaceRange(0, 1, hash[0] == 'a' ? 'b' : 'a'), size: bytes.length));
        fail('accepted damaged data');
      } on AbilityError catch (e) {
        expect(e.details, {'reason': 'hash-mismatch'});
      }
      blobs.request = (id, offset) async => false;
      try {
        await cache.path(TrackRef(blob: 'offer:gone', sha256: '0' * 64, size: 1), timeout: const Duration(milliseconds: 50));
        fail('no file, yet a path');
      } on AbilityError catch (e) {
        expect(e.details, {'reason': 'fetch-failed'});
      }
      await blobs.close();
    });
  });

  group('in the app', () {
    late Harness h;
    tearDown(() => h.dispose());

    test('a call from the desktop plays, and the Stop button stops it and tells the desktop', () async {
      final audio = FakeAudio();
      h = await Harness.create(audio: audio);
      h.desktop.frames.listen((e) {
        final (s, f) = e;
        if (f is SyncRequestFrame) {
          h.desktop.send(s, SyncBatchFrame(seq: 0, requestId: f.requestId, sessions: const [], messages: const [], cursor: 'c1', more: false));
        } else if (f is BlobRequestFrame) {
          h.desktop.send(s, BlobChunkFrame(seq: 0, id: f.id, offset: 0, total: 4, data: base64.encode(utf8.encode('song')), last: true));
        }
      });
      await h.core.init();
      await h.online();
      final hash = await sha(utf8.encode('song'));
      final result = h.desktop.next<ResultFrame>();
      await h.desktop.sendLive(CallFrame(seq: 0, id: 'c1', ability: 'audio', method: 'play', args: {
        'playId': 'p1',
        'track': {'blob': 'offer:abc', 'sha256': hash, 'size': 4, 'mime': 'audio/mpeg'},
      }));
      final r = await result;
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      expect(audio.live.single.playing, isTrue);
      final events = <EventFrame>[];
      final sub = h.desktop.frames.listen((e) {
        if (e.$2 is EventFrame) events.add(e.$2 as EventFrame);
      });
      await h.core.safeStop(SafeStopSource.app);
      await h.settle();
      expect(audio.live, isEmpty);
      expect([for (final e in events) e.toJson()['name']], containsAll(['audio-ended', 'safe-stop']));
      await sub.cancel();
    });

    test('switching audio off stops it; the audio settings are kept', () async {
      final audio = FakeAudio();
      h = await Harness.create(audio: audio);
      await h.core.init();
      final bytes = utf8.encode('song');
      final t = TrackRef(blob: 'offer:x', sha256: await sha(bytes), size: 4, mime: 'audio/mpeg');
      final f = File('${h.core.blobs.dir.path}/audio/${t.sha256}.mp3');
      await f.parent.create(recursive: true);
      await f.writeAsBytes(bytes);
      final r = await h.core.calls.handle(CallFrame(seq: 0, id: 'c', ability: 'audio', method: 'play', args: {
        'playId': 'p1',
        'track': {'blob': t.blob, 'sha256': t.sha256, 'size': 4, 'mime': 'audio/mpeg'},
      }));
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      expect(audio.live, hasLength(1));
      await h.core.setPhoneAudio(false);
      expect(audio.live, isEmpty);
      expect(h.core.calls.abilities(), isNot(contains('audio')));
      await h.core.settings.update(audioSpeaker: true, audioVolumeCap: 0.3);
      final again = Settings(h.docs);
      await again.load();
      expect([again.phoneAudio, again.audioSpeaker, again.audioVolumeCap], [false, true, 0.3]);
      await h.settle();
    });
  });
}
