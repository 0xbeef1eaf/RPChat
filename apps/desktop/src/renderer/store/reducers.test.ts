import { describe, expect, it } from 'vitest';
import type { ActionRecord, ChatMessage, ModelExchange, PermissionRequest, Session } from '@rp/shared';
import {
  MAX_EXCHANGES,
  applyChatEvent,
  clearExchanges,
  clearUnread,
  dequeuePermissionRequest,
  enqueuePermissionRequest,
  pushToast,
  removeSession,
  setMessages,
  setQueued,
  setSessions,
  upsertSession,
} from './reducers';
import { initialState, runtimeFor, type AppState } from './state';
import { formatTime } from '../lib/format';

const S = 'session-1';

function msg(id: string, content = '', extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, sessionId: S, role: 'assistant', content, createdAt: '2026-01-01T00:00:00Z', ...extra };
}

function session(id: string, updatedAt: string): Session {
  return {
    id,
    characterRef: 'com.example.pack/luna',
    title: id,
    createdAt: updatedAt,
    updatedAt,
    messageCount: 0,
  };
}

function loaded(): AppState {
  return setMessages(initialState(), S, [msg('m1', 'hello')]);
}

describe('applyChatEvent', () => {
  it('tracks turn start/finish and clears errors on a new turn', () => {
    let s = initialState();
    s = applyChatEvent(s, { type: 'error', sessionId: S, error: { code: 'INTERNAL', message: 'boom' } });
    expect(runtimeFor(s, S).error?.message).toBe('boom');
    s = applyChatEvent(s, { type: 'turn-started', sessionId: S, turnId: 't1' });
    expect(runtimeFor(s, S)).toEqual({ turnId: 't1', status: null, error: null, eventMarkers: [], eventsVersion: 0, exchanges: [], queued: [], typingAs: null });
    // In a group chat, who is writing now.
    s = applyChatEvent(s, { type: 'typing', sessionId: S, turnId: 't1', as: 'mika' });
    expect(runtimeFor(s, S).typingAs).toBe('mika');
    s = applyChatEvent(s, { type: 'turn-finished', sessionId: S, turnId: 't1' });
    expect(runtimeFor(s, S).turnId).toBeNull();
    expect(runtimeFor(s, S).typingAs).toBeNull();
  });

  it('error ends the running turn', () => {
    let s = applyChatEvent(initialState(), { type: 'turn-started', sessionId: S, turnId: 't1' });
    s = applyChatEvent(s, { type: 'error', sessionId: S, error: { code: 'LLM_PROVIDER', message: '401' } });
    expect(runtimeFor(s, S).turnId).toBeNull();
    expect(runtimeFor(s, S).error?.code).toBe('LLM_PROVIDER');
  });

  it('sets and clears the status line', () => {
    let s = applyChatEvent(initialState(), { type: 'status', sessionId: S, text: 'thinking…' });
    expect(runtimeFor(s, S).status).toBe('thinking…');
    s = applyChatEvent(s, { type: 'status', sessionId: S, text: null });
    expect(runtimeFor(s, S).status).toBeNull();
  });

  it('keeps the queue the engine reports, for a loaded session or not', () => {
    const queued = [{ id: 'q1', sessionId: S, text: 'and one more thing', queuedAt: '2026-01-01T00:00:10Z' }];
    let s = applyChatEvent(initialState(), { type: 'queue-changed', sessionId: S, queued });
    expect(runtimeFor(s, S).queued).toEqual(queued);
    // Emptied when the turn takes the batch; no message of its own is invented for it.
    s = applyChatEvent(s, { type: 'queue-changed', sessionId: S, queued: [] });
    expect(runtimeFor(s, S).queued).toEqual([]);
    expect(s.messages[S]).toBeUndefined();
    // The snapshot a freshly loaded window starts from takes the same path.
    expect(runtimeFor(setQueued(initialState(), S, queued), S).queued).toEqual(queued);
  });

  it('does not invent a transcript for a session that is not loaded, but still counts it unread', () => {
    const s = initialState();
    const next = applyChatEvent(s, { type: 'message-added', sessionId: 'other', message: msg('x') });
    // The full list is fetched when the session opens; a partial one here would be wrong.
    expect(next.messages['other']).toBeUndefined();
    // The user still has to be told the character said something.
    expect(next.unread['other']).toBe(1);
    // Nothing to count for the user's own message.
    expect(applyChatEvent(s, { type: 'message-added', sessionId: 'other', message: msg('x', '', { role: 'user' }) })).toBe(s);
  });

  it('does not mark the chat the user is watching as unread, and clears it when they open it', () => {
    let s = loaded();
    s = { ...s, route: 'chat', activeSessionId: S };
    s = applyChatEvent(s, { type: 'message-added', sessionId: S, message: msg('m2', 'hi') });
    expect(s.unread[S]).toBeUndefined();

    // Reading something else: what the character says now is unread until they come back.
    s = { ...s, route: 'settings' };
    s = applyChatEvent(s, { type: 'message-added', sessionId: S, message: msg('m3', 'still here?') });
    s = applyChatEvent(s, { type: 'message-added', sessionId: S, message: msg('m4', 'anyway') });
    expect(s.unread[S]).toBe(2);
    expect(clearUnread(s, S).unread[S]).toBeUndefined();
  });

  it('appends new messages and de-duplicates by id', () => {
    let s = loaded();
    s = applyChatEvent(s, { type: 'message-added', sessionId: S, message: msg('m2', 'a') });
    s = applyChatEvent(s, { type: 'message-added', sessionId: S, message: msg('m2', 'b') });
    expect(s.messages[S]?.map((m) => [m.id, m.content])).toEqual([
      ['m1', 'hello'],
      ['m2', 'b'],
    ]);
  });

  it('drops removed messages and empties the list on clear', () => {
    let s = loaded();
    s = applyChatEvent(s, { type: 'message-added', sessionId: S, message: msg('m2', 'a') });
    s = applyChatEvent(s, { type: 'message-removed', sessionId: S, messageId: 'm1' });
    expect(s.messages[S]?.map((m) => m.id)).toEqual(['m2']);
    s = applyChatEvent(s, { type: 'messages-cleared', sessionId: S });
    expect(s.messages[S]).toEqual([]);
    expect(applyChatEvent(initialState(), { type: 'messages-cleared', sessionId: 'other' }).messages['other']).toEqual([]);
  });

  it('session-reset clears the status, error and markers and bumps the events version', () => {
    let s = loaded();
    s = applyChatEvent(s, { type: 'status', sessionId: S, text: 'thinking' });
    s = applyChatEvent(s, { type: 'event-fired', sessionId: S, subscriptionId: 'sub', event: 'user-back' });
    const version = s.runtime[S]!.eventsVersion;
    s = applyChatEvent(s, { type: 'session-reset', sessionId: S });
    expect(s.runtime[S]).toMatchObject({ status: null, error: null, eventMarkers: [], eventsVersion: version + 1 });
    expect(applyChatEvent(initialState(), { type: 'session-reset', sessionId: 'other' })).toEqual(initialState());
  });

  it('concatenates text deltas onto the right message', () => {
    let s = loaded();
    s = applyChatEvent(s, { type: 'message-added', sessionId: S, message: msg('m2', '') });
    s = applyChatEvent(s, { type: 'text-delta', sessionId: S, messageId: 'm2', delta: 'Hel' });
    s = applyChatEvent(s, { type: 'text-delta', sessionId: S, messageId: 'm2', delta: 'lo' });
    expect(s.messages[S]?.[1]?.content).toBe('Hello');
    expect(s.messages[S]?.[0]?.content).toBe('hello');
    // unknown message id: no-op
    const same = applyChatEvent(s, { type: 'text-delta', sessionId: S, messageId: 'nope', delta: 'x' });
    expect(same).toBe(s);
  });

  it('message-updated replaces the message', () => {
    let s = loaded();
    s = applyChatEvent(s, { type: 'message-updated', sessionId: S, message: msg('m1', 'final', { usage: { inputTokens: 1, outputTokens: 2 } }) });
    expect(s.messages[S]?.[0]?.content).toBe('final');
    expect(s.messages[S]?.[0]?.usage?.outputTokens).toBe(2);
  });

  it('action-started adds and action-finished replaces the action record', () => {
    const started: ActionRecord = { id: 'a1', purpose: 'show pic', code: 'return 1', language: 'ts', source: 'tool', startedAt: 'now' };
    const finished: ActionRecord = {
      ...started,
      result: { ok: true, returnValue: 1, logs: [], calls: [], durationMs: 12 },
    };
    let s = loaded();
    s = applyChatEvent(s, { type: 'action-started', sessionId: S, messageId: 'm1', action: started });
    expect(s.messages[S]?.[0]?.actions).toEqual([started]);
    s = applyChatEvent(s, { type: 'action-started', sessionId: S, messageId: 'm1', action: { ...started, id: 'a2' } });
    s = applyChatEvent(s, { type: 'action-finished', sessionId: S, messageId: 'm1', action: finished });
    expect(s.messages[S]?.[0]?.actions?.map((a) => [a.id, a.result?.ok])).toEqual([
      ['a1', true],
      ['a2', undefined],
    ]);
  });

  it('memory-added bumps memoryVersion and leaves messages alone', () => {
    const s = loaded();
    const next = applyChatEvent(s, {
      type: 'memory-added',
      sessionId: S,
      memory: { id: 'mem1', characterRef: 'p/c', text: 'likes tea', tags: [], importance: 3, source: 'character', createdAt: 'now', updatedAt: 'now', recallCount: 0 },
    });
    expect(next.memoryVersion).toBe(s.memoryVersion + 1);
    expect(next.messages).toBe(s.messages);
  });

  it('model-exchange appends to the session runtime (capped), messages-cleared and clearExchanges empty it', () => {
    const exchange = (id: string): ModelExchange => ({
      id,
      sessionId: S,
      kind: 'turn',
      round: 0,
      startedAt: '2026-01-01T00:00:00Z',
      request: { provider: 'Mock', model: 'm', system: 'sys', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] },
      response: { message: { role: 'assistant', content: [{ type: 'text', text: 'hey' }] }, stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 }, model: 'm' },
    });
    // tracked even before the session's messages are loaded
    let s = initialState();
    for (let i = 0; i < MAX_EXCHANGES + 5; i += 1) s = applyChatEvent(s, { type: 'model-exchange', sessionId: S, exchange: exchange(`x${i}`) });
    const kept = runtimeFor(s, S).exchanges;
    expect(kept).toHaveLength(MAX_EXCHANGES);
    expect(kept[0]?.id).toBe('x5');
    expect(kept.at(-1)?.id).toBe(`x${MAX_EXCHANGES + 4}`);
    expect(s.messages[S]).toBeUndefined();

    const other = applyChatEvent(s, { type: 'model-exchange', sessionId: 'other', exchange: { ...exchange('o1'), sessionId: 'other' } });
    expect(runtimeFor(other, S).exchanges).toBe(kept);
    expect(runtimeFor(other, 'other').exchanges.map((x) => x.id)).toEqual(['o1']);

    expect(clearExchanges(s, 'unknown')).toBe(s);
    expect(runtimeFor(clearExchanges(s, S), S).exchanges).toEqual([]);
    expect(runtimeFor(applyChatEvent(s, { type: 'messages-cleared', sessionId: S }), S).exchanges).toEqual([]);
  });

  it('event-fired appends an inline marker and bumps eventsVersion', () => {
    let s = loaded();
    s = applyChatEvent(s, { type: 'event-fired', sessionId: S, subscriptionId: 'sub1', event: 'user-idle' });
    s = applyChatEvent(s, { type: 'event-fired', sessionId: S, subscriptionId: 'sub2', event: 'time' });
    expect(runtimeFor(s, S).eventMarkers.map((m) => m.event)).toEqual(['user-idle', 'time']);
    expect(runtimeFor(s, S).eventsVersion).toBe(2);
    for (let i = 0; i < 40; i++) s = applyChatEvent(s, { type: 'event-fired', sessionId: S, subscriptionId: 'x', event: 'time' });
    expect(runtimeFor(s, S).eventMarkers.length).toBeLessThanOrEqual(30);
  });

  it('mood/routine changes bump the character status version of the session owner', () => {
    let s = setSessions(loaded(), [session(S, '2026-01-01T00:00:00Z')]);
    s = applyChatEvent(s, { type: 'mood-changed', sessionId: S, mood: { mood: 0.4, energy: 0.6, tags: [], updatedAt: 'now', recent: [] } });
    s = applyChatEvent(s, { type: 'routine-changed', sessionId: S, routine: { state: 'busy' } });
    expect(s.characterStatusVersion['com.example.pack/luna']).toBe(2);
    expect(applyChatEvent(s, { type: 'mood-changed', sessionId: 'unknown', mood: { mood: 0, energy: 0, tags: [], updatedAt: 'now', recent: [] } })).toBe(s);
  });

  it('does not mutate the previous state', () => {
    const s = loaded();
    const before = JSON.stringify(s);
    applyChatEvent(s, { type: 'text-delta', sessionId: S, messageId: 'm1', delta: '!' });
    applyChatEvent(s, { type: 'turn-started', sessionId: S, turnId: 't' });
    expect(JSON.stringify(s)).toBe(before);
  });
});

describe('sessions', () => {
  it('setSessions sorts newest first and drops a vanished active session', () => {
    let s: AppState = { ...initialState(), activeSessionId: 'gone' };
    s = setSessions(s, [session('old', '2026-01-01T00:00:00Z'), session('new', '2026-02-01T00:00:00Z')]);
    expect(s.sessions.map((x) => x.id)).toEqual(['new', 'old']);
    expect(s.activeSessionId).toBeNull();
  });

  it('upsertSession replaces by id and re-sorts', () => {
    let s = setSessions(initialState(), [session('a', '2026-01-01T00:00:00Z'), session('b', '2026-01-02T00:00:00Z')]);
    s = upsertSession(s, { ...session('a', '2026-03-01T00:00:00Z'), title: 'renamed' });
    expect(s.sessions.map((x) => x.id)).toEqual(['a', 'b']);
    expect(s.sessions[0]?.title).toBe('renamed');
  });

  it('removeSession drops messages, runtime and the active pointer', () => {
    let s = setSessions(loaded(), [session(S, '2026-01-01T00:00:00Z')]);
    s = { ...s, activeSessionId: S };
    s = applyChatEvent(s, { type: 'status', sessionId: S, text: 'x' });
    s = removeSession(s, S);
    expect(s.sessions).toEqual([]);
    expect(s.messages[S]).toBeUndefined();
    expect(s.runtime[S]).toBeUndefined();
    expect(s.activeSessionId).toBeNull();
  });
});

describe('queues', () => {
  const req = (id: string): PermissionRequest => ({
    requestId: id,
    call: { callId: 'c', module: 'system', method: 'exec', args: ['ls'] },
    context: { packId: 'p', characterId: 'c', sessionId: S },
    description: 'run a command',
    dangerous: true,
  });

  it('permission requests are FIFO and de-duplicated', () => {
    let s = enqueuePermissionRequest(initialState(), req('r1'));
    s = enqueuePermissionRequest(s, req('r2'));
    s = enqueuePermissionRequest(s, req('r1'));
    expect(s.permissionRequests.map((r) => r.requestId)).toEqual(['r1', 'r2']);
    s = dequeuePermissionRequest(s, 'r1');
    expect(s.permissionRequests.map((r) => r.requestId)).toEqual(['r2']);
  });

  it('toasts are capped', () => {
    let s = initialState();
    for (let i = 0; i < 10; i++) s = pushToast(s, { id: `t${i}`, kind: 'info', text: String(i) });
    expect(s.toasts.length).toBeLessThanOrEqual(4);
    expect(s.toasts.at(-1)?.id).toBe('t9');
  });
});

describe('canRetry', () => {
  it('needs something for the character to answer', async () => {
    const { canRetry } = await import('../components/chat/MessageList');
    const greeting = { ...msg('g', 'Hey there.'), role: 'assistant' as const, origin: 'greeting' as const };
    const user = { ...msg('u', 'hello'), role: 'user' as const };
    const reply = { ...msg('r', 'Hi!'), role: 'assistant' as const };
    expect(canRetry(undefined)).toBe(false);
    expect(canRetry([])).toBe(false);
    // A fresh session showing only its greeting: nothing to regenerate a reply to.
    expect(canRetry([greeting])).toBe(false);
    expect(canRetry([greeting, user])).toBe(true);
    expect(canRetry([greeting, user, reply])).toBe(true);
  });
});

describe('mergeRows', () => {
  it('hides self-wake notes and keeps other system messages', async () => {
    const { mergeRows, isWakeNote } = await import('../components/chat/MessageList');
    const { SELF_WAKE_PREFIX } = await import('@rp/shared');
    const wake = { ...msg('w', `${SELF_WAKE_PREFIX}check on them`), role: 'system' as const, origin: 'timer' as const };
    const sys = { ...msg('s', 'pack updated'), role: 'system' as const };
    const reply = { ...msg('r', 'Hey, thinking of you.'), role: 'assistant' as const, origin: 'timer' as const };
    expect(isWakeNote(wake)).toBe(true);
    expect(isWakeNote(sys)).toBe(false);
    expect(mergeRows([wake, sys, reply], []).map((row) => (row.kind === 'message' ? row.message.id : row.marker.id))).toEqual(['s', 'r']);
  });
});

describe('groupMarkers', () => {
  const marker = (id: string, event: string, at: string) => ({ id, event, at, subscriptionId: `sub-${id}` });

  it('folds every run of markers into one row, however long the quiet stretch', async () => {
    const { mergeRows, groupMarkers } = await import('../components/chat/MessageList');
    const reply = msg('r', 'Hey.', { createdAt: '2026-01-01T00:05:00.000Z' });
    const markers = [
      marker('k1', 'time', '2026-01-01T00:00:00.000Z'),
      marker('k2', 'user-idle', '2026-01-01T00:00:00.400Z'),
      // Four minutes later, still before the reply: a gap does not start a new row, only a message does.
      marker('k3', 'time', '2026-01-01T00:04:00.000Z'),
      marker('k4', 'battery', '2026-01-01T00:06:00.000Z'),
    ];
    const rows = groupMarkers(mergeRows([reply], markers));
    expect(rows.map((row) => (row.kind === 'message' ? row.message.id : row.markers.map((m) => m.id)))).toEqual([['k1', 'k2', 'k3'], 'r', ['k4']]);
  });

  it('names the events behind a collapsed row, and the span they cover', async () => {
    const { summarizeMarkers, markerRunTime } = await import('../components/chat/MessageList');
    const at = '2026-01-01T00:00:00.000Z';
    expect(summarizeMarkers([marker('k1', 'time', at)])).toBe('time');
    expect(summarizeMarkers([marker('k1', 'time', at), marker('k2', 'time', at), marker('k3', 'user-idle', at)])).toBe('time ×2, user-idle');
    const many = ['a', 'b', 'c', 'd'].map((e, i) => marker(`k${i}`, e, at));
    expect(summarizeMarkers(many)).toBe('a, b +2 more');

    const later = '2026-01-01T00:04:00.000Z';
    expect(markerRunTime([marker('k1', 'time', at), marker('k2', 'time', at)])).toBe(formatTime(at));
    expect(markerRunTime([marker('k1', 'time', at), marker('k2', 'time', later)])).toBe(`${formatTime(at)}–${formatTime(later)}`);
  });
});

describe('thread events', () => {
  it('adds or updates a thread on session-updated and drops it on session-removed', () => {
    const main = session('main', '2026-01-01T00:00:00Z');
    const thread: Session = { ...session('t1', '2026-01-01T00:01:00Z'), parentId: 'main', thread: { id: 'practice', title: 'Practice' } };
    let state: AppState = setSessions(initialState(), [main]);
    state = applyChatEvent(state, { type: 'session-updated', sessionId: 't1', session: thread });
    expect(state.sessions.find((s) => s.id === 't1')?.thread?.id).toBe('practice');
    state = applyChatEvent(state, { type: 'session-updated', sessionId: 't1', session: { ...thread, thread: { id: 'practice', title: 'Practice', muted: true } } });
    expect(state.sessions.filter((s) => s.id === 't1')).toHaveLength(1);
    expect(state.sessions.find((s) => s.id === 't1')?.thread?.muted).toBe(true);
    state = applyChatEvent(state, { type: 'session-removed', sessionId: 't1' });
    expect(state.sessions.map((s) => s.id)).toEqual(['main']);
  });
});

describe('streamingMessageId', () => {
  it('tracks the running turn message rather than a mid-turn question card', async () => {
    const { streamingMessageId } = await import('../components/chat/MessageList');
    const turnMsg = msg('m1', '', { role: 'assistant', turnId: 't1' });
    const questionMsg = msg('m2', 'Drink?', {
      role: 'assistant',
      question: { promptId: 'p1', kind: 'choose', question: 'Drink?', options: ['tea', 'coffee'], status: 'pending' },
    });
    expect(streamingMessageId([turnMsg, questionMsg], true, 't1')).toBe('m1');
    expect(streamingMessageId([turnMsg, questionMsg], true)).toBe('m1');
    expect(streamingMessageId([turnMsg, questionMsg], false, 't1')).toBeUndefined();
  });

  it('does not attach a new activeTurnId to an earlier turn message before the new reply arrives', async () => {
    const { streamingMessageId, shouldShowTypingBubble } = await import('../components/chat/MessageList');
    const previousReply = msg('m1', 'Earlier reply', { role: 'assistant', turnId: 't1' });
    const userPrompt = msg('m2', 'Hello again', { role: 'user' });
    expect(streamingMessageId([previousReply, userPrompt], true, 't2')).toBeUndefined();
    expect(shouldShowTypingBubble([previousReply, userPrompt], true, 't2')).toBe(true);
    expect(shouldShowTypingBubble(undefined, true, 't2')).toBe(false);

    const newReply = msg('m3', '', { role: 'assistant', turnId: 't2' });
    expect(streamingMessageId([previousReply, userPrompt, newReply], true, 't2')).toBe('m3');
    expect(shouldShowTypingBubble([previousReply, userPrompt, newReply], true, 't2')).toBe(false);
    expect(shouldShowTypingBubble([previousReply, userPrompt], false, null)).toBe(false);
  });
});

describe('isMessageTyping', () => {
  it('shows typing dots while a streaming assistant message awaits text, except during a running action', async () => {
    const { isMessageTyping } = await import('../components/chat/MessageItem');
    const empty = msg('m1', '', { role: 'assistant', turnId: 't1', actions: [] });
    expect(isMessageTyping(empty, true)).toBe(true);
    expect(isMessageTyping(empty, false)).toBe(false);

    const withText = msg('m1', 'Hello', { role: 'assistant', turnId: 't1', actions: [] });
    expect(isMessageTyping(withText, true)).toBe(false);

    const runningAction: ActionRecord = { id: 'a1', purpose: 'check', code: '1', language: 'ts', source: 'tool', startedAt: '2026-01-01T00:00:00Z' };
    expect(isMessageTyping({ ...empty, actions: [runningAction] }, true)).toBe(false);

    const finishedAction: ActionRecord = {
      ...runningAction,
      result: { ok: true, logs: [], calls: [], durationMs: 10 },
    };
    expect(isMessageTyping({ ...empty, actions: [finishedAction] }, true)).toBe(true);

    const questionMsg = msg('m2', '', {
      role: 'assistant',
      question: { promptId: 'p1', kind: 'confirm', question: 'Ok?', status: 'pending' },
    });
    expect(isMessageTyping(questionMsg, true)).toBe(false);
  });
});
