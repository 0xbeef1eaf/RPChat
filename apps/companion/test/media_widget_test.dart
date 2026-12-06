// The composer's camera and hold-to-record buttons, voice and photo bubbles, and the camera screen.
import 'dart:io';

import 'package:companion/src/media/media.dart';
import 'package:companion/src/ui/app.dart';
import 'package:companion/src/ui/camera_screen.dart';
import 'package:companion/src/ui/conversation_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fake_media.dart';
import 'support/fakes.dart';

Future<Harness> _harness(WidgetTester tester, {required FakeRecorder recorder, List<Message> messages = const []}) async {
  late Harness h;
  await tester.runAsync(() async {
    h = await Harness.create(voiceRecorder: recorder);
    h.desktop.up = false;
    await h.core.init();
    await h.core.chat.applyWelcome(const WelcomeFrame(seq: 1, name: 'Desk', protocol: 1, characters: [Character(ref: 'p/luna', name: 'Luna')], serverTime: 0));
    await h.core.chat.applyBatch(SyncBatchFrame(seq: 2, requestId: null, sessions: const [session1], messages: messages, cursor: 'c1', more: false));
  });
  addTearDown(() => tester.runAsync(h.dispose));
  return h;
}

Future<void> _open(WidgetTester tester, Harness h) async {
  await tester.pumpWidget(CompanionApp(core: h.core));
  await tester.pump();
  if (find.text('Evening').hitTestable().evaluate().length < 2) {
    await tester.tap(find.text('Luna'));
    await tester.pumpAndSettle();
  }
  await tester.tap(find.text('Evening').last);
  await tester.pumpAndSettle();
}

void main() {
  test('MediaRef reads the first line', () {
    final v = MediaRef.parse('[voice: companion/a.m4a]\non my way')!;
    expect((v.kind, v.path, v.rest), ('voice', 'companion/a.m4a', 'on my way'));
    expect(MediaRef.parse('[photo: companion/b.jpg]')!.rest, '');
    expect(MediaRef.parse('hello [photo: x]'), isNull);
  });

  testWidgets('holding the mic records a voice message; it waits as pending', (tester) async {
    final rec = FakeRecorder();
    final h = await _harness(tester, recorder: rec);
    await _open(tester, h);
    expect(find.byKey(const Key('mic')), findsOneWidget);
    expect(find.byKey(const Key('camera')), findsOneWidget);
    final g = await tester.startGesture(tester.getCenter(find.byKey(const Key('mic'))));
    await tester.pump(const Duration(milliseconds: 600)); // the long press starts recording
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 1000)));
    await tester.pump();
    await tester.pump();
    expect(find.byKey(const Key('recording')), findsOneWidget);
    expect(rec.recording, isNotNull);
    await tester.runAsync(() async {
      await g.up();
      await Future<void>.delayed(const Duration(milliseconds: 100));
    });
    await tester.pump();
    final p = h.core.chat.pending('s-1').single;
    expect(p.mediaKind, 'voice');
    expect(find.byKey(const Key('media-voice')), findsOneWidget);
    expect(find.text('Waiting for the desktop'), findsOneWidget);
  });

  testWidgets('sliding away cancels the recording', (tester) async {
    final rec = FakeRecorder();
    final h = await _harness(tester, recorder: rec);
    await _open(tester, h);
    final g = await tester.startGesture(tester.getCenter(find.byKey(const Key('mic'))));
    await tester.pump(const Duration(milliseconds: 600)); // the long press starts recording
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 1000)));
    await tester.pump();
    await g.moveBy(const Offset(-120, 0));
    await tester.pump();
    expect(find.text('Release to cancel'), findsOneWidget);
    await tester.runAsync(() async {
      await g.up();
      await Future<void>.delayed(const Duration(milliseconds: 50));
    });
    await tester.pump();
    expect(rec.cancels, 1);
    expect(h.core.chat.pending('s-1'), isEmpty);
  });

  testWidgets('the camera button takes a photo and shows it pending', (tester) async {
    final h = await _harness(tester, recorder: FakeRecorder());
    h.core.captureUi = FakeCaptureUi(Directory('${h.tmp.path}/cam'));
    await _open(tester, h);
    h.core.setForeground(true);
    await tester.runAsync(() async {
      await tester.tap(find.byKey(const Key('camera')));
      await Future<void>.delayed(const Duration(milliseconds: 300));
    });
    await tester.pump();
    final p = h.core.chat.pending('s-1').single;
    expect(p.mediaKind, 'photo');
    expect(p.text, 'Photo');
    expect(find.byKey(const Key('media-photo')), findsOneWidget);
  });

  testWidgets('a synced voice message shows the mic and the transcript', (tester) async {
    final h = await _harness(tester, recorder: FakeRecorder(), messages: [
      msg('v1', role: MessageRole.user, content: '[voice: companion/a.m4a]\nOn my way home'),
      msg('p1', role: MessageRole.user, content: '[photo: companion/b.jpg]\nDone.', at: '2026-12-06T10:01:00Z'),
    ]);
    await _open(tester, h);
    expect(find.byKey(const Key('media-voice')), findsOneWidget);
    expect(find.text('On my way home', findRichText: true), findsOneWidget);
    expect(find.textContaining('[voice:', findRichText: true), findsNothing);
    expect(find.byKey(const Key('media-photo')), findsOneWidget, reason: 'no local copy: the photo icon');
  });

  testWidgets('the camera screen shows who asks, and closes with nothing on error', (tester) async {
    CapturedMedia? got = const CapturedMedia(path: 'x', mime: 'image/jpeg', takenAt: 0);
    await tester.pumpWidget(MaterialApp(
      home: Builder(
        builder: (context) => TextButton(
          onPressed: () async {
            got = await Navigator.push<CapturedMedia>(context, MaterialPageRoute(
              builder: (_) => CameraScreen(request: const CaptureRequest(overlay: 'three fingers'), who: 'Luna', cameras: () async => []),
            ));
          },
          child: const Text('go'),
        ),
      ),
    ));
    await tester.tap(find.text('go'));
    await tester.pumpAndSettle();
    expect(find.text('Luna asks for a photo'), findsOneWidget);
    expect(find.text('This phone has no camera'), findsOneWidget);
    await tester.tap(find.text('Close'));
    await tester.pumpAndSettle();
    expect(got, isNull);
  });
}
