import { describe, expect, it } from 'vitest';
import type { ChatMessage, HostEvent, Session } from '@rp/shared';
import { chatButtonEvent } from './chat-buttons.js';
import { NotificationCards } from './notification-cards.js';

const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

function setup(sessions: Session[]) {
  const store = new Map<string, ChatMessage[]>(sessions.map((s) => [s.id, []]));
  const updated: ChatMessage[] = [];
  let n = 0;
  const cards = new NotificationCards({
    sessions: {
      get: async (id) => sessions.find((s) => s.id === id),
      list: async () => sessions,
      messages: async (id) => [...(store.get(id) ?? [])],
      addMessage: async (m) => {
        const message = { ...m, id: `m${++n}`, createdAt: new Date(n * 1000).toISOString() } as ChatMessage;
        store.get(m.sessionId)!.push(message);
        return message;
      },
      persistMessage: async (m) => {
        const list = store.get(m.sessionId)!;
        list[list.findIndex((x) => x.id === m.id)] = m;
      },
    },
    resolveThread: async (_sessionId, threadId) => {
      const found = sessions.find((s) => s.thread?.id === threadId);
      if (!found) throw new Error('no thread');
      return found;
    },
    updated: (m) => updated.push(m),
    logger,
  });
  return { cards, store, updated };
}

const session = (id: string, extra: Partial<Session> = {}): Session => ({ id, characterRef: 'p/nyx', title: id, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', messageCount: 0, ...extra }) as Session;
const notification = { notificationId: 'n1', title: 'Nyx', body: 'tea at four? bring biscuits ♡', actions: [{ id: 'her:yes:c1', label: "count me in ♡" }, { id: 'her:no:c1', label: "sorry, not this time" }] };

describe('notification cards', () => {
  it('puts a notification with buttons in the conversation, answers it on notify-action and drops its buttons', async () => {
    const { cards, store, updated } = setup([session('s1')]);
    const card = await cards.add({ characterRef: 'p/nyx', sessionId: 's1', threadId: undefined, origin: 'event', notification });
    expect(card).toMatchObject({ sessionId: 's1', role: 'assistant', content: notification.body, buttons: notification.actions, notification });

    const tap = chatButtonEvent({ characterRef: 'p/nyx' }, card!, 'her:yes:c1', { kind: 'chat', channel: 'app' }, 'now') as HostEvent;
    expect(tap).toEqual({ name: 'notify-action', data: { characterRef: 'p/nyx', id: 'her:yes:c1', label: "count me in ♡", notificationId: 'n1' }, at: 'now' });

    await cards.answered(tap);
    const after = store.get('s1')![0]!;
    expect(after.buttons).toBeUndefined();
    expect(after.notification?.chosen).toEqual({ id: 'her:yes:c1', label: "count me in ♡", by: 'desktop' });
    expect(after.content).toBe(`${notification.body}\n\n> count me in ♡`);
    expect(updated).toEqual([after]);
    // Answered once: a second tap is no tap, and a late click changes nothing.
    expect(chatButtonEvent({ characterRef: 'p/nyx' }, after, 'her:no:c1', { kind: 'chat', channel: 'app' })).toBeUndefined();
    await cards.answered({ name: 'notify-action', data: { characterRef: 'p/nyx', id: 'her:no:c1', label: 'x', notificationId: 'n1', by: 'phone' }, at: 'now' });
    expect(store.get('s1')![0]!.notification?.chosen?.id).toBe('her:yes:c1');
  });

  it('a tap on the card on the phone is a phone notify-action', async () => {
    const { cards } = setup([session('s1')]);
    const card = await cards.add({ characterRef: 'p/nyx', sessionId: 's1', threadId: undefined, origin: 'llm', notification });
    expect(chatButtonEvent({ characterRef: 'p/nyx' }, card!, 'her:no:c1', { kind: 'companion', channel: 'Pixel' }, 'now')).toMatchObject({ name: 'notify-action', data: { by: 'phone', device: 'Pixel', notificationId: 'n1' } });
  });

  it('goes to the thread it names, or the character\'s latest conversation when the code has none', async () => {
    const { cards } = setup([session('old'), session('new', { updatedAt: '2026-06-01T00:00:00.000Z' }), session('th', { parentId: 'new', thread: { id: 't1', title: 'side' } } as Partial<Session>)]);
    expect((await cards.add({ characterRef: 'p/nyx', sessionId: 'new', threadId: 't1', origin: 'event', notification }))?.sessionId).toBe('th');
    expect((await cards.add({ characterRef: 'p/nyx', sessionId: '', threadId: undefined, origin: 'behaviour', notification }))?.sessionId).toBe('new');
  });
});
