/// A desktop in memory: the responder side of Noise IK (the real protocol package code) behind
/// a fake transport, so connection tests run the real handshake and real encryption.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:companion/src/protocol/transport.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class FakeSocket implements TransportSocket {
  FakeSocket(this.desktop, this.url);
  final FakeDesktop desktop;
  final Uri url;
  final _toPhone = StreamController<Uint8List>();
  int? _closeCode;
  bool closed = false;

  @override
  Stream<Uint8List> get messages => _toPhone.stream;

  @override
  Uri? get httpBase => null;

  @override
  void send(Uint8List bytes) {
    if (closed) return;
    unawaited(desktop._fromPhone(this, bytes));
  }

  @override
  void sendText(String text) => send(Uint8List.fromList(utf8.encode(text)));

  /// The desktop closes with [code].
  void closeFromDesktop(int code) {
    if (closed) return;
    closed = true;
    _closeCode = code;
    unawaited(_toPhone.close());
  }

  void deliver(Uint8List b) {
    if (!closed) _toPhone.add(b);
  }

  @override
  Future<void> close([int? code, String? reason]) async {
    if (closed) return;
    closed = true;
    _closeCode ??= code;
    await _toPhone.close();
    desktop._closed(this);
  }

  @override
  int? get closeCode => _closeCode;

  @override
  String? get closeReason => null;
}

class FakeTransport implements Transport {
  FakeTransport(this.desktop);
  final FakeDesktop desktop;
  final List<Uri> attempts = [];

  @override
  Future<TransportSocket> connect(
    Uri url, {
    Duration timeout = const Duration(seconds: 10),
    String? tlsFingerprint,
    Map<String, String>? headers,
  }) async {
    attempts.add(url);
    if (!desktop.up || !desktop.reachable.contains(url.toString())) throw StateError('unreachable: $url');
    final s = FakeSocket(desktop, url);
    desktop.sockets.add(s);
    return s;
  }
}

class _Session {
  _Session(this.hs);
  final HandshakeState hs;
  NoiseTransport? noise;
  Future<void> rx = Future.value();
  Future<void> tx = Future.value();
}

class FakeDesktop {
  FakeDesktop(this.key, {this.reachable = const {'ws://desk:47841'}});

  static Future<FakeDesktop> create({Set<String> reachable = const {'ws://desk:47841'}}) async =>
      FakeDesktop(await NoiseKeyPair.generate(), reachable: reachable);

  final NoiseKeyPair key;
  Set<String> reachable;
  bool up = true;

  /// Phone static keys (base64url) that are paired.
  final Set<String> paired = {};

  /// A live pairing code, if any.
  String? code;

  /// Answer hello with welcome by itself (pairing: only once the user said yes).
  bool autoWelcome = true;
  bool autoPong = true;
  List<Character> characters = const [Character(ref: 'p/luna', name: 'Luna', avatar: 'avatar:p/luna')];

  /// Highest reliable seq received from the phone (the desktop's outbox lastReceived).
  int lastReliable = 0;
  int _seq = 0;
  final List<FakeSocket> sockets = [];
  final Map<FakeSocket, _Session> _sessions = {};
  final List<Frame> received = [];
  final _frames = StreamController<(FakeSocket, Frame)>.broadcast(sync: true);
  Stream<(FakeSocket, Frame)> get frames => _frames.stream;
  Uint8List? lastPairingPayload;

  FakeSocket? get live => sockets.where((s) => !s.closed && _sessions[s]?.noise != null).lastOrNull;

  Future<void> _fromPhone(FakeSocket s, Uint8List bytes) {
    final sess = _sessions[s];
    if (sess == null) return _handshake(s, bytes);
    sess.rx = sess.rx.then((_) => _frame(s, sess, bytes));
    return sess.rx;
  }

  Future<void> _handshake(FakeSocket s, Uint8List msg1) async {
    final hs = await HandshakeState.responder(s: key);
    final sess = _sessions[s] = _Session(hs);
    final payload = await hs.readMessage(msg1);
    lastPairingPayload = payload;
    final phone = toBase64Url(hs.remoteStatic!);
    if (!paired.contains(phone)) {
      final proof = readPairingPayload(payload);
      if (proof == null) return s.closeFromDesktop(CloseCodes.unknownDevice);
      final c = code;
      if (c == null || !await verifyPairingProof(proof, c, hs.remoteStatic!, key.publicKey)) {
        return s.closeFromDesktop(CloseCodes.badPairing);
      }
    }
    final msg2 = await hs.writeMessage();
    sess.noise = hs.split();
    s.deliver(msg2);
  }

  String phoneKey(FakeSocket s) => toBase64Url(_sessions[s]!.hs.remoteStatic!);

  Future<void> _frame(FakeSocket s, _Session sess, Uint8List bytes) async {
    final f = Frame.decode(utf8.decode(await sess.noise!.receive.decrypt(bytes)));
    if (f.info.reliable) {
      if (f.seq <= lastReliable) {
        _frames.add((s, f));
        return; // a repeat
      }
      lastReliable = f.seq;
    }
    received.add(f);
    _frames.add((s, f));
    switch (f) {
      case HelloFrame() when autoWelcome:
        accept(s);
      case PingFrame() when autoPong:
        await send(s, PongFrame(seq: 0, time: f.time));
      default:
        break;
    }
  }

  /// The user said yes (or the device was already paired): store it and send welcome.
  void accept(FakeSocket s) {
    paired.add(phoneKey(s));
    code = null;
    unawaited(send(s, WelcomeFrame(seq: 0, ack: lastReliable, name: 'Desk', protocol: protocolVersion, characters: characters, serverTime: 1)));
  }

  Future<void> send(FakeSocket s, Frame f) {
    final sess = _sessions[s]!;
    final out = f.withHeader(seq: ++_seq, ack: f.ack ?? (lastReliable == 0 ? null : lastReliable));
    sess.tx = sess.tx.then((_) async {
      final b = await sess.noise!.send.encrypt(utf8.encode(out.encode()));
      s.deliver(b);
    });
    return sess.tx;
  }

  Future<void> sendLive(Frame f) => send(live!, f);

  /// Sends raw JSON as a frame, bypassing the frame types: for what the phone cannot parse.
  Future<void> sendRawJsonLive(Map<String, Object?> json) {
    final s = live!;
    final sess = _sessions[s]!;
    sess.tx = sess.tx.then((_) async => s.deliver(await sess.noise!.send.encrypt(utf8.encode(jsonEncode({...json, 'seq': ++_seq})))));
    return sess.tx;
  }

  Future<void> ack() => sendLive(AckFrame(seq: 0, ack: lastReliable));

  void _closed(FakeSocket s) {}

  /// Waits for the next frame of type [T] from the phone.
  Future<T> next<T extends Frame>({Duration timeout = const Duration(seconds: 5)}) =>
      frames.map((e) => e.$2).where((f) => f is T).cast<T>().first.timeout(timeout);
}
