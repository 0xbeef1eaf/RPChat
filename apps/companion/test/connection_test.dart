// The connection state machine against an in-memory desktop running the real Noise responder.

import 'dart:async';

import 'package:companion/src/protocol/connection.dart';
import 'package:companion/src/protocol/outbox.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fake_desktop.dart';

const fast = ConnectionTimings(
  connectTimeout: Duration(seconds: 2),
  handshakeTimeout: Duration(seconds: 2),
  welcomeTimeout: Duration(seconds: 2),
  pairingWelcomeTimeout: Duration(seconds: 2),
  pingInterval: Duration(milliseconds: 200),
  pongTimeout: Duration(milliseconds: 200),
  slowRetry: Duration(milliseconds: 100),
);

class Rig {
  Rig(this.desktop, this.phone, {this.pairingPayload, List<String>? endpoints, Outbox? outbox, this.timings = fast})
      : transport = FakeTransport(desktop),
        outbox = outbox ?? Outbox(),
        endpoints = endpoints ?? ['ws://desk:47841'];

  final FakeDesktop desktop;
  final NoiseKeyPair phone;
  final FakeTransport transport;
  final Outbox outbox;
  final List<String> endpoints;
  final dynamic pairingPayload;
  final ConnectionTimings timings;
  final List<OutboxState> saved = [];
  late final Connection conn = Connection(
    transport: transport,
    identity: phone,
    target: ConnectionTarget(desktopKey: desktop.key.publicKey, endpoints: endpoints),
    outbox: outbox,
    persist: (s) async => saved.add(s),
    hello: () async => const HelloFrame(
        seq: 0, deviceId: 'dev-1', name: 'Pixel', platform: Platform.android, appVersion: '0.1.0', protocol: 1, abilities: ['notifications']),
    pairingPayload: pairingPayload,
    timings: timings,
  );

  static Future<Rig> paired({List<String>? endpoints, Outbox? outbox, ConnectionTimings timings = fast}) async {
    final d = await FakeDesktop.create(reachable: {...?endpoints, 'ws://desk:47841'});
    final phone = await NoiseKeyPair.generate();
    d.paired.add(toBase64Url(phone.publicKey));
    return Rig(d, phone, endpoints: endpoints, outbox: outbox, timings: timings);
  }

  Future<void> online() => conn.phases.firstWhere((p) => p == ConnectionPhase.online).timeout(const Duration(seconds: 5));
  Future<void> stopped() => conn.phases.firstWhere((p) => p == ConnectionPhase.stopped).timeout(const Duration(seconds: 5));
}

void main() {
  test('connects: handshake, hello, welcome, online', () async {
    final r = await Rig.paired();
    final hello = r.desktop.next<HelloFrame>();
    final welcome = r.conn.frames.firstWhere((f) => f is WelcomeFrame);
    r.conn.start();
    expect((await hello).seq, 1);
    await welcome;
    expect(r.conn.online, isTrue);
    expect(r.saved, isNotEmpty, reason: 'the state is saved before hello goes out');
    await r.conn.stop();
  });

  test('tries endpoints in order and remembers the one that worked', () async {
    final r = await Rig.paired(endpoints: ['ws://down:1', 'ws://desk:47841']);
    r.desktop.reachable = {'ws://desk:47841'};
    r.conn.start();
    await r.online();
    expect(r.transport.attempts.map((u) => u.toString()), ['ws://down:1', 'ws://desk:47841']);
    expect(r.conn.endpoint, 'ws://desk:47841');
    await r.conn.stop();
  });

  test('a reliable frame sent offline is replayed after welcome with its original seq', () async {
    final r = await Rig.paired();
    final queued = await r.conn.send(const EventFrame(seq: 0, id: 'ev-1', data: SafeStopEventData(source: SafeStopSource.tile), at: 5));
    expect(queued.seq, 1);
    expect(r.saved.last.pending, hasLength(1), reason: 'persisted before anything is sent');
    final ev = r.desktop.next<EventFrame>();
    r.conn.start();
    final got = await ev;
    expect(got.seq, 1);
    expect(got.id, 'ev-1');
    // hello came after it, with a higher seq; the desktop still delivers the replay (rule 7).
    expect(r.desktop.received.whereType<HelloFrame>().single.seq, 2);
    await r.conn.stop();
  });

  test('ephemeral frames need a live connection', () async {
    final r = await Rig.paired();
    expect(() => r.conn.send(const PingFrame(seq: 0, time: 1)), throwsA(isA<NotOnlineException>()));
  });

  test('an ack from the desktop empties the outbox', () async {
    final r = await Rig.paired();
    r.conn.start();
    await r.online();
    final sent = r.desktop.next<SendFrame>();
    await r.conn.send(const SendFrame(seq: 0, sessionId: 's', clientMessageId: 'c1', text: 'hi'));
    await sent;
    expect(r.outbox.pendingCount, 1);
    await r.desktop.ack();
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(r.outbox.pendingCount, 0);
    expect(r.saved.last.pending, isEmpty);
    await r.conn.stop();
  });

  test('answers ping with pong, and pings the desktop itself', () async {
    final r = await Rig.paired();
    r.conn.start();
    await r.online();
    final pong = r.desktop.next<PongFrame>();
    await r.desktop.sendLive(const PingFrame(seq: 0, time: 42));
    expect((await pong).time, 42);
    final ping = await r.desktop.next<PingFrame>();
    expect(ping.time, greaterThan(0));
    await r.conn.stop();
  });

  test('no pong: drops the socket and reconnects', () async {
    final r = await Rig.paired();
    r.desktop.autoPong = false;
    r.conn.start();
    await r.online();
    final first = r.desktop.live;
    await r.conn.phases.firstWhere((p) => p == ConnectionPhase.backoff).timeout(const Duration(seconds: 3));
    await r.online();
    expect(r.desktop.live, isNot(same(first)));
    await r.conn.stop();
  });

  test('fast keep-alive (a toy plays): a silent desktop is given up on within seconds, not minutes', () async {
    const slow = ConnectionTimings(
      connectTimeout: Duration(seconds: 2),
      handshakeTimeout: Duration(seconds: 2),
      welcomeTimeout: Duration(seconds: 2),
      pairingWelcomeTimeout: Duration(seconds: 2),
      pingInterval: Duration(seconds: 30),
      pongTimeout: Duration(seconds: 30),
      slowRetry: Duration(milliseconds: 100),
      fastPingInterval: Duration(milliseconds: 100),
      fastPongTimeout: Duration(milliseconds: 100),
    );
    final r = await Rig.paired(timings: slow);
    r.desktop.autoPong = false;
    r.conn.start();
    await r.online();
    final gone = r.conn.phases.firstWhere((p) => p == ConnectionPhase.backoff);
    // The normal pace would take a minute; the fast one notices in well under a second.
    await expectLater(gone.timeout(const Duration(milliseconds: 300)), throwsA(isA<TimeoutException>()));
    r.conn.fastKeepAlive = true;
    await r.conn.phases.firstWhere((p) => p == ConnectionPhase.backoff).timeout(const Duration(seconds: 2));
    await r.conn.stop();
  });

  test('reconnects after the desktop drops the socket, and replays what was unacked', () async {
    final r = await Rig.paired();
    r.conn.start();
    await r.online();
    final sent = r.desktop.next<SendFrame>();
    await r.conn.send(const SendFrame(seq: 0, sessionId: 's', clientMessageId: 'c1', text: 'hi'));
    final original = await sent;
    // The desktop goes away before acking; the phone must resend on the next connection.
    r.desktop.lastReliable = 0;
    final replay = r.desktop.next<SendFrame>(timeout: const Duration(seconds: 6));
    r.desktop.live!.closeFromDesktop(1001);
    final again = await replay;
    expect(again.seq, original.seq);
    expect(again.clientMessageId, 'c1');
    await r.conn.stop();
  });

  test('a frame it cannot read is dropped, not the session (no reconnect loop)', () async {
    final r = await Rig.paired();
    r.conn.start();
    await r.online();
    final phases = <ConnectionPhase>[];
    final sub = r.conn.phases.listen(phases.add);
    // What a server sent for an attachment id with `%2F` before wire ids: outside the id pattern.
    await r.desktop.sendRawJsonLive({
      't': 'blob.chunk',
      'id': 'home:p%2Fluna/images/a.png',
      'offset': 0,
      'total': 1,
      'data': 'AA==',
      'last': true,
    });
    // The session goes on: the next frame still arrives on the same connection.
    final typing = r.conn.frames.firstWhere((f) => f is TypingFrame).timeout(const Duration(seconds: 2));
    await r.desktop.sendLive(const TypingFrame(seq: 0, sessionId: 's', typing: true));
    await typing;
    expect(phases, isNot(contains(ConnectionPhase.backoff)));
    expect(r.conn.online, isTrue);
    await sub.cancel();
    await r.conn.stop();
  });

  test('bye revoked stops for good', () async {
    final r = await Rig.paired();
    r.conn.start();
    await r.online();
    final done = r.stopped();
    await r.desktop.sendLive(const ByeFrame(seq: 0, reason: ByeReason.revoked));
    r.desktop.live!.closeFromDesktop(CloseCodes.normal);
    await done;
    expect(r.conn.end, ConnectionEnd.revoked);
  });

  test('close 4004 at the handshake stops as revoked', () async {
    final r = await Rig.paired();
    r.desktop.paired.clear(); // and no proof: the fake closes 4001
    r.conn.start();
    await r.stopped();
    expect(r.conn.end, ConnectionEnd.unknownDevice);
  });

  test('a welcome with another protocol version stops', () async {
    final r = await Rig.paired();
    r.desktop.autoWelcome = false;
    final hello = r.desktop.next<HelloFrame>();
    r.conn.start();
    await hello;
    final done = r.stopped();
    await r.desktop.sendLive(const WelcomeFrame(seq: 0, name: 'D', protocol: 99, characters: [], serverTime: 0));
    await done;
    expect(r.conn.end, ConnectionEnd.unsupportedVersion);
  });

  group('pairing', () {
    late FakeDesktop d;
    late NoiseKeyPair phone;
    const code = 'OqRvhtcBKUhZ8mvKvtnGXQ';

    setUp(() async {
      d = await FakeDesktop.create();
      phone = await NoiseKeyPair.generate();
      d.code = code;
      d.autoWelcome = false;
    });

    Future<Rig> rig(String c) async =>
        Rig(d, phone, pairingPayload: encodePairingPayload(await pairingProof(c, phone.publicKey, d.key.publicKey)));

    test('the proof travels in message 1; welcome after the user says yes', () async {
      final r = await rig(code);
      final hello = d.next<HelloFrame>();
      r.conn.start();
      await hello;
      expect(readPairingPayload(d.lastPairingPayload!), isNotNull);
      expect(r.conn.phase, ConnectionPhase.waitingWelcome);
      d.accept(d.live!);
      await r.online();
      expect(d.paired, contains(toBase64Url(phone.publicKey)));
      await r.conn.stop();
    });

    test('a wrong code is refused with 4002', () async {
      final r = await rig('9_tOE81kEqYQ6FC6FOWzZg');
      r.conn.start();
      await r.stopped();
      expect(r.conn.end, ConnectionEnd.badPairing);
    });

    test('bye rejected ends pairing', () async {
      final r = await rig(code);
      final hello = d.next<HelloFrame>();
      r.conn.start();
      await hello;
      final done = r.stopped();
      await d.sendLive(const ByeFrame(seq: 0, reason: ByeReason.rejected));
      d.live!.closeFromDesktop(CloseCodes.normal);
      await done;
      expect(r.conn.end, ConnectionEnd.rejected);
    });

    test('an unreachable desktop ends pairing instead of retrying', () async {
      d.up = false;
      final r = await rig(code);
      r.conn.start();
      await r.stopped();
      expect(r.conn.end, ConnectionEnd.unreachable);
    });
  });

  group('classifyEnd', () {
    test('retries ordinary drops, slowly after replaced', () {
      expect(classifyEnd(closeCode: 1006, pairing: false).action, EndAction.retry);
      expect(classifyEnd(bye: ByeReason.shutdown, pairing: false).action, EndAction.retry);
      expect(classifyEnd(bye: ByeReason.idle, pairing: false).action, EndAction.retry);
      expect(classifyEnd(closeCode: CloseCodes.protocolError, pairing: false).action, EndAction.retry);
      expect(classifyEnd(bye: ByeReason.replaced, pairing: false).action, EndAction.retrySlow);
    });

    test('stops for revoked, rejected, bad pairing, version', () {
      expect(classifyEnd(closeCode: CloseCodes.revoked, pairing: false).end, ConnectionEnd.revoked);
      expect(classifyEnd(bye: ByeReason.revoked, pairing: false).end, ConnectionEnd.revoked);
      expect(classifyEnd(bye: ByeReason.rejected, pairing: true).end, ConnectionEnd.rejected);
      expect(classifyEnd(closeCode: CloseCodes.badPairing, pairing: true).end, ConnectionEnd.badPairing);
      expect(classifyEnd(closeCode: CloseCodes.unknownDevice, pairing: true).end, ConnectionEnd.badPairing);
      expect(classifyEnd(closeCode: CloseCodes.unknownDevice, pairing: false).end, ConnectionEnd.unknownDevice);
      expect(classifyEnd(closeCode: CloseCodes.unsupportedVersion, pairing: false).end, ConnectionEnd.unsupportedVersion);
      expect(classifyEnd(closeCode: 1006, pairing: true).end, ConnectionEnd.unreachable);
    });
  });

  test('backoff doubles up to a minute, with jitter', () {
    final ds = [for (var i = 0; i < 10; i++) backoffDelay(i).inMilliseconds];
    expect(ds[0], inInclusiveRange(800, 1200));
    expect(ds[3], inInclusiveRange(6400, 9600));
    expect(ds[9], inInclusiveRange(48000, 72000));
  });

  group('describeConnectError', () {
    test('names the kind of failure, then the platform words', () {
      expect(describeConnectError(TimeoutException('x')), startsWith('timed out'));
      expect(describeConnectError(Exception('SocketException: Failed host lookup: rp.example')), startsWith('name not found (DNS)'));
      expect(describeConnectError(Exception('HandshakeException: CERTIFICATE_VERIFY_FAILED')), startsWith('secure connection failed (TLS)'));
      expect(describeConnectError(Exception('Connection refused')), startsWith('refused'));
      expect(describeConnectError(Exception('NoiseException: closed during the handshake')), startsWith('failed'));
      expect(describeConnectError(Exception('x' * 400)).length, lessThan(200));
    });
  });
}
