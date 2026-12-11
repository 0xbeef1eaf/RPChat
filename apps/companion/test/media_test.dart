// Phone media in the core: capture.take (sign + upload), uploads that resume, voice messages and
// photos queued offline and sent as send.media.
import 'dart:io';
import 'dart:typed_data';

import 'package:companion/src/core/driving_guard.dart';
import 'package:companion/src/location/location_service.dart';
import 'package:companion/src/media/media.dart';
import 'package:companion/src/media/uploader.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fake_location.dart';
import 'support/fake_media.dart';
import 'support/fakes.dart';

Future<ResultFrame> _call(Harness h, Map<String, Object?> args) async {
  final result = h.desktop.next<ResultFrame>(timeout: const Duration(seconds: 10));
  await h.desktop.sendLive(CallFrame(seq: 0, id: 'call-1', ability: 'capture', method: 'take', args: args, timeoutMs: 300000));
  return result;
}

void main() {
  Harness? harness;
  Harness h0(Harness x) => harness = x;
  tearDown(() async {
    await harness?.dispose();
    harness = null;
  });
  late Harness h;

  group('capture.take', () {
    test('takes, signs with the hello key, uploads, and answers with the upload and proof', () async {
      h = h0(await Harness.create());
      final server = UploadServer(h.desktop);
      final ui = FakeCaptureUi(Directory('${h.tmp.path}/cam'));
      h.core.captureUi = ui;
      await h.core.init();
      await h.online();
      h.core.setForeground(true);
      server.dropChunkAt = 32768; // the desktop misses one chunk: the phone rewinds
      final r = await _call(h, {'kind': 'photo', 'facing': 'front', 'overlay': 'three fingers', 'characterRef': 'p/luna'});
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      final v = r.value! as Map<String, Object?>;
      final proof = CaptureProof.fromJson(v['proof']);
      final hello = h.desktop.received.whereType<HelloFrame>().last;
      expect(await verifyCapture(proof, hello.signingKey!), isTrue);
      expect(proof.deviceId, hello.deviceId);
      expect(proof.takenAt, ui.takenAt);
      expect(server.bytesOf(v['upload']! as String), ui.bytes);
      expect(proof.sha256, await sha256Hex(ui.bytes!));
      expect(ui.requests.single.overlay, 'three fingers');
      expect(ui.requests.single.front, isTrue);
      // The local copy is gone once uploaded.
      expect(Directory('${h.tmp.path}/cam').listSync(), isEmpty);
    });

    test('with location on, the proof carries the fix rounded to 3 decimals; off, none', () async {
      final loc = FakeLocationPlatform();
      h = h0(await Harness.create(location: (docs) => LocationService(docs: docs, platform: loc, geofences: FakeGeofencePlatform())));
      UploadServer(h.desktop);
      h.core.captureUi = FakeCaptureUi(Directory('${h.tmp.path}/cam'));
      await h.docs.write('settings', {'location': true});
      await h.core.init();
      await h.online();
      h.core.setForeground(true);
      var proof = CaptureProof.fromJson(((await _call(h, {'kind': 'photo'})).value! as Map)['proof']);
      expect(proof.location?.toJson(), {'lat': 52.52, 'lon': 13.405, 'accuracy': 100});
      final hello = h.desktop.received.whereType<HelloFrame>().last;
      expect(await verifyCapture(proof, hello.signingKey!), isTrue);
      await h.core.settings.update(location: false);
      proof = CaptureProof.fromJson(((await _call(h, {'kind': 'photo'})).value! as Map)['proof']);
      expect(proof.location, isNull);
    });

    test('Stop and switching photo requests off close an open camera screen', () async {
      h = h0(await Harness.create());
      final ui = FakeCaptureUi(Directory('${h.tmp.path}/cam'));
      h.core.captureUi = ui;
      await h.core.init();
      await h.core.safeStop(SafeStopSource.app);
      expect(ui.cancels, 1);
      await h.core.setCameraCaptures(false);
      expect(ui.cancels, 2);
      expect(h.core.calls.abilities(), isNot(contains('capture')));
    });

    test('a cancel answers CAPABILITY_FAILED with reason cancelled', () async {
      h = h0(await Harness.create());
      UploadServer(h.desktop);
      h.core.captureUi = FakeCaptureUi(Directory('${h.tmp.path}/cam'))..bytes = null;
      await h.core.init();
      await h.online();
      h.core.setForeground(true);
      final r = await _call(h, {'kind': 'video', 'seconds': 3});
      expect(r.ok, isFalse);
      expect(r.error!.code, 'CAPABILITY_FAILED');
      expect(r.error!.details, {'reason': 'cancelled'});
    });

    test('switched off: not offered, and refused', () async {
      h = h0(await Harness.create());
      await h.core.init();
      await h.core.settings.update(cameraCaptures: false);
      expect(h.core.calls.abilities(), isNot(contains('capture')));
      await h.online();
      final r = await _call(h, {'kind': 'photo'});
      expect(r.error!.code, 'PERMISSION_DENIED');
    });

    test('bad args are INVALID_ARGUMENT', () {
      expect(() => CaptureRequest.fromArgs({'kind': 'gif'}), throwsFormatException);
      expect(() => CaptureRequest.fromArgs({'seconds': 61, 'kind': 'video'}), throwsFormatException);
      expect(() => CaptureRequest.fromArgs({'overlay': 'x' * 121}), throwsFormatException);
      final r = CaptureRequest.fromArgs({'kind': 'video'});
      expect(r.seconds, 10);
      expect(CaptureRequest.fromArgs({'overlay': '   '}).overlay, isNull);
    });
  });

  group('uploads', () {
    test('resume from the offset the desktop reports', () async {
      final sent = <Frame>[];
      late UploadClient client;
      final held = BytesBuilder();
      client = UploadClient((f) async {
        sent.add(f);
        // A desktop that already holds 32768 bytes from an earlier connection.
        Future<void>.microtask(() {
          if (f is UploadStartFrame) {
            if (held.isEmpty) held.add(Uint8List(32768));
            client.onFrame(UploadAckFrame(seq: 1, id: f.id, offset: held.length, complete: false));
          } else if (f is UploadChunkFrame) {
            if (f.offset == held.length) held.add(Uint8List(32768).sublist(0, f.data.length * 3 ~/ 4 - (f.data.endsWith('==') ? 2 : f.data.endsWith('=') ? 1 : 0)));
            client.onFrame(UploadAckFrame(seq: 1, id: f.id, offset: held.length, complete: false));
          } else if (f is UploadDoneFrame) {
            client.onFrame(UploadAckFrame(seq: 1, id: f.id, offset: held.length, complete: true));
          }
        });
      });
      await client.upload(id: 'up-resume-1', data: Uint8List(100000), mime: 'audio/mp4', purpose: UploadPurpose.voice);
      final chunks = sent.whereType<UploadChunkFrame>().toList();
      expect(chunks.first.offset, 32768);
      expect(chunks.length, 3);
      expect(sent.last, isA<UploadDoneFrame>());
    });

    test('an upload.error is UploadRefused; going offline fails the wait', () async {
      late UploadClient client;
      client = UploadClient((f) async {
        if (f is UploadStartFrame) {
          Future<void>.microtask(() => client.onFrame(UploadErrorFrame(seq: 1, id: f.id, error: const ErrorInfo(code: 'INVALID_ARGUMENT', message: 'no', details: {'reason': 'bad-type'}))));
        }
      });
      await expectLater(client.upload(id: 'up-refused', data: Uint8List(10), mime: 'image/gif', purpose: UploadPurpose.photo),
          throwsA(isA<UploadRefused>().having((e) => e.reason, 'reason', 'bad-type')));
      final quiet = UploadClient((f) async {});
      final pending = quiet.upload(id: 'up-offline', data: Uint8List(10), mime: 'image/jpeg', purpose: UploadPurpose.photo);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      quiet.failAll();
      await expectLater(pending, throwsA(anything));
    });
  });

  group('voice messages and photos', () {
    test('a voice message recorded offline waits, then uploads and goes out as send.media', () async {
      h = h0(await Harness.create());
      final server = UploadServer(h.desktop);
      h.desktop.up = false;
      await h.core.init();
      final clip = File('${h.tmp.path}/clip.m4a')..writeAsBytesSync(List.filled(40000, 3));
      await h.core.sendVoice('s-1', clip.path, durationMs: 4200);
      final p = h.core.chat.pending('s-1').single;
      expect(p.mediaKind, 'voice');
      expect(p.text, 'Voice message (4 s)');
      expect(h.core.mediaQueued, 1);
      final media = h.desktop.next<SendMediaFrame>(timeout: const Duration(seconds: 10));
      h.desktop.up = true;
      h.core.kick();
      final f = await media;
      expect(f.kind, MediaKind.voice);
      expect(f.durationMs, 4200);
      expect(f.clientMessageId, p.clientMessageId);
      expect(server.bytesOf(f.upload), clip.readAsBytesSync());
      expect(server.uploads[f.upload]!.start.purpose, UploadPurpose.voice);
      expect(h.core.mediaQueued, 0);
      expect(h.core.localMedia(p.clientMessageId), clip.path);
    });

    test('a photo from the composer is signed and sent with its proof', () async {
      h = h0(await Harness.create());
      final server = UploadServer(h.desktop);
      final ui = FakeCaptureUi(Directory('${h.tmp.path}/cam'));
      h.core.captureUi = ui;
      await h.core.init();
      await h.online();
      h.core.setForeground(true);
      final media = h.desktop.next<SendMediaFrame>(timeout: const Duration(seconds: 10));
      expect(await h.core.sendPhoto('s-1', caption: ' Done. '), isTrue);
      final f = await media;
      expect(f.kind, MediaKind.photo);
      expect(f.caption, 'Done.');
      expect(await verifyCapture(f.capture!, h.core.identity.signing.publicKey), isTrue);
      expect(f.capture!.sha256, await sha256Hex(server.bytesOf(f.upload)));
      expect(server.uploads[f.upload]!.start.purpose, UploadPurpose.photo);

      ui.bytes = null;
      expect(await h.core.sendPhoto('s-1'), isFalse, reason: 'cancelled');
    });

    test('a capture asked in the background waits for the app to come to the front', () async {
      h = h0(await Harness.create());
      UploadServer(h.desktop);
      final ui = FakeCaptureUi(Directory('${h.tmp.path}/cam'));
      h.core.captureUi = ui;
      await h.core.init();
      await h.online();
      await h.core.chat.applyBatch(const SyncBatchFrame(seq: 1, requestId: null, sessions: [session1], messages: [], cursor: 'c1', more: false));
      h.core.setForeground(false);
      await h.settle(100);
      final result = _call(h, {'kind': 'photo', 'characterRef': 'p/luna'});
      await h.settle(100);
      expect(ui.requests, isEmpty);
      expect(h.notifier.messages.where((m) => m.messageId == 'capture').single.body, contains('asks for a photo'));
      h.core.setForeground(true);
      expect((await result).ok, isTrue);
    });
  });

  group('record.take', () {
    Future<ResultFrame> rec(Harness h, Map<String, Object?> args) async {
      final result = h.desktop.next<ResultFrame>(timeout: const Duration(seconds: 10));
      await h.desktop.sendLive(CallFrame(seq: 0, id: 'rec-${DateTime.now().microsecondsSinceEpoch}', ability: 'record', method: 'take', args: args, timeoutMs: 300000));
      return result;
    }

    Future<(FakeRecordUi, UploadServer, FakeRecorder)> ready({bool allowed = true}) async {
      final mic = FakeRecorder()..allowed = allowed;
      h = h0(await Harness.create(voiceRecorder: mic));
      final server = UploadServer(h.desktop);
      final ui = FakeRecordUi(Directory('${h.tmp.path}/rec'));
      h.core.recordUi = ui;
      await h.core.init();
      await h.online();
      h.core.setForeground(true);
      return (ui, server, mic);
    }

    test('records, signs like a photo, uploads as voice audio/mp4, and answers upload, proof and durationMs', () async {
      final (ui, server, _) = await ready();
      final r = await rec(h, {'reason': 'Tell me about your day', 'maxSeconds': 45, 'characterRef': 'p/luna'});
      expect(r.ok, isTrue, reason: '${r.error?.message}');
      final v = r.value! as Map<String, Object?>;
      expect(v.keys, unorderedEquals(['upload', 'proof', 'durationMs']));
      expect(v['durationMs'], ui.durationMs);
      final proof = CaptureProof.fromJson(v['proof']);
      final hello = h.desktop.received.whereType<HelloFrame>().last;
      expect(await verifyCapture(proof, hello.signingKey!), isTrue);
      expect(proof.takenAt, ui.takenAt);
      expect(proof.sha256, await sha256Hex(ui.bytes!));
      final up = server.uploads[v['upload']! as String]!;
      expect(up.start.purpose, UploadPurpose.voice);
      expect(up.start.mime, 'audio/mp4');
      expect(server.bytesOf(v['upload']! as String), ui.bytes);
      final req = ui.requests.single;
      expect((req.reason, req.maxSeconds, req.characterRef), ('Tell me about your day', 45, 'p/luna'));
      expect(Directory('${h.tmp.path}/rec').listSync(), isEmpty, reason: 'the local file is gone once uploaded');
    });

    test('a cancel answers CAPABILITY_FAILED with reason cancelled', () async {
      final (ui, _, _) = await ready();
      ui.bytes = null;
      final r = await rec(h, {'reason': 'Sing'});
      expect(r.error!.code, 'CAPABILITY_FAILED');
      expect(r.error!.details, {'reason': 'cancelled'});
    });

    test('no microphone access answers CAPABILITY_FAILED with reason microphone, without opening the screen', () async {
      final (ui, _, _) = await ready(allowed: false);
      final r = await rec(h, {'reason': 'Sing'});
      expect(r.error!.code, 'CAPABILITY_FAILED');
      expect(r.error!.details, {'reason': 'microphone'});
      expect(ui.requests, isEmpty);
    });

    test('switched off: not offered, and refused; on: offered', () async {
      await ready();
      expect(h.core.calls.abilities(), contains('record'));
      expect(h.desktop.received.whereType<HelloFrame>().last.abilities, contains('record'));
      await h.dispose();
      h = h0(await Harness.create(voiceRecorder: FakeRecorder()));
      await h.core.init();
      await h.core.settings.update(voiceRequests: false);
      expect(h.core.calls.abilities(), isNot(contains('record')));
      await h.online();
      final r = await rec(h, {'reason': 'Sing'});
      expect(r.error!.code, 'PERMISSION_DENIED');
      expect(r.error!.message, 'voice requests are switched off on the phone');
    });

    test('a hello while switched off does not offer record', () async {
      h = h0(await Harness.create(voiceRecorder: FakeRecorder()));
      await h.docs.write('settings', {'voiceRequests': false});
      await h.core.init();
      await h.online();
      expect(h.desktop.received.whereType<HelloFrame>().last.abilities, isNot(contains('record')));
      expect(h.desktop.received.whereType<HelloFrame>().last.abilities, contains('capture'));
    });

    test('Stop and switching voice requests off close an open record screen', () async {
      h = h0(await Harness.create(voiceRecorder: FakeRecorder()));
      final ui = FakeRecordUi(Directory('${h.tmp.path}/rec'));
      h.core.recordUi = ui;
      await h.core.init();
      await h.core.safeStop(SafeStopSource.app);
      expect(ui.cancels, 1);
      await h.core.setVoiceRequests(false);
      expect(ui.cancels, 2);
      expect(h.core.settings.voiceRequests, isFalse);
      expect(h.core.calls.abilities(), isNot(contains('record')));
    });

    test('bad args are INVALID_ARGUMENT', () async {
      expect(() => RecordRequest.fromArgs({'reason': 'x' * 201}), throwsFormatException);
      expect(() => RecordRequest.fromArgs({'reason': 'a', 'maxSeconds': 0}), throwsFormatException);
      expect(() => RecordRequest.fromArgs({'reason': 'a', 'maxSeconds': 121}), throwsFormatException);
      expect(() => RecordRequest.fromArgs({'reason': 'a', 'waitMs': -1}), throwsFormatException);
      final d = RecordRequest.fromArgs({'reason': ' hi ', 'characterRef': 'p/luna', 'waitMs': 5000});
      expect((d.reason, d.maxSeconds, d.characterRef, d.waitMs), ('hi', 30, 'p/luna', 5000));
      await ready();
      final r = await rec(h, {'reason': 'a', 'maxSeconds': 500});
      expect(r.error!.code, 'INVALID_ARGUMENT');
    });

    test('is refused while driving', () {
      expect(drivingBlockedAbilities, contains('record'));
    });

    test('asked in the background: a notification, then the screen once the app is in front', () async {
      final (ui, _, _) = await ready();
      await h.core.chat.applyBatch(const SyncBatchFrame(seq: 1, requestId: null, sessions: [session1], messages: [], cursor: 'c1', more: false));
      h.core.setForeground(false);
      await h.settle(100);
      final result = rec(h, {'reason': 'Say goodnight', 'characterRef': 'p/luna'});
      await h.settle(100);
      expect(ui.requests, isEmpty);
      expect(h.notifier.messages.where((m) => m.messageId == 'record').single.body, contains('voice recording'));
      h.core.setForeground(true);
      expect((await result).ok, isTrue);
    });
  });
}
