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
  it('has nowhere to send without a phone, and reads the window and presence', async () => {
    let win: { visible: boolean; minimized: boolean } | undefined = { visible: true, minimized: false };
    const channel = createReplyChannel({
      mainWindow: () => (win ? { isVisible: () => win!.visible, isMinimized: () => win!.minimized, isDestroyed: () => false } : undefined),
      presence: async () => ({ screenLocked: false, idleMs: 0 }),
    });
    expect(await channel.channelFor('p/velvet')).toBeUndefined();
    expect(await channel.chatVisible()).toBe(true);
    win = undefined;
    expect(await channel.chatVisible()).toBe(false);
    expect(await channel.deliver('p/velvet', ['one'])).toBe(false);
  });
});

describe('createReplyChannel with the phone companion', () => {
  const base = {
    mainWindow: () => ({ isVisible: () => false, isMinimized: () => false, isDestroyed: () => false }),
    presence: async () => ({ screenLocked: false, idleMs: 0 }),
  };

  it('sends to a reachable phone, in a thread too, and says when it is gone', async () => {
    let phone: { name: string } | undefined = { name: 'Pixel 9' };
    const channel = createReplyChannel({ ...base, companion: { reachableDevice: () => phone, chatVisible: () => false } });
    expect(await channel.channelFor('p/velvet')).toEqual({ kind: 'companion', channel: 'Pixel 9' });
    expect(await channel.channelFor('p/velvet', 'practice')).toEqual({ kind: 'companion', channel: 'Pixel 9' });
    // Sync carries the transcript: delivering only says whether a phone is there.
    expect(await channel.deliver('p/velvet', ['hi'], { kind: 'companion', channel: 'Pixel 9' })).toBe(true);
    expect(await channel.deliver('p/velvet', [], { kind: 'companion', channel: 'Pixel 9' })).toBe(false);
    phone = undefined;
    expect(await channel.deliver('p/velvet', ['hi'], { kind: 'companion', channel: 'Pixel 9' })).toBe(false);
    expect(await channel.channelFor('p/velvet')).toBeUndefined();
  });

  it('counts the chat as seen when a phone shows that session', async () => {
    const channel = createReplyChannel({ ...base, companion: { reachableDevice: () => ({ name: 'Pixel 9' }), chatVisible: (id) => id === 's1' } });
    expect(await channel.chatVisible({ sessionId: 's1', characterRef: 'p/velvet' })).toBe(true);
    expect(await channel.chatVisible({ sessionId: 's2', characterRef: 'p/velvet' })).toBe(false);
    expect(await channel.chatVisible()).toBe(false);
  });
});
