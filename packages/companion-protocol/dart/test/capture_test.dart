/// fixtures/capture.json, written by the TypeScript tests: the Dart side must make the same
/// message bytes and the same Ed25519 signatures, and verify the TypeScript ones.
import 'dart:convert';
import 'dart:typed_data';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';
import 'package:test/test.dart';

import 'helpers.dart';

void main() {
  final f = readJson('fixtures/capture.json') as Map<String, dynamic>;

  test('derives the same public key from the seed', () async {
    final key = await SigningKey.fromSeed(unhex(f['seed']));
    expect(key.publicKeyText, f['publicKey']);
  });

  for (final c in (f['cases'] as List).cast<Map<String, dynamic>>()) {
    test('${c['name']}: same message, same signature, verifies', () async {
      final key = await SigningKey.fromSeed(unhex(f['seed']));
      final fields = c['fields'] as Map<String, dynamic>;
      final loc = fields['location'] == null ? null : CaptureLocation.fromJson(fields['location']);
      final msg = captureMessage(sha256: fields['sha256'], takenAt: fields['takenAt'], deviceId: fields['deviceId'], location: loc);
      expect(utf8.decode(msg), c['message']);
      final proof = await signCapture(key: key, sha256: fields['sha256'], takenAt: fields['takenAt'], deviceId: fields['deviceId'], location: loc);
      expect(jsonDecode(jsonEncode(proof.toJson())), c['proof']);
      expect(await verifyCapture(CaptureProof.fromJson(c['proof']), f['publicKey']), isTrue);
    });
  }

  test('refuses changed fields and other keys', () async {
    final p = CaptureProof.fromJson((f['cases'] as List).first['proof']);
    final changed = CaptureProof(sha256: p.sha256, takenAt: p.takenAt + 1, deviceId: p.deviceId, location: p.location, signature: p.signature);
    expect(await verifyCapture(changed, f['publicKey']), isFalse);
    final other = await SigningKey.fromSeed(List.filled(32, 7));
    expect(await verifyCapture(p, other.publicKey), isFalse);
    expect(await verifyCapture(p, 'nope'), isFalse);
  });

  test('hashes like the TypeScript side', () async {
    expect(await sha256Hex(utf8.encode('not really a jpeg, but bytes all the same')), f['fileSha256']);
  });

  test('rounds locations and refuses unrounded ones', () {
    final r = roundCaptureLocation(lat: 52.5200149, lon: -13.404951, accuracy: 11.6);
    expect(r.toJson(), {'lat': 52.52001, 'lon': -13.40495, 'accuracy': 12});
    expect(() => captureMessage(sha256: 'a' * 64, takenAt: 1, deviceId: 'd', location: const CaptureLocation(lat: 52.520011, lon: 1)), throwsArgumentError);
  });

  test('splits uploads into chunks that fit a frame', () {
    final data = Uint8List(uploadChunkBytes * 2 + 5);
    final all = uploadChunks('up-12345678', data);
    expect(all.map((c) => c.offset), [0, uploadChunkBytes, uploadChunkBytes * 2]);
    for (final c in all) {
      expect(Frame.decode(jsonEncode({...c.toJson(), 'seq': 1})).t, 'upload.chunk');
      expect(utf8.encode(jsonEncode(c.toJson())).length, lessThan(maxFrameBytes));
    }
    expect(uploadChunks('up-12345678', data, uploadChunkBytes).length, 2);
    expect(uploadChunks('up-12345678', data, data.length), isEmpty);
  });
}
