/// Local storage. Two kinds:
///
/// - [SecretStore]: small secrets (the phone's static key, the store key). On the phone this is
///   `flutter_secure_storage`, which keeps them under an Android Keystore key.
/// - [DocStore]: named JSON documents (pairing, outbox, chats, settings). On the phone each one is
///   a file sealed with ChaCha20-Poly1305 under a key from the [SecretStore], written atomically.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:math';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

abstract interface class SecretStore {
  Future<String?> read(String key);
  Future<void> write(String key, String value);
  Future<void> delete(String key);
}

abstract interface class DocStore {
  /// The document, or null when there is none (or it cannot be read).
  Future<Object?> read(String name);

  /// Replaces the document. Completes once it is durable.
  Future<void> write(String name, Object? json);

  Future<void> delete(String name);

  /// Removes every document (unpairing).
  Future<void> clear();
}

class MemorySecretStore implements SecretStore {
  final Map<String, String> values = {};
  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async => values[key] = value;
  @override
  Future<void> delete(String key) async => values.remove(key);
}

class MemoryDocStore implements DocStore {
  final Map<String, String> docs = {};
  int writes = 0;
  @override
  Future<Object?> read(String name) async => docs.containsKey(name) ? jsonDecode(docs[name]!) : null;
  @override
  Future<void> write(String name, Object? json) async {
    writes++;
    docs[name] = jsonEncode(json);
  }

  @override
  Future<void> delete(String name) async => docs.remove(name);
  @override
  Future<void> clear() async => docs.clear();
}

/// Files under [dir], each sealed with ChaCha20-Poly1305: `nonce(12) | mac(16) | ciphertext`.
/// Writes go to a temporary file and are renamed into place, one at a time per document.
class SealedFileDocStore implements DocStore {
  SealedFileDocStore(this.dir, this._key);

  final Directory dir;
  final SecretKey _key;
  static final _aead = Chacha20.poly1305Aead();
  final Map<String, Future<void>> _queues = {};

  /// Opens the store, creating its key in [secrets] on first use.
  static Future<SealedFileDocStore> open(Directory dir, SecretStore secrets) async {
    await dir.create(recursive: true);
    var k = await secrets.read('store-key');
    if (k == null) {
      final r = Random.secure();
      k = base64.encode(List<int>.generate(32, (_) => r.nextInt(256)));
      await secrets.write('store-key', k);
    }
    return SealedFileDocStore(dir, SecretKey(base64.decode(k)));
  }

  File _file(String name) {
    if (!RegExp(r'^[A-Za-z0-9_.-]{1,120}$').hasMatch(name)) throw ArgumentError.value(name, 'name');
    return File('${dir.path}/$name.sealed');
  }

  Future<void> _serial(String name, Future<void> Function() op) {
    final prev = _queues[name] ?? Future.value();
    final next = prev.then((_) => op(), onError: (_) => op());
    _queues[name] = next;
    return next;
  }

  @override
  Future<Object?> read(String name) async {
    await (_queues[name] ?? Future.value()).catchError((_) {});
    final f = _file(name);
    if (!await f.exists()) return null;
    try {
      final b = await f.readAsBytes();
      if (b.length < 28) return null;
      final box = SecretBox(b.sublist(28), nonce: b.sublist(0, 12), mac: Mac(b.sublist(12, 28)));
      final clear = await _aead.decrypt(box, secretKey: _key);
      return jsonDecode(utf8.decode(clear));
    } on Object {
      return null;
    }
  }

  @override
  Future<void> write(String name, Object? json) => _serial(name, () async {
        final box = await _aead.encrypt(utf8.encode(jsonEncode(json)), secretKey: _key);
        final out = BytesBuilder(copy: false)
          ..add(box.nonce)
          ..add(box.mac.bytes)
          ..add(box.cipherText);
        final f = _file(name);
        final tmp = File('${f.path}.tmp');
        await tmp.writeAsBytes(out.takeBytes(), flush: true);
        await tmp.rename(f.path);
      });

  @override
  Future<void> delete(String name) => _serial(name, () async {
        final f = _file(name);
        if (await f.exists()) await f.delete();
      });

  @override
  Future<void> clear() async {
    await Future.wait(_queues.values.map((q) => q.catchError((_) {})));
    if (await dir.exists()) {
      await for (final e in dir.list()) {
        if (e is File) await e.delete();
      }
    }
  }
}
