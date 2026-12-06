/// Pairing: the QR payload, and the proof the phone puts in the first Noise message.
///
///     proof = base64url(HMAC-SHA256(key = code bytes, phoneStaticPub || desktopStaticPub))
///
/// The HMAC key is the 16 decoded bytes of the code, not its text. Mirrors src/pairing.ts.
library;

import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

import 'base64url.dart';
import 'generated/frames.dart';

class PairingException implements Exception {
  PairingException(this.message);
  final String message;
  @override
  String toString() => 'PairingException: $message';
}

/// How long a pairing code stays valid. It is also single-use.
const Duration pairingCodeTtl = Duration(minutes: 10);

/// A fresh one-time pairing code: 16 random bytes, base64url.
String generatePairingCode() {
  final r = Random.secure();
  return toBase64Url(List<int>.generate(16, (_) => r.nextInt(256)));
}

/// The text to put in a QR code. Checks the payload first.
String encodeQrPayload(QrPayload payload) {
  try {
    return jsonEncode(QrPayload.fromJson(payload.toJson()).toJson());
  } on FormatException catch (e) {
    throw PairingException('invalid QR payload: ${e.message}');
  }
}

/// Parses and checks the text of a scanned QR code.
QrPayload parseQrPayload(String text) {
  try {
    return QrPayload.fromJson(jsonDecode(text));
  } on FormatException catch (e) {
    throw PairingException('invalid QR payload: ${e.message}');
  }
}

Uint8List _codeBytes(String code) {
  final Uint8List k;
  try {
    k = fromBase64Url(code);
  } on FormatException {
    throw PairingException('a pairing code is base64url');
  }
  if (k.length != 16) throw PairingException('a pairing code is 16 bytes');
  return k;
}

/// HMAC-SHA256(code, phoneStaticPub || desktopStaticPub).
Future<Uint8List> pairingMac(String code, List<int> phoneStatic, List<int> desktopStatic) async {
  if (phoneStatic.length != 32 || desktopStatic.length != 32) {
    throw PairingException('static keys are 32-byte X25519 public keys');
  }
  final mac = await Hmac.sha256().calculateMac([...phoneStatic, ...desktopStatic], secretKey: SecretKey(_codeBytes(code)));
  return Uint8List.fromList(mac.bytes);
}

/// The proof the phone sends: `{ pair: base64url(mac) }`.
Future<PairingProof> pairingProof(String code, List<int> phoneStatic, List<int> desktopStatic) async =>
    PairingProof(pair: toBase64Url(await pairingMac(code, phoneStatic, desktopStatic)));

/// The payload of Noise message 1 when pairing (UTF-8 JSON).
Uint8List encodePairingPayload(PairingProof proof) => utf8.encode(jsonEncode(proof.toJson()));

/// Reads the payload of Noise message 1: null when empty (an ordinary connection), else a proof.
PairingProof? readPairingPayload(List<int> payload) {
  if (payload.isEmpty) return null;
  try {
    return PairingProof.fromJson(jsonDecode(utf8.decode(payload)));
  } on FormatException catch (e) {
    throw PairingException('invalid pairing proof: ${e.message}');
  }
}

/// Checks a proof in constant time. False for a wrong code or keys; never throws on bad input.
Future<bool> verifyPairingProof(PairingProof proof, String code, List<int> phoneStatic, List<int> desktopStatic) async {
  final Uint8List got;
  final Uint8List want;
  try {
    got = fromBase64Url(proof.pair);
    want = await pairingMac(code, phoneStatic, desktopStatic);
  } on Exception {
    return false;
  }
  if (got.length != want.length) return false;
  var diff = 0;
  for (var i = 0; i < got.length; i++) {
    diff |= got[i] ^ want[i];
  }
  return diff == 0;
}
