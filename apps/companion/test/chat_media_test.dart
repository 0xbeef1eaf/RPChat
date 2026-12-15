import 'dart:convert';

import 'package:companion/src/chat/chat_media.dart';
import 'package:companion/src/ui/common.dart';
import 'package:companion/src/ui/media_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

const _items = [
  {'blob': 'home:p%2Fnyx/companion/2026-12-14T10-00-00-000Z-aaaa.jpg', 'kind': 'image', 'mime': 'image/jpeg', 'size': 4, 'name': 'a.jpg', 'at': '2026-12-14T10:00:00.000Z', 'from': 'user'},
  {'blob': 'home:p%2Fnyx/companion/2026-12-14T09-00-00-000Z-bbbb.m4a', 'kind': 'audio', 'mime': 'audio/mp4', 'size': 9, 'name': 'b.m4a', 'at': '2026-12-14T09:00:00.000Z', 'from': 'user'},
  {'blob': 'pack:p/media/clip.mp4', 'kind': 'video', 'mime': 'video/mp4', 'size': 99, 'name': 'clip.mp4', 'at': '2026-12-13T09:00:00.000Z', 'from': 'character'},
  {'blob': 'pack:p/x.bin', 'kind': 'file', 'mime': 'application/octet-stream', 'name': 'x', 'at': '2026-12-13T09:00:00.000Z', 'from': 'character'},
];

void main() {
  test('items: what the app can show, the rest left out', () {
    final items = ChatMediaItem.listFromJson(_items);
    expect(items.map((i) => (i.name, i.kind, i.fromUser)), [
      ('a.jpg', AttachmentKind.image, true),
      ('b.m4a', AttachmentKind.audio, true),
      ('clip.mp4', AttachmentKind.video, false),
    ]);
    expect(ChatMediaItem.listFromJson('nope'), isEmpty);
  });

  group('chat:media over rpc.request', () {
    late Harness h;
    tearDown(() => h.dispose());

    test('asks the server and reads the answer; a refusal is an RpcFailure', () async {
      h = await Harness.create();
      final asked = <RpcRequestFrame>[];
      h.desktop.frames.listen((e) {
        final (s, f) = e;
        if (f is SyncRequestFrame) {
          h.desktop.send(s, SyncBatchFrame(seq: 0, requestId: f.requestId, sessions: const [], messages: const [], cursor: 'c1', more: false));
        } else if (f is RpcRequestFrame) {
          asked.add(f);
          h.desktop.send(
            s,
            f.args.first == 'p/nyx'
                ? RpcResponseFrame(seq: 0, id: f.id, ok: true, value: _items)
                : RpcResponseFrame(seq: 0, id: f.id, ok: false, error: const ErrorInfo(code: 'NOT_FOUND', message: 'no such character')),
          );
        } else if (f is BlobRequestFrame) {
          h.desktop.send(s, BlobChunkFrame(seq: 0, id: f.id, offset: 0, total: 4, data: base64.encode(utf8.encode('jpeg')), last: true));
        }
      });
      await h.core.init();
      await h.online();
      final items = await h.core.chatMedia('p/nyx');
      expect(items, hasLength(3));
      expect(asked.single.method, 'chat:media');
      expect(asked.single.args, ['p/nyx']);
      await expectLater(h.core.chatMedia('p/ghost'), throwsA(isA<RpcFailure>().having((e) => e.code, 'code', 'NOT_FOUND')));
    });

    test('offline it fails at once', () async {
      h = await Harness.create();
      await h.core.init();
      await expectLater(h.core.chatMedia('p/nyx'), throwsA(anything));
    });
  });

  testWidgets('the Media screen shows the grid and filters it', (tester) async {
    late Harness h;
    await tester.runAsync(() async {
      h = await Harness.create();
      h.desktop.frames.listen((e) {
        final (s, f) = e;
        if (f is SyncRequestFrame) {
          h.desktop.send(s, SyncBatchFrame(seq: 0, requestId: f.requestId, sessions: const [], messages: const [], cursor: 'c1', more: false));
        } else if (f is RpcRequestFrame) {
          h.desktop.send(s, RpcResponseFrame(seq: 0, id: f.id, ok: true, value: _items));
        } else if (f is BlobRequestFrame) {
          h.desktop.send(s, BlobChunkFrame(seq: 0, id: f.id, offset: 0, total: 4, data: base64.encode(utf8.encode('jpeg')), last: true));
        }
      });
      await h.core.init();
      await h.online();
    });
    addTearDown(() => tester.runAsync(h.dispose));
    await tester.pumpWidget(CompanionScope(core: h.core, child: const MaterialApp(home: MediaScreen(characterRef: 'p/nyx'))));
    for (var i = 0; i < 20 && find.byKey(const Key('media-grid')).evaluate().isEmpty; i++) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
      await tester.pump();
    }
    expect(find.byKey(const Key('media-grid')), findsOneWidget);
    expect(find.byKey(const Key('media-tile-pack:p/media/clip.mp4')), findsOneWidget);
    await tester.tap(find.byKey(const Key('media-kind-audio')));
    await tester.pump();
    expect(find.byKey(const Key('media-tile-pack:p/media/clip.mp4')), findsNothing);
    expect(find.byKey(const Key('media-tile-home:p%2Fnyx/companion/2026-12-14T09-00-00-000Z-bbbb.m4a')), findsOneWidget);
  });
}
