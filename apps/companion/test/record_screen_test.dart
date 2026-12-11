// The record screen for voice requests (`record.take`): record, stop, send; re-record; cancel;
// the timer stops by itself at maxSeconds; Stop closes it.
import 'dart:io';

import 'package:companion/src/media/media.dart';
import 'package:companion/src/ui/record_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support/fake_media.dart';

void main() {
  late Directory dir;
  late FakeRecorder mic;
  late GlobalKey<NavigatorState> nav;
  late NavigatorRecordUi ui;
  var clock = 1765044030000;
  var n = 0;

  setUp(() {
    dir = Directory.systemTemp.createTempSync('record-screen');
    mic = FakeRecorder();
    nav = GlobalKey<NavigatorState>();
    clock = 1765044030000;
    n = 0;
    ui = NavigatorRecordUi(
      nav,
      recorder: mic,
      newPath: (ext) async => '${dir.path}/${n++}.$ext',
      characterName: (ref) => ref == 'p/luna' ? 'Luna' : null,
      now: () => clock,
    );
  });
  tearDown(() => dir.deleteSync(recursive: true));

  Future<Future<CapturedMedia?>> open(WidgetTester tester, RecordRequest request) async {
    await tester.pumpWidget(MaterialApp(navigatorKey: nav, home: const Scaffold(body: Text('home'))));
    final result = ui.record(request);
    await tester.pumpAndSettle();
    return result;
  }

  Future<void> tap(WidgetTester tester, String key) async {
    await tester.tap(find.byKey(Key(key)));
    await tester.pump();
    await tester.pump();
  }

  String timer(WidgetTester tester) => tester.widget<Text>(find.byKey(const Key('record-timer'))).data!;

  testWidgets('record, stop, send: the recording comes back as audio/mp4 with its start and length', (tester) async {
    final result = await open(tester, const RecordRequest(reason: 'Tell me about your day', characterRef: 'p/luna'));
    expect(find.text('Luna asks for a voice recording'), findsOneWidget);
    expect(find.text('Tell me about your day'), findsOneWidget);
    expect(timer(tester), '0:00 / 0:30');

    await tap(tester, 'record-start');
    expect(mic.recording, isNotNull);
    expect(find.byKey(const Key('record-stop')), findsOneWidget);
    final started = clock;
    clock += 3400;
    await tester.pump(const Duration(seconds: 3));
    expect(timer(tester), '0:03 / 0:30');

    await tap(tester, 'record-stop');
    expect(find.byKey(const Key('record-send')), findsOneWidget);
    expect(find.byKey(const Key('record-again')), findsOneWidget);
    await tap(tester, 'record-send');
    await tester.pumpAndSettle();

    final media = (await result)!;
    expect(media.mime, 'audio/mp4');
    expect(media.takenAt, started);
    expect(media.durationMs, 3400);
    expect(media.path, startsWith(dir.path));
    expect(File(media.path).existsSync(), isTrue, reason: 'sent: the file is kept for the upload');
    expect(find.text('home'), findsOneWidget);
  });

  testWidgets('re-record throws the first take away and records again', (tester) async {
    final result = await open(tester, const RecordRequest(reason: 'Sing'));
    expect(find.text('Record your voice'), findsOneWidget);
    await tap(tester, 'record-start');
    await tap(tester, 'record-stop');
    final first = '${dir.path}/0.m4a';
    expect(File(first).existsSync(), isTrue);

    await tap(tester, 'record-again');
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    expect(File(first).existsSync(), isFalse);
    expect(find.byKey(const Key('record-start')), findsOneWidget);
    expect(timer(tester), '0:00 / 0:30');

    await tap(tester, 'record-start');
    await tap(tester, 'record-stop');
    await tap(tester, 'record-send');
    await tester.pumpAndSettle();
    expect((await result)!.path, '${dir.path}/1.m4a');
  });

  testWidgets('cancel returns nothing; cancelling while recording throws the recording away', (tester) async {
    var result = await open(tester, const RecordRequest(reason: 'Sing'));
    await tap(tester, 'record-cancel');
    await tester.pumpAndSettle();
    expect(await result, isNull);

    result = ui.record(const RecordRequest(reason: 'Sing'));
    await tester.pumpAndSettle();
    await tap(tester, 'record-start');
    await tap(tester, 'record-cancel');
    await tester.pumpAndSettle();
    expect(await result, isNull);
    expect(mic.cancels, 1);
    expect(mic.recording, isNull);
  });

  testWidgets('the recording stops by itself at maxSeconds', (tester) async {
    final result = await open(tester, const RecordRequest(reason: 'Count to three', maxSeconds: 3));
    expect(timer(tester), '0:00 / 0:03');
    await tap(tester, 'record-start');
    clock += 3000;
    await tester.pump(const Duration(seconds: 3));
    await tester.pump();
    await tester.pump();
    expect(mic.recording, isNull, reason: 'stopped');
    expect(find.byKey(const Key('record-stop')), findsNothing);
    await tap(tester, 'record-send');
    await tester.pumpAndSettle();
    expect((await result)!.durationMs, 3000);
  });

  testWidgets('Stop (ui.cancel) closes an open record screen', (tester) async {
    final result = await open(tester, const RecordRequest(reason: 'Sing'));
    await tap(tester, 'record-start');
    ui.cancel();
    await tester.pumpAndSettle();
    expect(await result, isNull);
    expect(find.byKey(const Key('record-start')), findsNothing);
    expect(mic.cancels, 1);
  });
}
