/// Fakes for phone media: a camera screen that "takes" a file, a recorder, and a desktop that
/// stores uploads the way the real gateway does (resume, one ack per chunk, hash check).
library;

import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:companion/src/media/media.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'fake_desktop.dart';

class FakeCaptureUi implements CaptureUi {
  FakeCaptureUi(this.dir);
  final Directory dir;
  final List<CaptureRequest> requests = [];

  /// Null: the user cancels.
  Uint8List? bytes = Uint8List.fromList(List.generate(70000, (i) => i * 7 & 0xff));
  int takenAt = 1765044030000;
  int cancels = 0;

  @override
  void cancel() => cancels++;

  @override
  Future<CapturedMedia?> capture(CaptureRequest request) async {
    requests.add(request);
    final b = bytes;
    if (b == null) return null;
    await dir.create(recursive: true);
    final f = File('${dir.path}/shot-${requests.length}.${request.video ? 'mp4' : 'jpg'}');
    await f.writeAsBytes(b);
    return CapturedMedia(path: f.path, mime: request.video ? 'video/mp4' : 'image/jpeg', takenAt: takenAt, durationMs: request.video ? 3000 : null);
  }
}

class FakeRecorder implements VoiceRecorder {
  bool allowed = true;
  String? recording;
  int cancels = 0;

  @override
  Future<bool> permitted() async => allowed;

  @override
  Future<void> start(String path) async => recording = path;

  @override
  Future<String?> stop() async {
    final p = recording;
    recording = null;
    if (p == null) return null;
    File(p).writeAsBytesSync(List.filled(3000, 9));
    return p;
  }

  @override
  Future<void> cancel() async {
    recording = null;
    cancels++;
  }
}

/// The desktop's side of uploads, on a [FakeDesktop].
class UploadServer {
  UploadServer(this.desktop) {
    desktop.frames.listen((e) => _on(e.$1, e.$2));
  }

  final FakeDesktop desktop;
  final Map<String, ({UploadStartFrame start, BytesBuilder bytes, bool complete})> uploads = {};

  /// Ignore this chunk once (by offset), as if it arrived out of place.
  int? dropChunkAt;

  Uint8List bytesOf(String id) => uploads[id]!.bytes.toBytes();

  Future<void> _on(FakeSocket s, Frame f) async {
    switch (f) {
      case UploadStartFrame():
        final old = uploads[f.id];
        if (old == null || old.start.sha256 != f.sha256) uploads[f.id] = (start: f, bytes: BytesBuilder(), complete: false);
        final u = uploads[f.id]!;
        await desktop.send(s, UploadAckFrame(seq: 0, id: f.id, offset: u.complete ? u.start.size : u.bytes.length, complete: u.complete));
      case UploadChunkFrame():
        final u = uploads[f.id];
        if (u == null) return desktop.send(s, UploadErrorFrame(seq: 0, id: f.id, error: const ErrorInfo(code: 'NOT_FOUND', message: 'no such upload')));
        if (f.offset == u.bytes.length && f.offset != dropChunkAt) u.bytes.add(base64.decode(f.data));
        if (f.offset == dropChunkAt) dropChunkAt = null;
        await desktop.send(s, UploadAckFrame(seq: 0, id: f.id, offset: u.bytes.length, complete: false));
      case UploadDoneFrame():
        final u = uploads[f.id]!;
        if (u.bytes.length < u.start.size) return desktop.send(s, UploadAckFrame(seq: 0, id: f.id, offset: u.bytes.length, complete: false));
        if (await sha256Hex(u.bytes.toBytes()) != u.start.sha256) {
          uploads.remove(f.id);
          return desktop.send(s, UploadErrorFrame(seq: 0, id: f.id, error: const ErrorInfo(code: 'INVALID_ARGUMENT', message: 'hash', details: {'reason': 'hash-mismatch'})));
        }
        uploads[f.id] = (start: u.start, bytes: u.bytes, complete: true);
        await desktop.send(s, UploadAckFrame(seq: 0, id: f.id, offset: u.start.size, complete: true));
      default:
        break;
    }
  }
}

/// A record screen that "records" a file (or the user cancels).
class FakeRecordUi implements RecordUi {
  FakeRecordUi(this.dir);
  final Directory dir;
  final List<RecordRequest> requests = [];

  /// Null: the user cancels.
  Uint8List? bytes = Uint8List.fromList(List.generate(40000, (i) => i * 13 & 0xff));
  int takenAt = 1765044030000;
  int durationMs = 4200;
  int cancels = 0;

  @override
  void cancel() => cancels++;

  @override
  Future<CapturedMedia?> record(RecordRequest request) async {
    requests.add(request);
    final b = bytes;
    if (b == null) return null;
    await dir.create(recursive: true);
    final f = File('${dir.path}/voice-${requests.length}.m4a');
    await f.writeAsBytes(b);
    return CapturedMedia(path: f.path, mime: 'audio/mp4', takenAt: takenAt, durationMs: durationMs);
  }
}
