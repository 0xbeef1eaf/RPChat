/// The shared fixtures written by the TypeScript tests. Passing them proves the two sides
/// interoperate: same handshake bytes, same MAC, same accepted and rejected frames.
import 'dart:convert';
import 'dart:io';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';
import 'package:test/test.dart';

import 'helpers.dart';

void main() {
  group('handshake transcripts', () {
    final f = readJson('fixtures/noise/handshake.json') as Map<String, dynamic>;

    test('use this protocol and prologue', () {
      expect(f['protocol'], noiseProtocolName);
      expect(utf8.decode(unhex(f['prologue'])), noisePrologue);
    });

    for (final c in (f['cases'] as List).cast<Map<String, dynamic>>()) {
      test('${c['name']}: the phone side reproduces every byte', () async {
        final init = await HandshakeState.initiator(
          s: await NoiseKeyPair.fromPrivate(unhex(c['phone']['static']['private'])),
          e: await NoiseKeyPair.fromPrivate(unhex(c['phone']['ephemeral']['private'])),
          rs: unhex(c['desktop']['static']['public']),
        );
        expect(hex((await NoiseKeyPair.fromPrivate(unhex(c['phone']['static']['private']))).publicKey),
            c['phone']['static']['public']);
        expect(hex(await init.writeMessage(unhex(c['message1']['payload']))), c['message1']['ciphertext']);
        expect(hex(await init.readMessage(unhex(c['message2']['ciphertext']))), c['message2']['payload']);
        final t = init.split();
        expect(hex(t.handshakeHash), c['handshakeHash']);
        for (final m in (c['transport'] as List).cast<Map<String, dynamic>>()) {
          if (m['from'] == 'phone') {
            expect(hex(await t.send.encrypt(utf8.encode(m['plaintext']))), m['ciphertext']);
          } else {
            final text = utf8.decode(await t.receive.decrypt(unhex(m['ciphertext'])));
            expect(text, m['plaintext']);
            expect(Frame.decode(text).toJson(), jsonDecode(m['plaintext']));
          }
        }
      });

      test('${c['name']}: the desktop side reproduces every byte', () async {
        final resp = await HandshakeState.responder(
          s: await NoiseKeyPair.fromPrivate(unhex(c['desktop']['static']['private'])),
          e: await NoiseKeyPair.fromPrivate(unhex(c['desktop']['ephemeral']['private'])),
        );
        expect(hex(await resp.readMessage(unhex(c['message1']['ciphertext']))), c['message1']['payload']);
        expect(hex(resp.remoteStatic!), c['phone']['static']['public']);
        expect(hex(await resp.writeMessage(unhex(c['message2']['payload']))), c['message2']['ciphertext']);
        final t = resp.split();
        for (final m in (c['transport'] as List).cast<Map<String, dynamic>>()) {
          if (m['from'] == 'desktop') {
            expect(hex(await t.send.encrypt(utf8.encode(m['plaintext']))), m['ciphertext']);
          } else {
            expect(utf8.decode(await t.receive.decrypt(unhex(m['ciphertext']))), m['plaintext']);
          }
        }
      });
    }
  });

  group('pairing', () {
    final f = readJson('fixtures/pairing.json') as Map<String, dynamic>;
    final phone = unhex(f['phoneStaticPublic']);
    final desk = unhex(f['desktopStaticPublic']);

    test('computes the same MAC and proof', () async {
      expect(hex(fromBase64Url(f['code'])), f['codeHex']);
      expect(hex(await pairingMac(f['code'], phone, desk)), f['mac']);
      final proof = await pairingProof(f['code'], phone, desk);
      expect(proof.toJson(), f['proof']);
      expect(utf8.decode(encodePairingPayload(proof)), f['payload']);
    });

    test('verifies only with the right code and keys', () async {
      final proof = readPairingPayload(utf8.encode(f['payload']))!;
      expect(await verifyPairingProof(proof, f['code'], phone, desk), isTrue);
      expect(await verifyPairingProof(proof, f['wrongCode'], phone, desk), isFalse);
      expect(await verifyPairingProof(proof, f['code'], desk, phone), isFalse);
      expect(readPairingPayload(const []), isNull);
      expect(() => readPairingPayload(utf8.encode('{"pair":1}')), throwsA(isA<PairingException>()));
    });

    test('encodes and parses the QR payload like the desktop', () {
      final qr = parseQrPayload(f['qr']['text']);
      expect(qr.toJson(), f['qr']['payload']);
      expect(encodeQrPayload(qr), f['qr']['text']);
      expect(() => parseQrPayload(jsonEncode({...f['qr']['payload'], 'v': 2})), throwsA(isA<PairingException>()));
    });
  });

  group('frames', () {
    final dir = Directory('${pkgRoot.path}/fixtures/frames');
    final files = dir.listSync().whereType<File>().where((f) => f.path.endsWith('.json')).toList()
      ..sort((a, b) => a.path.compareTo(b.path));

    test('there is a fixture for every frame type', () {
      final types = files.map((f) => f.uri.pathSegments.last.replaceAll(RegExp(r'\.json$'), '')).toSet();
      expect(types, frameInfo.keys.toSet());
    });

    for (final file in files) {
      final f = jsonDecode(file.readAsStringSync()) as Map<String, dynamic>;
      test('${f['type']}: accepts and round-trips the valid examples', () {
        for (final v in f['valid'] as List) {
          final frame = Frame.fromJson(v);
          expect(frame.t, f['type']);
          expect(frame.toJson(), v);
          expect(jsonDecode(Frame.decode(jsonEncode(v)).encode()), v);
          final moved = frame.withHeader(seq: 99, ack: 5);
          expect(moved.seq, 99);
          expect(moved.ack, 5);
        }
      });

      test('${f['type']}: rejects the invalid examples', () {
        for (final inv in (f['invalid'] as List).cast<Map<String, dynamic>>()) {
          expect(() => Frame.fromJson(inv['frame']), throwsA(isA<FormatException>()), reason: inv['why'] as String);
        }
      });
    }

    test('typed event data', () {
      final e = Frame.fromJson({
        't': 'event', 'seq': 1, 'id': 'e', 'name': 'button',
        'data': {'messageId': 'm', 'buttonId': 'b'}, 'at': 1,
      }) as EventFrame;
      expect(e.name, EventName.button);
      expect((e.data as ButtonEventData).buttonId, 'b');
      expect(frameInfo['event']!.reliable, isTrue);
      expect(frameInfo['ping']!.reliable, isFalse);
    });
  });
}
