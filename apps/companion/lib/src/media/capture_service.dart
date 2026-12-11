/// Trusted captures on the phone: take it with the app's own camera screen, sign
/// `{ sha256, takenAt, deviceId, location? }` with the phone's Ed25519 key, and upload it.
library;

import 'dart:io';
import 'dart:typed_data';

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import '../core/ids.dart';
import 'media.dart';
import 'uploader.dart';

/// A capture with its proof, ready to upload.
class SignedCapture {
  const SignedCapture({required this.media, required this.bytes, required this.proof});
  final CapturedMedia media;
  final Uint8List bytes;
  final CaptureProof proof;
}

/// The user cancelled the camera screen.
class CaptureCancelled implements Exception {}

/// A new upload id (`UploadId`: 8..64 of A-Z a-z 0-9 _ -).
String newUploadId() => randomId('up-');

class CaptureService {
  CaptureService({required this.ui, required this.signingKey, required this.deviceId, required this.uploads, this.location});

  /// Opens the camera screen (waiting for the app to be in front first).
  final Future<CapturedMedia?> Function(CaptureRequest request) ui;
  final Future<SigningKey> Function() signingKey;
  final String Function() deviceId;
  final UploadClient uploads;
  final LocationSource? location;

  /// Takes and signs. Throws [CaptureCancelled].
  Future<SignedCapture> takeAndSign(CaptureRequest request) async {
    final media = await ui(request);
    if (media == null) throw CaptureCancelled();
    return sign(media);
  }

  Future<SignedCapture> sign(CapturedMedia media) async {
    final bytes = await File(media.path).readAsBytes();
    if (bytes.isEmpty) throw const FileSystemException('the camera wrote an empty file');
    final digest = await sha256Hex(bytes);
    CaptureLocation? where;
    try {
      final l = await location?.current();
      if (l != null) where = roundCaptureLocation(lat: l.lat, lon: l.lon, accuracy: l.accuracy);
    } on Object {
      where = null;
    }
    final proof = await signCapture(key: await signingKey(), sha256: digest, takenAt: media.takenAt, deviceId: deviceId(), location: where);
    return SignedCapture(media: media, bytes: bytes, proof: proof);
  }

  /// `capture.take`: take, sign, upload; the `result` value. The file is deleted once uploaded.
  Future<Map<String, Object?>> take(CaptureRequest request) async {
    final s = await takeAndSign(request);
    final id = await upload(s, UploadPurpose.capture);
    return {
      'upload': id,
      'proof': s.proof.toJson(),
      if (s.media.durationMs != null) 'durationMs': s.media.durationMs,
    };
  }

  /// Uploads a signed file as [purpose] and deletes it (uploaded or not). Returns the upload id.
  Future<String> upload(SignedCapture s, UploadPurpose purpose) async {
    final id = newUploadId();
    try {
      await uploads.upload(id: id, data: s.bytes, mime: s.media.mime, purpose: purpose, sha256: s.proof.sha256);
    } finally {
      await deleteQuietly(s.media.path);
    }
    return id;
  }
}

/// `record.take`: a voice recording a character asked for, signed with the same proof as a photo
/// ([CaptureService.sign]) and uploaded as a voice upload.
class RecordService {
  RecordService({required this.ui, required this.signer});

  /// Opens the record screen (waiting for the app to be in front, and the microphone, first).
  final Future<CapturedMedia?> Function(RecordRequest request) ui;
  final CaptureService signer;

  /// Record, sign, upload; the `result` value. Throws [CaptureCancelled]. The file is deleted once uploaded.
  Future<Map<String, Object?>> take(RecordRequest request) async {
    final media = await ui(request);
    if (media == null) throw CaptureCancelled();
    final SignedCapture s;
    try {
      s = await signer.sign(media);
    } on Object {
      await deleteQuietly(media.path);
      rethrow;
    }
    final id = await signer.upload(s, UploadPurpose.voice);
    return {'upload': id, 'proof': s.proof.toJson(), 'durationMs': media.durationMs ?? 0};
  }
}

Future<void> deleteQuietly(String path) async {
  try {
    await File(path).delete();
  } on Object {
    // Gone already.
  }
}
