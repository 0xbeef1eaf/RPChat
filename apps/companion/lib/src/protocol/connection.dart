/// The phone's connection to its desktop: WebSocket, Noise IK as the initiator, hello/welcome,
/// the outbox (seq, ack, replay), ping/pong, and reconnecting with backoff.
///
///     idle → connecting → handshaking → waitingWelcome → online
///                ↑                                         │ socket closed / no pong
///                └──────────── backoff ←───────────────────┘
///     any state → stopped   (stop(), or an end that must not retry: revoked, rejected, …)
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show debugPrint;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'outbox.dart';
import 'transport.dart';

enum ConnectionPhase { idle, connecting, handshaking, waitingWelcome, online, backoff, stopped }

/// Why a connection stopped for good. Anything else is retried.
enum ConnectionEnd {
  /// The desktop revoked this phone (bye `revoked`, close 4004).
  revoked,

  /// The desktop does not know this phone's key any more (close 4001 on a normal connection).
  unknownDevice,

  /// The user said no on the desktop (bye `rejected`).
  rejected,

  /// The pairing code was wrong, expired or used (close 4002).
  badPairing,

  /// The desktop speaks another protocol version (bye `unsupported-version`, close 4003).
  unsupportedVersion,

  /// Pairing only: the desktop could not be reached, or dropped before welcome.
  unreachable,
}

/// What to do after a socket ends.
enum EndAction { retry, retrySlow, stop }

/// Decides how a socket end is handled, from the `bye` reason (if one came) and the close code.
({EndAction action, ConnectionEnd? end}) classifyEnd({ByeReason? bye, int? closeCode, required bool pairing}) {
  if (bye == ByeReason.revoked || closeCode == CloseCodes.revoked) {
    return (action: EndAction.stop, end: ConnectionEnd.revoked);
  }
  if (bye == ByeReason.rejected) return (action: EndAction.stop, end: ConnectionEnd.rejected);
  if (bye == ByeReason.unsupportedVersion || closeCode == CloseCodes.unsupportedVersion) {
    return (action: EndAction.stop, end: ConnectionEnd.unsupportedVersion);
  }
  if (closeCode == CloseCodes.badPairing) return (action: EndAction.stop, end: ConnectionEnd.badPairing);
  if (closeCode == CloseCodes.unknownDevice) {
    return (action: EndAction.stop, end: pairing ? ConnectionEnd.badPairing : ConnectionEnd.unknownDevice);
  }
  if (pairing) return (action: EndAction.stop, end: ConnectionEnd.unreachable);
  if (bye == ByeReason.replaced) return (action: EndAction.retrySlow, end: null);
  return (action: EndAction.retry, end: null);
}

/// The delay before reconnect attempt [attempt] (0-based): 1 s doubling to [max], ±20 % jitter.
Duration backoffDelay(int attempt, {Random? random, Duration max = const Duration(seconds: 60)}) {
  final base = min(max.inMilliseconds, 1000 * pow(2, min(attempt, 16)).toInt());
  final jitter = 0.8 + 0.4 * (random ?? Random()).nextDouble();
  return Duration(milliseconds: (base * jitter).round());
}

class ConnectionTimings {
  const ConnectionTimings({
    this.connectTimeout = const Duration(seconds: 10),
    this.handshakeTimeout = const Duration(seconds: 10),
    this.welcomeTimeout = const Duration(seconds: 20),
    this.pairingWelcomeTimeout = const Duration(minutes: 3),
    this.pingInterval = const Duration(seconds: 25),
    this.pongTimeout = const Duration(seconds: 10),
    this.slowRetry = const Duration(seconds: 60),
    this.fastPingInterval = const Duration(seconds: 5),
    this.fastPongTimeout = const Duration(seconds: 5),
  });
  final Duration connectTimeout;
  final Duration handshakeTimeout;
  final Duration welcomeTimeout;
  final Duration pairingWelcomeTimeout;
  final Duration pingInterval;
  final Duration pongTimeout;
  final Duration slowRetry;

  /// While [Connection.fastKeepAlive] is on (a toy plays): ping this often, and give up on the
  /// link after this long without an answer, so a silent drop stops the toys within seconds.
  final Duration fastPingInterval;
  final Duration fastPongTimeout;
}

/// Where to connect: the server endpoints, TLS fingerprint (for self-signed certs), and auth.
class ConnectionTarget {
  const ConnectionTarget({
    Uint8List? desktopKey,
    required this.endpoints,
    this.bearerToken,
    this.pairCode,
    this.tlsFingerprint,
  }) : desktopKey = desktopKey ?? const <int>[];

  /// Legacy v1 Noise static public key (empty for v2 TLS + bearer token connections).
  final List<int> desktopKey;
  final List<String> endpoints;
  final String? bearerToken;
  final String? pairCode;
  final String? tlsFingerprint;

  bool get usesBearerAuth => (bearerToken != null && bearerToken!.isNotEmpty) || (pairCode != null && pairCode!.isNotEmpty) || desktopKey.isEmpty;
}

class NotOnlineException implements Exception {
  @override
  String toString() => 'NotOnlineException: not connected to the server';
}

class Connection {
  Connection({
    required this.transport,
    required this.identity,
    required this.target,
    required this.outbox,
    required this.persist,
    required this.hello,
    this.pairingPayload,
    this.timings = const ConnectionTimings(),
    this.onEndpoint,
    this.onAcked,
    this.onTokenIssued,
    Random? random,
    int Function()? now,
  })  : _random = random ?? Random(),
        _now = now ?? (() => DateTime.now().millisecondsSinceEpoch);

  final Transport transport;
  final NoiseKeyPair identity;
  final ConnectionTarget target;
  final Outbox outbox;

  /// Saves the outbox state. Awaited before a frame goes out (README rule 9).
  final Future<void> Function(OutboxState state) persist;

  /// Builds this connection's hello (seq 0; the outbox numbers it).
  final Future<HelloFrame> Function() hello;

  /// Noise message 1's payload when pairing (`{"pair": proof}`), else null.
  final Uint8List? pairingPayload;
  final ConnectionTimings timings;

  /// Called with the endpoint that completed a handshake.
  final void Function(String endpoint)? onEndpoint;

  /// Called after an ack removed frames from the outbox.
  final void Function()? onAcked;

  /// Called when `@rp/server` issues a persistent bearer token in `welcome` during v2 pairing.
  final void Function(String token)? onTokenIssued;

  final Random _random;
  final int Function() _now;

  bool get pairing => pairingPayload != null || (target.pairCode != null && target.pairCode!.isNotEmpty);

  final _phase = StreamController<ConnectionPhase>.broadcast(sync: true);
  final _frames = StreamController<Frame>.broadcast(sync: true);
  ConnectionPhase _current = ConnectionPhase.idle;
  ConnectionEnd? _end;
  bool _stopRequested = false;
  bool _running = false;
  Completer<void>? _wake;
  _Session? _session;

  /// The live socket's http(s) base ([TransportSocket.httpBase]); null while not connected.
  Uri? get httpBase => _session?.sock?.httpBase;
  Future<void> _persistChain = Future.value();
  String? _preferred;

  ConnectionPhase get phase => _current;

  /// The endpoint of the last completed handshake.
  String? get endpoint => _preferred;
  Stream<ConnectionPhase> get phases => _phase.stream;
  bool get online => _current == ConnectionPhase.online;

  /// Why it stopped, when it stopped on its own.
  ConnectionEnd? get end => _end;

  /// Why each endpoint failed on the last pass, newest pass only: `<endpoint>: <stage>: <error>`.
  /// Shown under "Couldn't reach the desktop" and written to the log.
  List<String> get lastFailures => List.unmodifiable(_failures);
  final List<String> _failures = [];

  /// Frames from the desktop, after dedupe. `welcome` included; ack, ping and pong are not.
  Stream<Frame> get frames => _frames.stream;

  void _set(ConnectionPhase p) {
    if (_current == p) return;
    _current = p;
    if (!_phase.isClosed) _phase.add(p);
  }

  /// Starts connecting, and keeps reconnecting until [stop] or a final end.
  void start() {
    if (_running) return;
    _running = true;
    _stopRequested = false;
    unawaited(_loop());
  }

  /// Reconnects now if waiting in backoff (the app came to the front, the network changed).
  void kick() => _wake?.complete();

  bool _fast = false;

  /// Check the link every few seconds instead of every 25 (`ConnectionTimings.fastPingInterval`).
  /// On while a toy plays: the toys stop when the link drops, so the drop must be noticed fast.
  bool get fastKeepAlive => _fast;
  set fastKeepAlive(bool on) {
    if (_fast == on) return;
    _fast = on;
    _session?.rearmPing();
  }

  /// Closes the connection. With [bye], tells the desktop first.
  Future<void> stop({ByeReason? bye}) async {
    _stopRequested = true;
    final s = _session;
    if (s != null && bye != null && online) {
      try {
        await s.transmit(outbox.send(ByeFrame(seq: 0, reason: bye)), outbox.state());
      } on Object {
        // Closing anyway.
      }
    }
    await s?.close(CloseCodes.normal);
    kick();
    if (!_running) _set(ConnectionPhase.stopped);
  }

  /// Sends a frame. Reliable frames are persisted and kept until acked, and go out now if online
  /// (else on the next connection). Other frames need a live connection: [NotOnlineException].
  Future<Frame> send(Frame frame) async {
    final reliable = frame.info.reliable;
    if (!reliable && !online) throw NotOnlineException();
    final out = outbox.send(frame);
    final snapshot = outbox.state();
    final s = _session;
    if (s != null && online) {
      await s.transmit(out, snapshot);
    } else {
      await _savePersist(snapshot);
    }
    return out;
  }

  Future<void> _savePersist(OutboxState state) {
    final next = _persistChain.then((_) => persist(state));
    _persistChain = next.catchError((_) {});
    return next;
  }

  List<String> _orderedEndpoints() {
    final eps = [...target.endpoints];
    final p = _preferred;
    if (p != null && eps.remove(p)) eps.insert(0, p);
    return eps;
  }

  Future<void> _loop() async {
    var attempt = 0;
    while (!_stopRequested) {
      final s = await _open();
      if (_stopRequested) {
        await s?.close(CloseCodes.normal);
        break;
      }
      if (s == null) {
        if (pairing) {
          _end = ConnectionEnd.unreachable;
          break;
        }
        await _sleep(backoffDelay(attempt++, random: _random));
        continue;
      }
      _session = s;
      final r = await s.run();
      _session = null;
      if (r.wasOnline) attempt = 0;
      if (_stopRequested) break;
      final c = classifyEnd(bye: r.bye, closeCode: r.closeCode, pairing: pairing && !r.wasOnline);
      if (c.action == EndAction.stop) {
        _end = c.end;
        break;
      }
      await _sleep(c.action == EndAction.retrySlow ? timings.slowRetry : backoffDelay(attempt++, random: _random));
    }
    _running = false;
    _set(ConnectionPhase.stopped);
    await _phase.close();
    await _frames.close();
  }

  Future<void> _sleep(Duration d) async {
    if (_stopRequested) return;
    _set(ConnectionPhase.backoff);
    final w = _wake = Completer<void>();
    final t = Timer(d, () {
      if (!w.isCompleted) w.complete();
    });
    await w.future;
    t.cancel();
    _wake = null;
  }

  /// Tries each endpoint in turn: socket, then the Noise handshake. Null when none worked.
  Future<_Session?> _open() async {
    _failures.clear();
    for (final ep in _orderedEndpoints()) {
      if (_stopRequested) return null;
      _set(ConnectionPhase.connecting);
      TransportSocket? sock;
      var stage = 'connect';
      try {
        final headers = target.bearerToken != null && target.bearerToken!.isNotEmpty
            ? {'Authorization': 'Bearer ${target.bearerToken!}'}
            : null;
        sock = await transport.connect(
          Uri.parse(ep),
          timeout: timings.connectTimeout,
          tlsFingerprint: target.tlsFingerprint,
          headers: headers,
        );
        final _Session s;
        if (target.usesBearerAuth) {
          s = _Session.tls(this, sock, StreamIterator(sock.messages));
        } else {
          stage = 'handshake';
          _set(ConnectionPhase.handshaking);
          s = await _handshake(sock).timeout(timings.handshakeTimeout);
        }
        _preferred = ep;
        onEndpoint?.call(ep);
        return s;
      } on Object catch (e) {
        final closed = sock?.closeCode;
        final why = '$ep: $stage: ${describeConnectError(e)}${closed != null ? ' (closed $closed)' : ''}';
        _failures.add(why);
        debugPrint('[companion] $why');
        unawaited(sock?.close(CloseCodes.normal));
        // A refused handshake still tells us why (4001/4002/4004): stop trying other endpoints.
        final code = sock?.closeCode;
        if (code != null && code >= 4000) return _Session.failed(this, code);
      }
    }
    return null;
  }

  Future<_Session> _handshake(TransportSocket sock) async {
    final hs = await HandshakeState.initiator(s: identity, rs: Uint8List.fromList(target.desktopKey));
    final it = StreamIterator(sock.messages);
    sock.send(await hs.writeMessage(pairingPayload ?? const <int>[]));
    if (!await it.moveNext()) throw NoiseException('closed during the handshake');
    await hs.readMessage(it.current);
    return _Session(this, sock, it, hs.split());
  }
}

class _RunResult {
  _RunResult({this.bye, this.closeCode, required this.wasOnline});
  final ByeReason? bye;
  final int? closeCode;
  final bool wasOnline;
}

/// One live socket after a completed handshake.
class _Session {
  _Session(this.c, this.sock, this.it, this.noise)
      : failedCode = null,
        tlsJsonMode = false;
  _Session.tls(this.c, this.sock, this.it)
      : noise = null,
        failedCode = null,
        tlsJsonMode = true;
  _Session.failed(this.c, int code)
      : sock = null,
        it = null,
        noise = null,
        failedCode = code,
        tlsJsonMode = false;

  final Connection c;
  final TransportSocket? sock;
  final StreamIterator<Uint8List>? it;
  final NoiseTransport? noise;
  final int? failedCode;
  final bool tlsJsonMode;

  Future<void> _tx = Future.value();
  ByeReason? _bye;
  bool _wasOnline = false;
  bool _closing = false;
  Timer? _ackTimer;
  Timer? _pingTimer;
  Timer? _pongTimer;
  Timer? _welcomeTimer;
  final _FrameAssembler _assembler = _FrameAssembler();

  /// Persists [state], then sends [frame] (plain UTF-8 JSON over TLS, or Noise-encrypted binary).
  Future<void> transmit(Frame frame, OutboxState state, {Map<String, Object?>? extraFields}) {
    final next = _tx.then((_) async {
      await c._savePersist(state);
      if (tlsJsonMode) {
        final String text;
        if (extraFields != null && extraFields.isNotEmpty) {
          final map = Map<String, Object?>.from(jsonDecode(frame.encode()) as Map);
          map.addAll(extraFields);
          text = jsonEncode(map);
        } else {
          text = frame.encode();
        }
        if (_closing) return;
        sock!.sendText(text);
        return;
      }
      final bytes = utf8.encode(frame.encode());
      if (bytes.length > maxFrameBytes) throw StateError('frame over $maxFrameBytes bytes');
      final sealed = await noise!.send.encrypt(bytes);
      if (_closing) return;
      sock!.send(sealed);
    });
    _tx = next.catchError((_) {});
    return next;
  }

  Future<void> close(int code) async {
    if (_closing) return;
    _closing = true;
    _cancelTimers();
    // Not awaited: the close completes when the reader sees it, and the reader may be the
    // caller (a frame handler closing on a bad welcome).
    unawaited(sock?.close(code));
  }

  void _cancelTimers() {
    _ackTimer?.cancel();
    _pingTimer?.cancel();
    _pongTimer?.cancel();
    _welcomeTimer?.cancel();
  }

  Future<_RunResult> run() async {
    if (failedCode != null) return _RunResult(closeCode: failedCode, wasOnline: false);
    c._set(ConnectionPhase.waitingWelcome);
    _welcomeTimer = Timer(c.pairing ? c.timings.pairingWelcomeTimeout : c.timings.welcomeTimeout,
        () => close(CloseCodes.normal));
    try {
      final h = await c.hello();
      final authExtra = tlsJsonMode
          ? <String, Object?>{
              if (c.target.bearerToken != null && c.target.bearerToken!.isNotEmpty) 'token': c.target.bearerToken,
              if (c.target.pairCode != null && c.target.pairCode!.isNotEmpty) 'pairCode': c.target.pairCode,
            }
          : null;
      await transmit(c.outbox.send(h), c.outbox.state(), extraFields: authExtra);
      while (await it!.moveNext()) {
        final Frame? decoded;
        final String text;
        try {
          if (tlsJsonMode) {
            text = utf8.decode(it!.current);
          } else {
            final plain = await noise!.receive.decrypt(it!.current);
            text = utf8.decode(plain);
          }
        } on Object {
          // The channel itself is broken (a frame that does not decrypt): end the session.
          await close(CloseCodes.protocolError);
          break;
        }
        try {
          final Object? parsedJson = jsonDecode(text);
          if (tlsJsonMode && parsedJson is Map && parsedJson['t'] == 'welcome' && parsedJson['token'] is String) {
            final issued = parsedJson['token'] as String;
            c.onTokenIssued?.call(issued);
            final cleaned = Map<String, Object?>.from(parsedJson)..remove('token');
            decoded = Frame.fromJson(cleaned);
          } else {
            final raw = Frame.fromJson(parsedJson);
            if (raw is ChunkFrame) {
              decoded = _assembler.push(raw);
            } else {
              decoded = raw;
            }
          }
          if (decoded != null && decoded.info.direction == FrameDirection.phoneToDesktop) {
            throw const FormatException('wrong direction');
          }
        } on Object catch (e) {
          // One frame this app cannot read (a newer server, a value outside the schema) is dropped,
          // not the session: closing would reconnect, get the same frame again, and loop.
          debugPrint('[companion] dropped a frame it cannot read: ${_describe(text, e)}');
          continue;
        }
        if (decoded != null) await _handle(decoded);
      }
    } on Object {
      // A socket error ends the session like a close.
    }
    _closing = true;
    _cancelTimers();
    await it!.cancel();
    return _RunResult(bye: _bye, closeCode: sock!.closeCode, wasOnline: _wasOnline);
  }

  /// The keep-alive speed changed: re-arm the next ping (a pong already awaited keeps its timer).
  void rearmPing() {
    if (_wasOnline && !_closing && !(_pongTimer?.isActive ?? false)) _armPing();
  }

  void _armPing() {
    _pingTimer?.cancel();
    final t = c.timings;
    _pingTimer = Timer(c._fast && t.fastPingInterval < t.pingInterval ? t.fastPingInterval : t.pingInterval, () async {
      try {
        await transmit(c.outbox.send(PingFrame(seq: 0, time: c._now())), c.outbox.state());
      } on Object {
        return;
      }
      _pongTimer?.cancel();
      _pongTimer = Timer(c._fast && t.fastPongTimeout < t.pongTimeout ? t.fastPongTimeout : t.pongTimeout, () => close(CloseCodes.normal));
    });
  }

  Future<void> _handle(Frame f) async {
    // Anything from the desktop proves the link is alive.
    _pongTimer?.cancel();
    if (_wasOnline) _armPing();
    final before = c.outbox.pendingCount;
    final deliver = c.outbox.receive(f);
    if (c.outbox.pendingCount != before) {
      unawaited(c._savePersist(c.outbox.state()));
      c.onAcked?.call();
    }
    if (f.info.reliable) {
      if (!deliver) unawaited(c._savePersist(c.outbox.state()));
      _scheduleAck();
    }
    if (!deliver) return;
    switch (f) {
      case WelcomeFrame():
        if (f.protocol != protocolVersion) {
          _bye = ByeReason.unsupportedVersion;
          await close(CloseCodes.unsupportedVersion);
          return;
        }
        _welcomeTimer?.cancel();
        _wasOnline = true;
        c._set(ConnectionPhase.online);
        for (final r in c.outbox.replay()) {
          unawaited(transmit(r, c.outbox.state()).catchError((_) {}));
        }
        _armPing();
        c._frames.add(f);
      case PingFrame():
        unawaited(transmit(c.outbox.send(PongFrame(seq: 0, time: f.time)), c.outbox.state()).catchError((_) {}));
      case PongFrame():
      case AckFrame():
        break;
      case ByeFrame():
        _bye = f.reason;
        c._frames.add(f);
      default:
        if (_wasOnline) c._frames.add(f);
    }
  }

  void _scheduleAck() {
    if (_ackTimer?.isActive ?? false) return;
    _ackTimer = Timer(ackDelay, () {
      if (!c.outbox.needsAck || _closing) return;
      unawaited(transmit(c.outbox.ackFrame(), c.outbox.state()).catchError((_) {}));
    });
  }
}

/// Reassembles incoming [ChunkFrame] slices into a complete inner [Frame].
class _FrameAssembler {
  static const int _maxBytes = 16 * 1024 * 1024;
  static const int _maxInFlight = 8;

  final Map<String, _InFlightChunk> _inFlight = {};

  Frame? push(ChunkFrame chunk) {
    if (chunk.index < 0 || chunk.index >= chunk.total || chunk.total < 1) {
      throw const FormatException('invalid chunk index or total');
    }
    var entry = _inFlight[chunk.id];
    if (entry == null) {
      if (_inFlight.length >= _maxInFlight) {
        _inFlight.remove(_inFlight.keys.first);
      }
      entry = _InFlightChunk(chunk.total);
      _inFlight[chunk.id] = entry;
    } else if (entry.total != chunk.total) {
      _inFlight.remove(chunk.id);
      throw const FormatException('mismatched chunk total');
    }
    final bytes = base64Decode(chunk.data);
    if (entry.parts[chunk.index] == null) {
      entry.receivedCount += 1;
      entry.totalBytes += bytes.length;
      if (entry.totalBytes > _maxBytes) {
        _inFlight.remove(chunk.id);
        throw const FormatException('chunked frame exceeds max assembled size');
      }
      entry.parts[chunk.index] = bytes;
    }
    if (entry.receivedCount < entry.total) return null;
    _inFlight.remove(chunk.id);
    final builder = BytesBuilder(copy: false);
    for (final part in entry.parts) {
      if (part == null) throw const FormatException('missing chunk part');
      builder.add(part);
    }
    final inner = Frame.decode(utf8.decode(builder.toBytes()));
    if (inner is ChunkFrame) throw const FormatException('nested chunk frame');
    return inner;
  }
}

class _InFlightChunk {
  _InFlightChunk(this.total) : parts = List<Uint8List?>.filled(total, null);
  final int total;
  final List<Uint8List?> parts;
  int receivedCount = 0;
  int totalBytes = 0;
}

/// Pure: a short, readable reason for a failed connect or handshake (what kind of failure, then
/// the platform's words), for the pairing screen and the log.
String describeConnectError(Object e) {
  final text = e.toString().replaceAll(RegExp(r'\s+'), ' ').trim();
  final lower = text.toLowerCase();
  String kind;
  if (e is TimeoutException || lower.contains('timed out') || lower.contains('timeout')) {
    kind = 'timed out';
  } else if (lower.contains('failed host lookup') || lower.contains('no address associated') || lower.contains('nodename nor servname')) {
    kind = 'name not found (DNS)';
  } else if (lower.contains('handshakeexception') || lower.contains('certificate') || lower.contains('tls')) {
    kind = 'secure connection failed (TLS)';
  } else if (lower.contains('connection refused')) {
    kind = 'refused';
  } else if (lower.contains('network is unreachable') || lower.contains('no route to host')) {
    kind = 'no route';
  } else if (lower.contains('was not upgraded to websocket') || lower.contains('websocketexception')) {
    kind = 'not a WebSocket answer';
  } else {
    kind = 'failed';
  }
  final detail = text.length > 160 ? '${text.substring(0, 157)}…' : text;
  return '$kind — $detail';
}

/// A dropped frame for the log: its type and why, never its contents.
String _describe(String text, Object e) {
  final type = RegExp(r'"t"\s*:\s*"([^"]{1,40})"').firstMatch(text)?.group(1) ?? '?';
  final why = e.toString();
  return '$type (${why.length > 200 ? '${why.substring(0, 200)}…' : why})';
}
