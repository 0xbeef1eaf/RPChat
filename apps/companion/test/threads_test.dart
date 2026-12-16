// Character threads (sdk.chat.threads) on the phone: listed under their main session, synced,
// archived, deleted.
import 'package:companion/src/chat/chat_model.dart';
import 'package:companion/src/store/store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rpchat_companion_protocol/rpchat_companion_protocol.dart';

import 'support/fakes.dart';

SyncBatchFrame batch({List<Session> sessions = const [], List<Message> messages = const [], List<String>? removedSessionIds}) =>
    SyncBatchFrame(seq: 1, requestId: null, sessions: sessions, messages: messages, removedSessionIds: removedSessionIds, cursor: 'c', more: false);

void main() {
  test('threads hang under their main session, not beside it', () async {
    final chat = ChatModel(MemoryDocStore());
    await chat.applyBatch(batch(sessions: const [session1, thread1]));
    expect(chat.sessionsOf('p/luna').map((s) => s.id), ['s-1']);
    expect(chat.threadsOf('s-1').map((s) => s.id), ['s-t1']);
    expect(chat.threadsOf('s-1').single.thread!.icon, '🎯');
  });

  test('an archived thread leaves the list; a removed one goes with its messages', () async {
    final docs = MemoryDocStore();
    final chat = ChatModel(docs);
    await chat.applyBatch(batch(sessions: const [session1, thread1], messages: [msg('t-m1', session: 's-t1')]));
    expect(chat.messages('s-t1'), hasLength(1));

    const archived = Session(
      id: 's-t1', characterRef: 'p/luna', title: 'Practice', createdAt: '2026-12-06T09:30:00Z', updatedAt: '2026-12-06T09:50:00Z', messageCount: 1,
      parentId: 's-1', thread: SessionThread(id: 'practice', title: 'Practice', archived: true),
    );
    await chat.applyBatch(batch(sessions: const [archived]));
    expect(chat.threadsOf('s-1'), isEmpty);
    expect(chat.threadsOf('s-1', archived: true), hasLength(1));

    await chat.applyBatch(batch(removedSessionIds: const ['s-t1']));
    expect(chat.session('s-t1'), isNull);
    expect(chat.messages('s-t1'), isEmpty);
    // Gone after a restart too.
    final reloaded = ChatModel(docs);
    await reloaded.load();
    expect(reloaded.session('s-t1'), isNull);
    expect(reloaded.session('s-1'), isNotNull);
  });

  test('a lock pushed to an open thread makes it read only and marks a send waiting in it as refused', () async {
    final docs = MemoryDocStore();
    final chat = ChatModel(docs);
    await chat.applyBatch(batch(sessions: const [session1, thread1]));
    expect(chat.readOnly('s-t1'), isFalse);
    await chat.addPending(PendingSend(clientMessageId: 'cm-1', sessionId: 's-t1', text: 'hi', createdAt: 1));
    await chat.addPending(PendingSend(clientMessageId: 'cm-2', sessionId: 's-1', text: 'main', createdAt: 2));

    const locked = Session(
      id: 's-t1', characterRef: 'p/luna', title: 'Practice', createdAt: '2026-12-06T09:30:00Z', updatedAt: '2026-12-06T09:50:00Z', messageCount: 1,
      parentId: 's-1', thread: SessionThread(id: 'practice', title: 'Practice', locked: true),
    );
    await chat.applyBatch(batch(sessions: const [locked]));
    expect(chat.readOnly('s-t1'), isTrue);
    expect(chat.pending('s-t1').single.refused, readOnlyRefusal);
    expect(chat.pending('s-1').single.refused, isNull);
    // Kept across a restart, until the user taps it away.
    final reloaded = ChatModel(docs);
    await reloaded.load();
    expect(reloaded.pending('s-t1').single.refused, readOnlyRefusal);

    // An opening for an answer: writable again.
    final until = DateTime.now().add(const Duration(minutes: 10)).toUtc().toIso8601String();
    final open = Session(
      id: 's-t1', characterRef: 'p/luna', title: 'Practice', createdAt: '2026-12-06T09:30:00Z', updatedAt: '2026-12-06T09:55:00Z', messageCount: 1,
      parentId: 's-1', thread: SessionThread(id: 'practice', title: 'Practice', locked: true, openUntil: until, openReplies: 1, openQuestion: 'how was it?'),
    );
    await chat.applyBatch(batch(sessions: [open]));
    expect(chat.readOnly('s-t1'), isFalse);
  });
}
