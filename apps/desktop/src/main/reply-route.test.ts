import { describe, expect, it } from 'vitest';
import { CHAT_UNSEEN_IDLE_MS, canSeeChat, createReplyChannel } from './reply-route.js';

describe('canSeeChat', () => {
  it('needs the window up, not minimised, the screen unlocked and the user at the machine', () => {
    expect(canSeeChat({ visible: true, minimized: false })).toBe(true);
    expect(canSeeChat({ visible: false, minimized: false })).toBe(false);
    expect(canSeeChat({ visible: true, minimized: true })).toBe(false);
    expect(canSeeChat({ visible: true, minimized: false, screenLocked: true })).toBe(false);
    expect(canSeeChat({ visible: true, minimized: false, screenLocked: null, idleMs: CHAT_UNSEEN_IDLE_MS })).toBe(false);
    expect(canSeeChat({ visible: true, minimized: false, screenLocked: false, idleMs: 1000 })).toBe(true);
  });
});

describe('createReplyChannel', () => {
  it('names the own channel, reads the window and presence, and sends every text', async () => {
    const sent: string[] = [];
    let win: { visible: boolean; minimized: boolean } | undefined = { visible: true, minimized: false };
    const channel = createReplyChannel({
      mainWindow: () => (win ? { isVisible: () => win!.visible, isMinimized: () => win!.minimized, isDestroyed: () => false } : undefined),
      presence: async () => ({ screenLocked: false, idleMs: 0 }),
      ownChannel: async (ref) => (ref === 'p/velvet' ? { name: 'velvet', kind: 'telegram' } : undefined),
      sendOwn: async (_ref, text) => (sent.push(text), text !== 'refused'),
    });
    expect(await channel.channelFor('p/velvet')).toEqual({ kind: 'telegram', channel: 'velvet' });
    expect(await channel.channelFor('p/other')).toBeUndefined();
    expect(await channel.chatVisible()).toBe(true);
    win = undefined;
    expect(await channel.chatVisible()).toBe(false);
    expect(await channel.deliver('p/velvet', ['one', 'two'])).toBe(true);
    expect(await channel.deliver('p/velvet', ['refused', 'three'])).toBe(false);
    expect(sent).toEqual(['one', 'two', 'refused', 'three']);
  });
});

describe('createReplyChannel with the phone companion', () => {
  const base = {
    mainWindow: () => ({ isVisible: () => false, isMinimized: () => false, isDestroyed: () => false }),
    presence: async () => ({ screenLocked: false, idleMs: 0 }),
    ownChannel: async () => ({ name: 'velvet', kind: 'telegram' }),
  };

  it('prefers a reachable phone over Telegram, and falls back to Telegram without one', async () => {
    const sent: string[] = [];
    let phone: { name: string } | undefined = { name: 'Pixel 9' };
    const channel = createReplyChannel({ ...base, sendOwn: async (_r, t) => (sent.push(t), true), companion: { reachableDevice: () => phone, chatVisible: () => false } });
    expect(await channel.channelFor('p/velvet')).toEqual({ kind: 'companion', channel: 'Pixel 9' });
    // Delivering to the phone sends nothing to Telegram: sync carries the transcript.
    expect(await channel.deliver('p/velvet', ['hi'], { kind: 'companion', channel: 'Pixel 9' })).toBe(true);
    expect(sent).toEqual([]);
    phone = undefined;
    expect(await channel.deliver('p/velvet', ['hi'], { kind: 'companion', channel: 'Pixel 9' })).toBe(false);
    expect(await channel.channelFor('p/velvet')).toEqual({ kind: 'telegram', channel: 'velvet' });
    expect(await channel.deliver('p/velvet', ['hi'], { kind: 'telegram', channel: 'velvet' })).toBe(true);
    expect(sent).toEqual(['hi']);
  });

  it('counts the chat as seen when a phone shows that session', async () => {
    const channel = createReplyChannel({ ...base, sendOwn: async () => true, companion: { reachableDevice: () => ({ name: 'Pixel 9' }), chatVisible: (id) => id === 's1' } });
    expect(await channel.chatVisible({ sessionId: 's1', characterRef: 'p/velvet' })).toBe(true);
    expect(await channel.chatVisible({ sessionId: 's2', characterRef: 'p/velvet' })).toBe(false);
    expect(await channel.chatVisible()).toBe(false);
  });
});


describe('createReplyChannel with chat threads', () => {
  it('sends a thread reply with its thread id, and the main conversation with null', async () => {
    const sent: Array<[string, string | null | undefined]> = [];
    const channel = createReplyChannel({
      mainWindow: () => undefined,
      presence: async () => ({ screenLocked: false, idleMs: 0 }),
      ownChannel: async () => ({ name: 'velvet', kind: 'telegram' }),
      sendOwn: async (_ref, text, threadId) => (sent.push([text, threadId]), true),
    });
    expect(await channel.channelFor('p/velvet', 'practice')).toEqual({ kind: 'telegram', channel: 'velvet' });
    await channel.deliver('p/velvet', ['in thread'], { kind: 'telegram', channel: 'velvet' }, 'practice');
    await channel.deliver('p/velvet', ['in main'], { kind: 'telegram', channel: 'velvet' });
    expect(sent).toEqual([['in thread', 'practice'], ['in main', null]]);
  });
});
