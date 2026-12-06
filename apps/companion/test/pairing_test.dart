// Pairing: the QR text, the stored identity and pairing, the message 1 payload, the sealed store.
import 'dart:convert';
import 'dart:io';

import 'package:companion/src/chat/blob_cache.dart';
import 'package:companion/src/pairing/pairing.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

final _fixtures = Directory('../../packages/companion-protocol/fixtures');
Map<String, Object?> _pairingFixture() => (jsonDecode(File('${_fixtures.path}/pairing.json').readAsStringSync()) as Map).cast();

void main() {
  group('QR code', () {
    test('parses the shared fixture', () {
      final f = _pairingFixture();
      final qr = parseQrPayload((f['qr']! as Map)['text']! as String);
      expect(qr.name, 'Desk');
      expect(qr.endpoints, ['ws://desk.tailnet-1234.ts.net:47841', 'wss://example.trycloudflare.com/companion']);
      final p = Pairing.fromQr(qr, 7);
      expect(p.desktopKeyBytes, hasLength(32));
      expect(p.pairedAt, 7);
    });

    test('refuses anything else', () {
      for (final bad in ['', 'hello', '{"v":2}', 'https://rpchat.app', '{"v":1,"endpoints":["http://x"],"code":"a","desktop":"b","name":"n"}']) {
        expect(() => parseQrPayload(bad), throwsA(isA<PairingException>()), reason: bad);
      }
    });
  });

  test('the identity is generated once and kept', () async {
    final s = MemorySecretStore();
    final a = await Identity.load(s);
    final b = await Identity.load(s);
    expect(b.key.publicKey, a.key.publicKey);
    expect(b.deviceId, a.deviceId);
    expect(a.deviceId, startsWith('dev-'));
  });

  test('the message 1 payload is the fixture proof for the fixture keys', () async {
    final f = _pairingFixture();
    final qr = parseQrPayload((f['qr']! as Map)['text']! as String);
    final phonePub = List<int>.generate(32, (i) => int.parse((f['phoneStaticPublic']! as String).substring(i * 2, i * 2 + 2), radix: 16));
    final proof = await pairingProof(qr.code, phonePub, fromBase64Url(qr.desktop));
    expect(utf8.decode(encodePairingPayload(proof)), f['payload']);
  });

  test('pairings round-trip and put the last endpoint first', () async {
    final repo = PairingRepository(MemorySecretStore());
    expect(await repo.load(), isNull);
    const p = Pairing(desktopKey: 'Z_AtlyRe56fP5rASzy_BGzokfTNlk6LFReazPOlg1D8', endpoints: ['ws://a', 'ws://b'], name: 'Desk', pairedAt: 1);
    await repo.save(p.withLastEndpoint('ws://b'));
    final back = (await repo.load())!;
    expect(back.orderedEndpoints, ['ws://b', 'ws://a']);
    await repo.clear();
    expect(await repo.load(), isNull);
  });

  group('sealed store', () {
    late Directory dir;
    setUp(() async => dir = await Directory.systemTemp.createTemp('sealed'));
    tearDown(() => dir.delete(recursive: true));

    test('round-trips, keeps no plaintext on disk, and refuses a tampered file', () async {
      final secrets = MemorySecretStore();
      final store = await SealedFileDocStore.open(dir, secrets);
      await store.write('chat', {'text': 'a very private message'});
      expect(await store.read('chat'), {'text': 'a very private message'});
      final f = File('${dir.path}/chat.sealed');
      final bytes = await f.readAsBytes();
      expect(utf8.decode(bytes, allowMalformed: true), isNot(contains('private')));
      // Same key from the secret store on the next start.
      expect(await (await SealedFileDocStore.open(dir, secrets)).read('chat'), {'text': 'a very private message'});
      bytes[bytes.length - 1] ^= 1;
      await f.writeAsBytes(bytes);
      expect(await store.read('chat'), isNull);
      await store.clear();
      expect(await store.read('chat'), isNull);
    });

    test('a different key cannot read it', () async {
      final store = await SealedFileDocStore.open(dir, MemorySecretStore());
      await store.write('x', [1, 2]);
      expect(await (await SealedFileDocStore.open(dir, MemorySecretStore())).read('x'), isNull);
    });
  });

  group('blob cache', () {
    late Directory dir;
    setUp(() async => dir = await Directory.systemTemp.createTemp('blobs'));
    tearDown(() => dir.delete(recursive: true));

    test('assembles chunks into a file, and resumes from the bytes it has', () async {
      final cache = BlobCache(dir);
      final asked = <(String, int)>[];
      cache.request = (id, offset) async {
        asked.add((id, offset));
        return true;
      };
      final got = cache.get('avatar:p/luna');
      cache.onChunk(BlobChunkFrame(seq: 1, id: 'avatar:p/luna', offset: 0, total: 6, data: base64.encode([1, 2, 3]), last: false));
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await cache.resume();
      expect(asked, [('avatar:p/luna', 0), ('avatar:p/luna', 3)]);
      cache.onChunk(BlobChunkFrame(seq: 2, id: 'avatar:p/luna', offset: 3, total: 6, data: base64.encode([4, 5, 6]), last: true));
      final f = await got;
      expect(await f!.readAsBytes(), [1, 2, 3, 4, 5, 6]);
      expect(cache.cached('avatar:p/luna'), isNotNull);
    });

    test('an error chunk fails the wait', () async {
      final cache = BlobCache(dir)..request = (_, _) async => true;
      final got = cache.get('avatar:x');
      cache.onChunk(const BlobChunkFrame(seq: 1, id: 'avatar:x', offset: 0, total: 0, data: '', last: true, error: ErrorInfo(code: 'NOT_FOUND', message: 'no')));
      expect(await got, isNull);
    });

    test('offline: gives up after the timeout', () async {
      final cache = BlobCache(dir)..request = (_, _) async => false;
      expect(await cache.get('avatar:y', timeout: const Duration(milliseconds: 50)), isNull);
    });
  });
}
