/// Trusted captures and uploads: the same rules as src/capture.ts and the upload part of
/// src/codec.ts. The phone signs `{ sha256, takenAt, deviceId, location? }` of each capture with
/// an Ed25519 key kept next to its static key, and sends the public half in `hello.signingKey`.
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import 'base64url.dart';
import 'constants.dart';
import 'generated/frames.dart';

/// The first line of every signed capture message.
const String captureContext = 'rpchat-capture/1';

final Ed25519 _ed25519 = Ed25519();

/// An Ed25519 key pair for capture proofs.
class SigningKey {
  SigningKey._(this._pair, this.seed, this.publicKey);

  final SimpleKeyPair _pair;

  /// The 32-byte seed. Keep it secret, next to the static key.
  final Uint8List seed;

  /// The 32-byte public key.
  final Uint8List publicKey;

  /// The public key as `hello.signingKey` carries it.
  String get publicKeyText => toBase64Url(publicKey);

  static Future<SigningKey> fromSeed(List<int> seed) async {
    if (seed.length != 32) throw ArgumentError('an Ed25519 seed is 32 bytes');
    final pair = await _ed25519.newKeyPairFromSeed(seed);
    final pub = await pair.extractPublicKey();
    return SigningKey._(pair, Uint8List.fromList(seed), Uint8List.fromList(pub.bytes));
  }

  static Future<SigningKey> generate() async {
    final pair = await _ed25519.newKeyPair();
    return fromSeed(await pair.extractPrivateKeyBytes());
  }
}

int? _e5(double x) {
  final n = (x * 1e5).round();
  return (x * 1e5 - n).abs() < 1e-6 ? n : null;
}

/// A location rounded the way a proof needs: 5 decimals, whole metres.
CaptureLocation roundCaptureLocation({required double lat, required double lon, double? accuracy}) => CaptureLocation(
      lat: (lat * 1e5).round() / 1e5,
      lon: (lon * 1e5).round() / 1e5,
      accuracy: accuracy == null ? null : (accuracy < 0 ? 0 : accuracy.round()),
    );

/// The exact bytes that are signed. Throws [ArgumentError] when a coordinate has more than 5 decimals.
Uint8List captureMessage({required String sha256, required int takenAt, required String deviceId, CaptureLocation? location}) {
  var where = '-';
  if (location != null) {
    final lat = _e5(location.lat);
    final lon = _e5(location.lon);
    if (lat == null || lon == null) throw ArgumentError('capture coordinates must have at most 5 decimals');
    where = '$lat,$lon,${location.accuracy ?? ''}';
  }
  return Uint8List.fromList(utf8.encode([captureContext, sha256, '$takenAt', deviceId, where].join('\n')));
}

Future<CaptureProof> signCapture({
  required SigningKey key,
  required String sha256,
  required int takenAt,
  required String deviceId,
  CaptureLocation? location,
}) async {
  final msg = captureMessage(sha256: sha256, takenAt: takenAt, deviceId: deviceId, location: location);
  final sig = await _ed25519.sign(msg, keyPair: key._pair);
  return CaptureProof(sha256: sha256, takenAt: takenAt, deviceId: deviceId, location: location, signature: toBase64Url(sig.bytes));
}

/// True when [proof] is signed by [publicKey] (32 bytes, or its base64url text). Never throws.
Future<bool> verifyCapture(CaptureProof proof, Object publicKey) async {
  try {
    final pub = publicKey is String ? fromBase64Url(publicKey) : Uint8List.fromList(publicKey as List<int>);
    final sig = fromBase64Url(proof.signature);
    if (pub.length != 32 || sig.length != 64) return false;
    final msg = captureMessage(sha256: proof.sha256, takenAt: proof.takenAt, deviceId: proof.deviceId, location: proof.location);
    return await _ed25519.verify(msg, signature: Signature(sig, publicKey: SimplePublicKey(pub, type: KeyPairType.ed25519)));
  } on Object {
    return false;
  }
}

/// Lowercase hex SHA-256, as `upload.start.sha256` and the proof carry it.
Future<String> sha256Hex(List<int> data) async {
  final h = await Sha256().hash(data);
  return h.bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
}

/// Raw bytes per upload.chunk.
const int uploadChunkBytes = blobChunkBytes;

/// The largest upload.
const int maxUploadBytes = maxBlobBytes;

/// upload.chunk frames the phone may send ahead of the last upload.ack.
const int uploadWindow = 8;

/// The upload.chunk frames of [data] from [offset] on (seq 0: the outbox numbers them).
List<UploadChunkFrame> uploadChunks(String id, Uint8List data, [int offset = 0]) {
  if (data.length > maxUploadBytes) throw ArgumentError('upload too large');
  final out = <UploadChunkFrame>[];
  for (var at = offset.clamp(0, data.length); at < data.length; at += uploadChunkBytes) {
    final end = at + uploadChunkBytes < data.length ? at + uploadChunkBytes : data.length;
    out.add(UploadChunkFrame(seq: 0, id: id, offset: at, data: base64.encode(Uint8List.sublistView(data, at, end))));
  }
  return out;
}
