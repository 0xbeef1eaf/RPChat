// Files a character sent with a message: shown and played in the chat bubble.
import 'dart:async';
import 'dart:io';

import 'package:companion/src/audio/audio_platform.dart';
import 'package:companion/src/ui/attachments.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class _Player implements TrackPlayer {
  String? path;
  bool playing = false;
  bool disposed = false;
  final _done = StreamController<void>.broadcast(sync: true);

  @override
  Future<Duration?> load(String path) async {
    this.path = path;
    return const Duration(seconds: 3);
  }

  @override
  Future<void> play() async => playing = true;
  @override
  Future<void> setVolume(double volume) async {}
  @override
  Future<void> setLooping(bool on) async {}
  @override
  Stream<void> get completed => _done.stream;
  @override
  Future<void> dispose() async {
    disposed = true;
    playing = false;
  }

  void complete() => _done.add(null);
}

// A 1×1 transparent PNG.
const _png = <int>[
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

void main() {
  late Directory dir;
  late List<String> fetched;
  late List<_Player> players;

  setUp(() {
    dir = Directory.systemTemp.createTempSync('attach-test');
    File('${dir.path}/pic').writeAsBytesSync(_png);
    File('${dir.path}/note').writeAsBytesSync([1, 2, 3]);
    fetched = [];
    players = [];
  });
  tearDown(() => dir.deleteSync(recursive: true));

  Future<File?> fetch(String blob) async {
    fetched.add(blob);
    if (blob.endsWith('.png')) return File('${dir.path}/pic');
    if (blob.endsWith('.wav')) return File('${dir.path}/note');
    return null;
  }

  TrackPlayer newPlayer() {
    final p = _Player();
    players.add(p);
    return p;
  }

  Widget host(List<MessageAttachment> attachments) => MaterialApp(
        home: Scaffold(body: MessageAttachments(attachments: attachments, fetch: fetch, newPlayer: newPlayer, color: Colors.black)),
      );

  test('a synced message carries its attachments', () {
    final m = Message.fromJson({
      'id': 'm1',
      'sessionId': 's1',
      'role': 'assistant',
      'content': 'Morning!',
      'createdAt': '2026-12-12T08:00:00.000Z',
      'attachments': [
        {'kind': 'image', 'blob': 'pack:pk/media/wave.png', 'mime': 'image/png', 'size': 3, 'name': 'wave.png'},
        {'kind': 'audio', 'blob': 'home:pk%2Fluna/voice/a.wav', 'mime': 'audio/wav', 'size': 9},
      ],
    });
    expect(m.attachments!.map((a) => a.kind), [AttachmentKind.image, AttachmentKind.audio]);
    expect(m.attachments![1].name, isNull);
    expect(Message.fromJson(m.toJson()).attachments!.first.blob, 'pack:pk/media/wave.png');
  });

  testWidgets('shows a picture inline, fetched by its blob id', (tester) async {
    await tester.pumpWidget(host(const [MessageAttachment(kind: AttachmentKind.image, blob: 'pack:pk/media/wave.png', mime: 'image/png', size: 70, name: 'wave.png')]));
    await tester.pumpAndSettle();
    expect(fetched, ['pack:pk/media/wave.png']);
    expect(find.byKey(const Key('attachment-image')), findsOneWidget);
  });

  testWidgets('offers a retry when a picture does not arrive', (tester) async {
    await tester.pumpWidget(host(const [MessageAttachment(kind: AttachmentKind.image, blob: 'pack:pk/gone.jpg', mime: 'image/jpeg', size: 70)]));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('attachment-image-retry')), findsOneWidget);
    await tester.tap(find.byKey(const Key('attachment-image-retry')));
    await tester.pumpAndSettle();
    expect(fetched, ['pack:pk/gone.jpg', 'pack:pk/gone.jpg']);
  });

  testWidgets('plays a sound with its own player, and stops it on a second tap or at its end', (tester) async {
    await tester.pumpWidget(host(const [MessageAttachment(kind: AttachmentKind.audio, blob: 'home:pk%2Fluna/voice/a.wav', mime: 'audio/wav', size: 3)]));
    expect(find.text('Voice note'), findsOneWidget);
    await tester.tap(find.byKey(const Key('attachment-audio-play')));
    await tester.pumpAndSettle();
    expect(players, hasLength(1));
    expect(players.single.path, '${dir.path}/note');
    expect(players.single.playing, isTrue);
    expect(find.text('Voice note · 0:03'), findsOneWidget);

    await tester.tap(find.byKey(const Key('attachment-audio-play')));
    await tester.pumpAndSettle();
    expect(players.single.disposed, isTrue);

    await tester.tap(find.byKey(const Key('attachment-audio-play')));
    await tester.pumpAndSettle();
    expect(players, hasLength(2));
    players.last.complete();
    await tester.pumpAndSettle();
    expect(players.last.disposed, isTrue);
    expect(find.byIcon(Icons.play_circle_outline), findsOneWidget);
  });

  testWidgets('labels a video', (tester) async {
    await tester.pumpWidget(host(const [MessageAttachment(kind: AttachmentKind.video, blob: 'pack:pk/clip.mp4', mime: 'video/mp4', size: 3 * 1024 * 1024, name: 'clip.mp4')]));
    expect(find.text('Video · clip.mp4, 3.0 MB'), findsOneWidget);
  });
}
