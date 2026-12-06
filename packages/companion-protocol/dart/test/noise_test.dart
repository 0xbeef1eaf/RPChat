import 'dart:convert';
import 'dart:typed_data';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';
import 'package:test/test.dart';

import 'helpers.dart';

void main() {
  group('official Noise test vectors', () {
    final vectors = (readJson('test/vectors/noise-ik.json')['vectors'] as List).cast<Map<String, dynamic>>();

    test('has the vectors for this protocol', () {
      expect(vectors.length, greaterThanOrEqualTo(2));
      for (final v in vectors) {
        expect(v['protocol_name'], noiseProtocolName);
      }
    });

    for (final v in vectors) {
      test('matches ${(v['source'] as String).split('/')[4]}', () async {
        final init = await HandshakeState.initiator(
          s: await NoiseKeyPair.fromPrivate(unhex(v['init_static'])),
          e: await NoiseKeyPair.fromPrivate(unhex(v['init_ephemeral'])),
          rs: unhex(v['init_remote_static']),
          prologue: unhex(v['init_prologue']),
        );
        final resp = await HandshakeState.responder(
          s: await NoiseKeyPair.fromPrivate(unhex(v['resp_static'])),
          e: await NoiseKeyPair.fromPrivate(unhex(v['resp_ephemeral'])),
          prologue: unhex(v['resp_prologue']),
        );
        final msgs = (v['messages'] as List).cast<Map<String, dynamic>>();
        final c1 = await init.writeMessage(unhex(msgs[0]['payload']));
        expect(hex(c1), msgs[0]['ciphertext']);
        expect(hex(await resp.readMessage(c1)), msgs[0]['payload']);
        final c2 = await resp.writeMessage(unhex(msgs[1]['payload']));
        expect(hex(c2), msgs[1]['ciphertext']);
        expect(hex(await init.readMessage(c2)), msgs[1]['payload']);
        final ti = init.split();
        final tr = resp.split();
        if (v['handshake_hash'] != null) {
          expect(hex(ti.handshakeHash), v['handshake_hash']);
          expect(hex(tr.handshakeHash), v['handshake_hash']);
        }
        for (var i = 2; i < msgs.length; i++) {
          final (from, to) = i.isEven ? (ti, tr) : (tr, ti);
          final c = await from.send.encrypt(unhex(msgs[i]['payload']));
          expect(hex(c), msgs[i]['ciphertext']);
          expect(hex(await to.receive.decrypt(c)), msgs[i]['payload']);
        }
      });
    }
  });

  group('handshake', () {
    test('random ephemerals agree, the prologue is rpchat-companion/1', () async {
      expect(noisePrologue, 'rpchat-companion/1');
      final phone = await NoiseKeyPair.generate();
      final desk = await NoiseKeyPair.generate();
      final init = await HandshakeState.initiator(s: phone, rs: desk.publicKey);
      final resp = await HandshakeState.responder(s: desk);
      await resp.readMessage(await init.writeMessage());
      await init.readMessage(await resp.writeMessage());
      final a = init.split();
      final b = resp.split();
      expect(hex(a.handshakeHash), hex(b.handshakeHash));
      expect(hex(b.remoteStatic), hex(phone.publicKey));
      final msg = utf8.encode('{"t":"ping","seq":1,"time":1}');
      expect(await b.receive.decrypt(await a.send.encrypt(msg)), msg);
    });

    test('fails with the wrong desktop key, and on tampering', () async {
      final desk = await NoiseKeyPair.generate();
      final other = await NoiseKeyPair.generate();
      final init = await HandshakeState.initiator(s: await NoiseKeyPair.generate(), rs: other.publicKey);
      final resp = await HandshakeState.responder(s: desk);
      await expectLater(resp.readMessage(await init.writeMessage()), throwsA(isA<NoiseException>()));

      final init2 = await HandshakeState.initiator(s: await NoiseKeyPair.generate(), rs: desk.publicKey);
      final resp2 = await HandshakeState.responder(s: desk);
      final m1 = await init2.writeMessage();
      m1[40] ^= 1;
      await expectLater(resp2.readMessage(m1), throwsA(isA<NoiseException>()));
    });

    test('enforces turn order', () async {
      final desk = await NoiseKeyPair.generate();
      final init = await HandshakeState.initiator(s: await NoiseKeyPair.generate(), rs: desk.publicKey);
      await expectLater(init.readMessage(Uint8List(96)), throwsA(isA<NoiseException>()));
      expect(() => init.split(), throwsA(isA<NoiseException>()));
    });

    test('refuses a low-order public key', () async {
      final k = await NoiseKeyPair.generate();
      await expectLater(noiseDh(k.privateKey, Uint8List(32)), throwsA(isA<NoiseException>()));
    });
  });

  group('CipherState', () {
    test('enforces the message limit', () async {
      final c = CipherState(Uint8List(32));
      expect((await c.encrypt(Uint8List(maxNoisePlaintext))).length, maxNoiseMessage);
      expect(() => c.encrypt(Uint8List(maxNoisePlaintext + 1)), throwsA(isA<NoiseException>()));
      expect(() => c.decrypt(Uint8List(maxNoiseMessage + 1)), throwsA(isA<NoiseException>()));
    });

    test('does not advance the nonce on a failed decrypt', () async {
      final a = CipherState(Uint8List(32)..fillRange(0, 32, 7));
      final b = CipherState(Uint8List(32)..fillRange(0, 32, 7));
      final c = await a.encrypt([1, 2, 3]);
      final bad = Uint8List.fromList(c)..[0] ^= 1;
      await expectLater(b.decrypt(bad), throwsA(isA<NoiseException>()));
      expect(b.nonce, 0);
      expect(await b.decrypt(c), [1, 2, 3]);
    });
  });
}
