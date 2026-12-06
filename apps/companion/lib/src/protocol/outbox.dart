/// Reliable delivery to the desktop. The Dart mirror of
/// `packages/companion-protocol/src/outbox.ts`; the README's "Frame lifecycle" rules:
///
/// 1. Every frame gets the next seq (1, 2, 3, …), across reconnects and restarts.
/// 2. Reliable frames (`send`, `event`) stay here until the peer acks a seq at or above theirs.
/// 3. Other frames are sent once and forgotten.
/// 4. `ack` on any outgoing frame is the highest reliable seq received.
/// 5. Receiving an ack drops every pending frame at or below it.
/// 6. On reconnect the pending frames go out again, in order, with their original seq.
/// 7. A reliable frame at or below the highest reliable seq received is a repeat: acked, not
///    delivered.
/// 8. An event whose id was seen before is not delivered either (last 4096 ids).
/// 9. The state is persisted before anything is sent (see [OutboxStore]).
library;

import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

class OutboxState {
  const OutboxState({this.nextSeq = 1, this.lastReceived = 0, this.pending = const [], this.recentEventIds = const []});

  /// The seq the next frame gets.
  final int nextSeq;

  /// The highest reliable seq received from the peer.
  final int lastReceived;

  /// Reliable frames not acked yet, in seq order.
  final List<Frame> pending;

  /// Recently seen event ids, oldest first.
  final List<String> recentEventIds;

  Map<String, Object?> toJson() => {
        'nextSeq': nextSeq,
        'lastReceived': lastReceived,
        'pending': [for (final f in pending) f.toJson()],
        'recentEventIds': recentEventIds,
      };

  /// Reads persisted state. Pending frames are checked against the schema again.
  factory OutboxState.fromJson(Object? json) {
    if (json is! Map) throw const FormatException('outbox state must be an object');
    final next = json['nextSeq'];
    final last = json['lastReceived'];
    if (next is! int || next < 1 || last is! int || last < 0) throw const FormatException('bad outbox counters');
    final pending = (json['pending'] as List? ?? const []).map(Frame.fromJson).toList();
    final ids = (json['recentEventIds'] as List? ?? const []).cast<String>().toList();
    return OutboxState(nextSeq: next, lastReceived: last, pending: pending, recentEventIds: ids);
  }
}

class OutboxFullException implements Exception {
  OutboxFullException(this.message);
  final String message;
  @override
  String toString() => 'OutboxFullException: $message';
}

class Outbox {
  Outbox({OutboxState state = const OutboxState(), this.maxPending = 10000, this.eventIdMemory = 4096})
      : _nextSeq = state.nextSeq,
        _lastReceived = state.lastReceived,
        _pending = [...state.pending],
        _eventIds = [...state.recentEventIds],
        _eventIdSet = {...state.recentEventIds};

  /// The most unacked reliable frames kept. Beyond it [send] throws.
  final int maxPending;

  /// How many event ids to remember for deduplication.
  final int eventIdMemory;

  int _nextSeq;
  int _lastReceived;
  int _lastAckSent = 0;
  final List<Frame> _pending;
  final List<String> _eventIds;
  final Set<String> _eventIdSet;

  /// The highest reliable seq received: the value of `ack` on outgoing frames.
  int get lastReceived => _lastReceived;

  /// The seq the next frame gets.
  int get nextSeq => _nextSeq;

  /// True when reliable frames came in that the peer has not been told about.
  bool get needsAck => _lastReceived > _lastAckSent;

  /// Reliable frames waiting for an ack.
  int get pendingCount => _pending.length;

  /// Reliable frames waiting for an ack, oldest first.
  List<Frame> get pending => List.unmodifiable(_pending);

  int? _header() {
    if (_lastReceived == 0) return null;
    _lastAckSent = _lastReceived;
    return _lastReceived;
  }

  /// Gives a frame its seq and ack, keeps it if reliable, and returns it for sending. The
  /// incoming seq and ack are ignored (build frames with `seq: 0`).
  Frame send(Frame frame) {
    final reliable = frame.info.reliable;
    if (reliable && _pending.length >= maxPending) {
      throw OutboxFullException('outbox full ($maxPending unacked frames)');
    }
    final out = frame.withHeader(seq: _nextSeq++, ack: _header());
    if (reliable) _pending.add(out);
    return out;
  }

  /// An explicit ack frame, for when nothing else is going out.
  AckFrame ackFrame() {
    _lastAckSent = _lastReceived;
    return AckFrame(seq: _nextSeq++, ack: _lastReceived);
  }

  /// The peer acked everything up to [upTo].
  void acked(int upTo) {
    while (_pending.isNotEmpty && _pending.first.seq <= upTo) {
      _pending.removeAt(0);
    }
  }

  /// The unacked reliable frames to send again after hello/welcome: original seq, fresh ack.
  List<Frame> replay() {
    final h = _header();
    return [for (final f in _pending) f.withHeader(seq: f.seq, ack: h)];
  }

  /// Applies an incoming frame's ack and decides whether to deliver it. False for a repeat (by
  /// seq, or by event id).
  bool receive(Frame frame) {
    final ack = frame.ack;
    if (ack != null) acked(ack);
    if (!frame.info.reliable) return true;
    if (frame.seq <= _lastReceived) return false;
    _lastReceived = frame.seq;
    if (frame is EventFrame) return _rememberEvent(frame.id);
    return true;
  }

  bool _rememberEvent(String id) {
    if (_eventIdSet.contains(id)) return false;
    _eventIds.add(id);
    _eventIdSet.add(id);
    while (_eventIds.length > eventIdMemory) {
      _eventIdSet.remove(_eventIds.removeAt(0));
    }
    return true;
  }

  /// What to persist. Restore with `Outbox(state: ...)`.
  OutboxState state() => OutboxState(
        nextSeq: _nextSeq,
        lastReceived: _lastReceived,
        pending: [..._pending],
        recentEventIds: [..._eventIds],
      );
}
