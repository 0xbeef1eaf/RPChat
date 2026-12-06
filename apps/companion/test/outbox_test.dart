// The README's "Frame lifecycle" rules, one by one, against the Dart outbox.
import 'dart:convert';

import 'package:companion/src/protocol/outbox.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

SendFrame send(String id) => SendFrame(seq: 0, sessionId: 's-1', clientMessageId: id, text: 'hi');
EventFrame event(String id, {int seq = 0}) =>
    EventFrame(seq: seq, id: id, data: const SafeStopEventData(source: SafeStopSource.app), at: 1);
PingFrame ping() => const PingFrame(seq: 0, time: 1);

void main() {
  test('rule 1: every frame gets the next seq, reliable or not', () {
    final o = Outbox();
    expect(o.send(ping()).seq, 1);
    expect(o.send(send('a')).seq, 2);
    expect(o.send(ping()).seq, 3);
    expect(o.ackFrame().seq, 4);
    expect(o.nextSeq, 5);
  });

  test('rule 1: the counter survives a restart through the persisted state', () {
    final o = Outbox()..send(ping())..send(send('a'));
    final restored = Outbox(state: OutboxState.fromJson(jsonDecode(jsonEncode(o.state().toJson()))));
    expect(restored.send(ping()).seq, 3);
    expect(restored.pendingCount, 1);
  });

  test('rules 2 and 3: reliable frames are kept, others are not', () {
    final o = Outbox()
      ..send(ping())
      ..send(send('a'))
      ..send(event('e1'))
      ..send(const PresenceFrame(seq: 0, foreground: true, chatVisible: null, screenOn: true));
    expect(o.pendingCount, 2);
    expect(o.pending.map((f) => f.t), ['send', 'event']);
  });

  test('rule 4: ack is the highest reliable seq received, omitted while 0', () {
    final o = Outbox();
    expect(o.send(ping()).ack, isNull);
    expect(o.receive(event('x', seq: 7)), isTrue);
    expect(o.needsAck, isTrue);
    expect(o.send(ping()).ack, 7);
    expect(o.needsAck, isFalse);
    // Ephemeral frames from the peer do not move it.
    o.receive(const PongFrame(seq: 9, time: 1));
    expect(o.send(ping()).ack, 7);
  });

  test('rule 4: ackFrame carries the ack and clears needsAck', () {
    final o = Outbox()..receive(event('x', seq: 3));
    final a = o.ackFrame();
    expect(a.ack, 3);
    expect(o.needsAck, isFalse);
  });

  test('rule 5: an ack drops every pending frame at or below it', () {
    final o = Outbox();
    o.send(send('a')); // 1
    o.send(ping()); // 2
    o.send(send('b')); // 3
    o.send(send('c')); // 4
    o.receive(const AckFrame(seq: 1, ack: 3));
    expect(o.pending.map((f) => (f as SendFrame).clientMessageId), ['c']);
    o.acked(10);
    expect(o.pendingCount, 0);
  });

  test('rule 5: an ack on any frame counts', () {
    final o = Outbox()..send(send('a'));
    o.receive(const WelcomeFrame(seq: 1, ack: 1, name: 'D', protocol: 1, characters: [], serverTime: 0));
    expect(o.pendingCount, 0);
  });

  test('rule 6: replay sends pending frames in order, original seq, fresh ack', () {
    final o = Outbox();
    o.send(send('a')); // 1
    o.send(ping()); // 2
    o.send(event('e1')); // 3
    o.receive(event('peer', seq: 12));
    final r = o.replay();
    expect(r.map((f) => f.seq), [1, 3]);
    expect(r.every((f) => f.ack == 12), isTrue);
    expect(o.needsAck, isFalse);
  });

  test('rule 7: a reliable frame at or below the last received seq is a repeat', () {
    final o = Outbox();
    expect(o.receive(event('a', seq: 5)), isTrue);
    expect(o.receive(event('b', seq: 5)), isFalse);
    expect(o.receive(event('c', seq: 4)), isFalse);
    expect(o.receive(event('d', seq: 6)), isTrue);
    expect(o.lastReceived, 6);
  });

  test('rule 7: only reliable frames count for dedupe', () {
    final o = Outbox()..receive(event('a', seq: 5));
    expect(o.receive(const PingFrame(seq: 2, time: 1)), isTrue);
    expect(o.lastReceived, 5);
  });

  test('rule 8: an event id seen before is not delivered, even under a new seq', () {
    final o = Outbox();
    expect(o.receive(event('same', seq: 1)), isTrue);
    expect(o.receive(event('same', seq: 2)), isFalse);
    expect(o.lastReceived, 2, reason: 'still acked');
  });

  test('rule 8: at least the last 4096 event ids are remembered', () {
    final o = Outbox();
    for (var i = 1; i <= 4097; i++) {
      o.receive(event('e$i', seq: i));
    }
    expect(o.state().recentEventIds.length, 4096);
    expect(o.receive(event('e2', seq: 5000)), isFalse);
    expect(o.receive(event('e1', seq: 5001)), isTrue, reason: 'the oldest id fell out');
  });

  test('rule 9: the persisted state round-trips everything', () {
    final o = Outbox()
      ..send(send('a'))
      ..send(event('e1'))
      ..receive(event('peer', seq: 4));
    final s = OutboxState.fromJson(jsonDecode(jsonEncode(o.state().toJson())));
    expect(s.nextSeq, 3);
    expect(s.lastReceived, 4);
    expect(s.pending.map((f) => f.encode()), o.pending.map((f) => f.encode()));
    expect(s.recentEventIds, ['peer']);
  });

  test('a full outbox refuses more reliable frames but still sends others', () {
    final o = Outbox(maxPending: 2)..send(send('a'))..send(send('b'));
    expect(() => o.send(send('c')), throwsA(isA<OutboxFullException>()));
    expect(o.send(ping()).seq, 3);
  });

  test('bad persisted state is rejected', () {
    expect(() => OutboxState.fromJson({'nextSeq': 0, 'lastReceived': 0}), throwsFormatException);
    expect(() => OutboxState.fromJson('x'), throwsFormatException);
  });
}
