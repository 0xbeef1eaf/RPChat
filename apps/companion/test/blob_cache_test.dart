import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:companion/src/chat/blob_cache.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

void main() {
  late Directory dir;
  late BlobCache blobs;
  late List<String> asked;

  setUp(() async {
    dir = await Directory.systemTemp.createTemp('blobs-');
    blobs = BlobCache(dir);
    asked = [];
    blobs.request = (id, offset) async {
      asked.add(id);
      return true;
    };
  });

  tearDown(() async {
    await blobs.close();
    await dir.delete(recursive: true);
  });

  const attachment = 'home:com.example.pack%2Fnyx/images/2026-12-12T21-33-44-196Z-7badb90b.png';

  test('an attachment id outside the frame id pattern is asked for, and arrives, by its wire id', () async {
    final wire = blobWireId(attachment);
    expect(wire, startsWith('b64:'));
    expect(legacyBlobId.hasMatch(wire), isTrue);
    expect(blobIdFromWire(wire), attachment);
    final got = blobs.get(attachment, timeout: const Duration(seconds: 2));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(asked, [wire]);
    // The chunk the server sends back parses (its id is the wire id) and fills the file.
    final chunk = Frame.fromJson(jsonDecode(jsonEncode({'seq': 1, 't': 'blob.chunk', 'id': wire, 'offset': 0, 'total': 3, 'data': base64.encode([1, 2, 3]), 'last': true}))) as BlobChunkFrame;
    blobs.onChunk(chunk);
    final f = await got;
    expect(await f!.readAsBytes(), [1, 2, 3]);
    expect(blobs.cached(attachment)?.path, f.path);
    // An avatar id that every app reads is asked for as it is.
    unawaited(blobs.get('avatar:p/luna', timeout: const Duration(milliseconds: 10)));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(asked.last, 'avatar:p/luna');
  });

  test('a blob that keeps failing is not asked for after every reconnect', () async {
    unawaited(blobs.get('avatar:p/luna', timeout: const Duration(seconds: 5)));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    for (var i = 0; i < 5; i++) {
      await blobs.resume();
    }
    expect(asked.where((a) => a == 'avatar:p/luna').length, 3, reason: 'the first ask and two resumes, then it gives up');
  });

  test('a waiter that timed out is not asked for again on reconnect', () async {
    expect(await blobs.get('avatar:p/luna', timeout: const Duration(milliseconds: 10)), isNull);
    asked.clear();
    // Not in flight any more either (a session ended in between).
    await blobs.resume();
    await blobs.resume();
    expect(asked.length, lessThanOrEqualTo(1));
  });

  test('a 5 MB clip arrives in many chunks by its wire id and is kept whole', () async {
    const clip = 'home:com.example.pack%2Fnyx/videos/2026-12-13T12-00-00-000Z-ab12cd34.mp4';
    final wire = blobWireId(clip);
    final got = blobs.get(clip, timeout: const Duration(seconds: 10));
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(asked, [wire]);
    const total = 5 * 1024 * 1024;
    const chunk = 48 * 1024;
    final bytes = List<int>.generate(total, (i) => (i * 31) & 0xff);
    var n = 0;
    for (var offset = 0; offset < total; offset += chunk) {
      final end = offset + chunk > total ? total : offset + chunk;
      blobs.onChunk(BlobChunkFrame(seq: ++n, id: wire, offset: offset, total: total, data: base64.encode(bytes.sublist(offset, end)), last: end == total, mime: 'video/mp4'));
    }
    expect(n, greaterThan(100));
    final f = await got;
    expect(await f!.length(), total);
    expect(await f.readAsBytes(), bytes);
    expect(blobs.cached(clip)?.path, f.path);
  });
}
