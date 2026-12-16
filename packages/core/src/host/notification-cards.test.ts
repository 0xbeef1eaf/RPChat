import { describe, expect, it } from 'vitest';
import type { ChatMessage, HostEvent, Session } from '@rp/shared';
import { chatButtonEvent } from './chat-buttons.js';
import { parseChatButtons } from '../handlers/chat.js';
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

  it('a message-button marks the tapped button, adds the user\'s "✓ label" line, and only the first tap counts', async () => {
    const { cards, store, updated } = setup([session('s1')]);
    store.get('s1')!.push({ id: 'say1', sessionId: 's1', role: 'assistant', content: 'kneel, then tell me', createdAt: 'x', buttons: [{ id: 'done', label: 'done ♡' }, { id: 'no', label: 'not yet' }] });
    const tap = chatButtonEvent({ characterRef: 'p/nyx' }, store.get('s1')![0]!, 'done', { kind: 'companion', channel: 'Pixel' }, '2026-12-16T10:00:00.000Z') as HostEvent;
    expect(tap.name).toBe('message-button');
    expect(await cards.buttonTapped(tap)).toBe(true);
    const [said, line] = store.get('s1')!;
    expect(said!.tapped).toEqual({ id: 'done', label: 'done ♡', by: 'phone', at: '2026-12-16T10:00:00.000Z' });
    expect(updated).toEqual([said]);
    expect(line).toMatchObject({ sessionId: 's1', role: 'user', content: '✓ done ♡', via: { kind: 'companion', channel: 'Pixel' } });
    // Tapped: no second tap, and a late one (a phone notification of it) marks nothing.
    expect(chatButtonEvent({ characterRef: 'p/nyx' }, said!, 'no', { kind: 'chat', channel: 'app' })).toBeUndefined();
    expect(await cards.buttonTapped({ ...tap, data: { ...(tap.data as object), id: 'no' } } as HostEvent)).toBe(false);
    expect(store.get('s1')).toHaveLength(2);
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

describe('message-button from a button that opens a widget', () => {
  it('says who tapped it, on which device, which widget it opens and whether the phone opened it', () => {
    const message = { id: 'm1', buttons: [{ id: 'customs', label: 'open customs', open: { widget: 'feed', message: { tab: 'customs' }, characterRef: 'p/nyx' } }, { id: 'plain', label: 'ok' }] };
    expect(chatButtonEvent({ characterRef: 'p/nyx' }, message, 'customs', { kind: 'companion', channel: 'Pixel', by: 'phone', device: 'Pixel', opened: true }, 'now')?.data).toEqual({
      characterRef: 'p/nyx', channel: 'Pixel', kind: 'companion', id: 'customs', label: 'open customs', messageId: 'm1', threadId: null, by: 'phone', device: 'Pixel', open: { widget: 'feed', message: { tab: 'customs' } }, opened: true,
    });
    expect(chatButtonEvent({ characterRef: 'p/nyx' }, message, 'customs', { kind: 'chat', channel: 'app', by: 'desktop', device: 'PC' })?.data).toMatchObject({ by: 'desktop', device: 'PC', opened: false });
    expect(chatButtonEvent({ characterRef: 'p/nyx' }, message, 'plain', { kind: 'chat', channel: 'app' })?.data).not.toHaveProperty('opened');
  });
});


describe('parseChatButtons open', () => {
  it('checks a button\'s open and keeps whose widget it is', () => {
    expect(parseChatButtons([{ id: 'c', label: 'open customs', open: { widget: 'feed', message: { tab: 'customs' } } }], 'p/nyx')).toEqual([
      { id: 'c', label: 'open customs', open: { widget: 'feed', message: { tab: 'customs' }, characterRef: 'p/nyx' } },
    ]);
    expect(() => parseChatButtons([{ id: 'c', label: 'x', open: { widget: 'bad id' } }], 'p/nyx')).toThrow(/widget id/);
    expect(() => parseChatButtons([{ id: 'c', label: 'x', open: { widget: 'feed', page: 2 } }], 'p/nyx')).toThrow(/not "page"/);
    expect(() => parseChatButtons([{ id: 'c', label: 'x', open: { widget: 'feed', message: 'x'.repeat(5000) } }], 'p/nyx')).toThrow(/4096 bytes/);
  });
});
