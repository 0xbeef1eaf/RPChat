/// Noise_IK_25519_ChaChaPoly_SHA256 (Noise spec revision 34) on package:cryptography.
///
/// The phone is the initiator: it knows the desktop's static key from the QR code. The desktop is
/// the responder. This mirrors src/noise.ts; both are checked against the official vectors and
/// the shared fixtures.
///
///     IK:
///       <- s
///       ...
///       -> e, es, s, ss
///       <- e, ee, se
library;

import 'dart:convert';
import 'dart:typed_data';

import 'package:cryptography/cryptography.dart';

const String noiseProtocolName = 'Noise_IK_25519_ChaChaPoly_SHA256';

/// The prologue both sides mix in.
const String noisePrologue = 'rpchat-companion/1';

/// The largest Noise message, handshake or transport, in bytes.
const int maxNoiseMessage = 65535;

/// The largest plaintext of one transport message.
const int maxNoisePlaintext = maxNoiseMessage - _tagLen;

const int _tagLen = 16;
const int _dhLen = 32;
const int _hashLen = 32;
// Dart ints are signed 64-bit; the spec's limit (2^64 - 1) is out of reach anyway.
const int _maxNonce = 0x7fffffffffffffff;

class NoiseException implements Exception {
  NoiseException(this.message);
  final String message;
  @override
  String toString() => 'NoiseException: $message';
}

final _x25519 = X25519();
final _aead = Chacha20.poly1305Aead();
final _sha256 = Sha256();
final _hmac = Hmac.sha256();

/// An X25519 key pair as raw bytes.
class NoiseKeyPair {
  NoiseKeyPair._(this.privateKey, this.publicKey);

  final Uint8List privateKey;
  final Uint8List publicKey;

  /// A fresh key pair.
  static Future<NoiseKeyPair> generate() async {
    final kp = await _x25519.newKeyPair();
    return fromPrivate(await kp.extractPrivateKeyBytes());
  }

  /// The key pair for a raw 32-byte private key.
  static Future<NoiseKeyPair> fromPrivate(List<int> privateKey) async {
    if (privateKey.length != _dhLen) throw NoiseException('an X25519 private key is 32 bytes');
    final kp = await _x25519.newKeyPairFromSeed(privateKey);
    final pub = await kp.extractPublicKey();
    return NoiseKeyPair._(Uint8List.fromList(privateKey), Uint8List.fromList(pub.bytes));
  }
}

/// X25519. Throws on an all-zero result (a low-order public key).
Future<Uint8List> noiseDh(List<int> privateKey, List<int> publicKey) async {
  if (publicKey.length != _dhLen) throw NoiseException('an X25519 public key is 32 bytes');
  final kp = await _x25519.newKeyPairFromSeed(privateKey);
  final secret = await _x25519.sharedSecretKey(
    keyPair: kp,
    remotePublicKey: SimplePublicKey(publicKey, type: KeyPairType.x25519),
  );
  final out = Uint8List.fromList(await secret.extractBytes());
  if (out.every((b) => b == 0)) throw NoiseException('X25519 produced an all-zero shared secret');
  return out;
}

Future<Uint8List> _hash(List<int> data) async => Uint8List.fromList((await _sha256.hash(data)).bytes);

Future<Uint8List> _mac(List<int> key, List<int> data) async =>
    Uint8List.fromList((await _hmac.calculateMac(data, secretKey: SecretKey(key))).bytes);

/// HKDF as the Noise spec defines it (section 4.3).
Future<List<Uint8List>> noiseHkdf(List<int> chainingKey, List<int> ikm, int outputs) async {
  final temp = await _mac(chainingKey, ikm);
  final o1 = await _mac(temp, [1]);
  final o2 = await _mac(temp, [...o1, 2]);
  if (outputs == 2) return [o1, o2];
  return [o1, o2, await _mac(temp, [...o2, 3])];
}

Uint8List _concat(List<List<int>> parts) {
  final b = BytesBuilder(copy: false);
  for (final p in parts) {
    b.add(p);
  }
  return b.toBytes();
}

/// A Noise CipherState: a key and a 64-bit counter used as the nonce.
///
/// Calls must not overlap: await each one before the next.
class CipherState {
  CipherState([List<int>? key]) {
    if (key != null) initializeKey(key);
  }

  Uint8List? _k;
  int _n = 0;
  bool _busy = false;

  void initializeKey(List<int> key) {
    if (key.length != 32) throw NoiseException('a cipher key is 32 bytes');
    _k = Uint8List.fromList(key);
    _n = 0;
  }

  bool get hasKey => _k != null;

  /// The next nonce.
  int get nonce => _n;

  List<int> _nonceBytes(int n) {
    final b = ByteData(12);
    b.setUint64(4, n, Endian.little);
    return b.buffer.asUint8List();
  }

  void _enter() {
    if (_busy) throw StateError('CipherState calls must not overlap');
    if (_n >= _maxNonce) throw NoiseException('nonce exhausted');
    _busy = true;
  }

  Future<Uint8List> encryptWithAd(List<int> ad, List<int> plaintext) async {
    final k = _k;
    if (k == null) return Uint8List.fromList(plaintext);
    _enter();
    try {
      final box = await _aead.encrypt(plaintext, secretKey: SecretKey(k), nonce: _nonceBytes(_n), aad: ad);
      _n++;
      return _concat([box.cipherText, box.mac.bytes]);
    } finally {
      _busy = false;
    }
  }

  Future<Uint8List> decryptWithAd(List<int> ad, List<int> ciphertext) async {
    final k = _k;
    if (k == null) return Uint8List.fromList(ciphertext);
    if (ciphertext.length < _tagLen) throw NoiseException('ciphertext shorter than the tag');
    _enter();
    try {
      final split = ciphertext.length - _tagLen;
      final box = SecretBox(ciphertext.sublist(0, split), nonce: _nonceBytes(_n), mac: Mac(ciphertext.sublist(split)));
      final List<int> out;
      try {
        out = await _aead.decrypt(box, secretKey: SecretKey(k), aad: ad);
      } on SecretBoxAuthenticationError {
        throw NoiseException('decryption failed');
      }
      // The nonce only advances on success, so a forged message does not desynchronise the channel.
      _n++;
      return Uint8List.fromList(out);
    } finally {
      _busy = false;
    }
  }

  /// Seals one transport message (at most [maxNoisePlaintext] bytes in).
  Future<Uint8List> encrypt(List<int> plaintext) {
    if (_k == null) throw NoiseException('cipher has no key');
    if (plaintext.length > maxNoisePlaintext) throw NoiseException('plaintext over $maxNoisePlaintext bytes');
    return encryptWithAd(const [], plaintext);
  }

  /// Opens one transport message (at most [maxNoiseMessage] bytes in).
  Future<Uint8List> decrypt(List<int> ciphertext) {
    if (_k == null) throw NoiseException('cipher has no key');
    if (ciphertext.length > maxNoiseMessage) throw NoiseException('message over $maxNoiseMessage bytes');
    return decryptWithAd(const [], ciphertext);
  }
}

class _SymmetricState {
  _SymmetricState(this.ck, this.h);

  final CipherState cipher = CipherState();
  Uint8List ck;
  Uint8List h;

  static Future<_SymmetricState> create(String protocolName) async {
    final name = utf8.encode(protocolName);
    final Uint8List h;
    if (name.length <= _hashLen) {
      h = Uint8List(_hashLen)..setAll(0, name);
    } else {
      h = await _hash(name);
    }
    return _SymmetricState(Uint8List.fromList(h), h);
  }

  Future<void> mixKey(List<int> ikm) async {
    final out = await noiseHkdf(ck, ikm, 2);
    ck = out[0];
    cipher.initializeKey(out[1]);
  }

  Future<void> mixHash(List<int> data) async {
    h = await _hash([...h, ...data]);
  }

  Future<Uint8List> encryptAndHash(List<int> plaintext) async {
    final c = await cipher.encryptWithAd(h, plaintext);
    await mixHash(c);
    return c;
  }

  Future<Uint8List> decryptAndHash(List<int> ciphertext) async {
    final p = await cipher.decryptWithAd(h, ciphertext);
    await mixHash(ciphertext);
    return p;
  }

  Future<List<CipherState>> split() async {
    final out = await noiseHkdf(ck, const [], 2);
    return [CipherState(out[0]), CipherState(out[1])];
  }
}

/// The two directions of an established channel.
class NoiseTransport {
  NoiseTransport(this.send, this.receive, this.handshakeHash, this.remoteStatic);

  /// Seals what this side sends.
  final CipherState send;

  /// Opens what the peer sends.
  final CipherState receive;

  /// The handshake hash: the same on both sides, unique to this session.
  final Uint8List handshakeHash;

  /// The peer's static public key.
  final Uint8List remoteStatic;
}

enum NoiseRole { initiator, responder }

/// The IK handshake as a two-step state machine. The initiator calls [writeMessage] then
/// [readMessage]; the responder [readMessage] then [writeMessage]. Then [split].
class HandshakeState {
  HandshakeState._(this.role, this._ss, this._s, this._rs, this._fixedE);

  final NoiseRole role;
  final _SymmetricState _ss;
  final NoiseKeyPair _s;
  final NoiseKeyPair? _fixedE;
  NoiseKeyPair? _e;
  Uint8List? _rs;
  Uint8List? _re;
  int _step = 0;
  bool _busy = false;
  NoiseTransport? _transport;

  static Future<HandshakeState> _create(
      NoiseRole role, NoiseKeyPair s, List<int>? rs, NoiseKeyPair? e, List<int>? prologue) async {
    final ss = await _SymmetricState.create(noiseProtocolName);
    await ss.mixHash(prologue ?? utf8.encode(noisePrologue));
    // Pre-message pattern "<- s": both sides hash the responder's static key.
    await ss.mixHash(role == NoiseRole.initiator ? rs! : s.publicKey);
    return HandshakeState._(role, ss, s, rs == null ? null : Uint8List.fromList(rs), e);
  }

  /// The phone's side. [rs] is the desktop's static public key from the QR code. [e] fixes the
  /// ephemeral key: only for test vectors.
  static Future<HandshakeState> initiator(
      {required NoiseKeyPair s, required List<int> rs, NoiseKeyPair? e, List<int>? prologue}) {
    if (rs.length != _dhLen) throw NoiseException('the remote static key is 32 bytes');
    return _create(NoiseRole.initiator, s, rs, e, prologue);
  }

  /// The desktop's side.
  static Future<HandshakeState> responder({required NoiseKeyPair s, NoiseKeyPair? e, List<int>? prologue}) =>
      _create(NoiseRole.responder, s, null, e, prologue);

  /// True once both messages have gone through.
  bool get complete => _step == 2;

  /// The peer's static key: the initiator knows it from the start, the responder after message 1.
  Uint8List? get remoteStatic => _rs;

  /// The running handshake hash.
  Uint8List get handshakeHash => Uint8List.fromList(_ss.h);

  bool get _myTurnToWrite => role == NoiseRole.initiator ? _step == 0 : _step == 1;

  void _enter(bool writing) {
    if (_busy) throw StateError('handshake calls must not overlap');
    if (complete) throw NoiseException('handshake already complete');
    if (writing != _myTurnToWrite) throw NoiseException("not this side's turn to ${writing ? 'write' : 'read'}");
    _busy = true;
  }

  Future<Uint8List> writeMessage([List<int> payload = const []]) async {
    _enter(true);
    try {
      final ss = _ss;
      final e = _fixedE ?? await NoiseKeyPair.generate();
      _e = e;
      final parts = <List<int>>[e.publicKey];
      await ss.mixHash(e.publicKey);
      if (role == NoiseRole.initiator) {
        await ss.mixKey(await noiseDh(e.privateKey, _rs!)); // es
        parts.add(await ss.encryptAndHash(_s.publicKey)); // s
        await ss.mixKey(await noiseDh(_s.privateKey, _rs!)); // ss
      } else {
        await ss.mixKey(await noiseDh(e.privateKey, _re!)); // ee
        await ss.mixKey(await noiseDh(e.privateKey, _rs!)); // se
      }
      parts.add(await ss.encryptAndHash(payload));
      final msg = _concat(parts);
      if (msg.length > maxNoiseMessage) throw NoiseException('handshake message over $maxNoiseMessage bytes');
      _step++;
      if (complete) await _finish();
      return msg;
    } finally {
      _busy = false;
    }
  }

  Future<Uint8List> readMessage(List<int> message) async {
    _enter(false);
    try {
      if (message.length > maxNoiseMessage) throw NoiseException('handshake message over $maxNoiseMessage bytes');
      final ss = _ss;
      var off = 0;
      List<int> take(int n) {
        if (off + n > message.length) throw NoiseException('handshake message too short');
        final out = message.sublist(off, off + n);
        off += n;
        return out;
      }

      final re = Uint8List.fromList(take(_dhLen));
      _re = re;
      await ss.mixHash(re);
      if (role == NoiseRole.responder) {
        await ss.mixKey(await noiseDh(_s.privateKey, re)); // es
        final rs = await ss.decryptAndHash(take(_dhLen + _tagLen)); // s
        _rs = rs;
        await ss.mixKey(await noiseDh(_s.privateKey, rs)); // ss
      } else {
        await ss.mixKey(await noiseDh(_e!.privateKey, re)); // ee
        await ss.mixKey(await noiseDh(_s.privateKey, re)); // se
      }
      final payload = await ss.decryptAndHash(message.sublist(off));
      _step++;
      if (complete) await _finish();
      return payload;
    } finally {
      _busy = false;
    }
  }

  Future<void> _finish() async {
    final c = await _ss.split();
    final i = role == NoiseRole.initiator;
    _transport = NoiseTransport(i ? c[0] : c[1], i ? c[1] : c[0], Uint8List.fromList(_ss.h), _rs!);
  }

  /// The transport ciphers. Only once the handshake is complete.
  NoiseTransport split() {
    final t = _transport;
    if (t == null) throw NoiseException('handshake not complete');
    return t;
  }
}
