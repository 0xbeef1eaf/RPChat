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
