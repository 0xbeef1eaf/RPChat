import { describe, expect, it } from 'vitest';
import type { ActionContext, PresenceSnapshot } from '@rp/shared';
import { PresenceHandler } from './presence.js';

const ctx: ActionContext = {
  sessionId: 's1',
  packId: 'p',
  characterId: 'luna',
  trigger: { kind: 'turn', messageId: 'm1' },
};

function snapshot(patch: Partial<PresenceSnapshot> = {}): PresenceSnapshot {
  return {
    at: '2026-12-09T08:00:00.000Z',
    idleMs: 0,
    atKeyboard: true,
    appIdleMs: 0,
    inApp: true,
    activeWindow: null,
    screenLocked: false,
    onBattery: false,
    batteryPercent: null,
    nowPlaying: { title: 'Desk Track', artist: 'PC', status: 'playing' },
    chatVisible: true,
    chatFocused: true,
    inCall: false,
    screenSharing: false,
    cameraInUseBy: null,
    sinceLastMessageMs: null,
    devices: [
      {
        id: 'dev-1',
        kind: 'phone',
        name: 'Pixel 9',
        online: true,
        lastSeen: '2026-12-09T08:00:00.000Z',
        chatVisible: false,
        foreground: false,
        screenOn: true,
        driving: false,
        onCall: false,
        headphones: true,
        nowPlaying: { title: 'Phone Track', artist: 'Spotify Artist', app: 'Spotify', status: 'playing' },
      },
      {
        id: 'dev-2',
        kind: 'phone',
        name: 'Spare Phone',
        online: false,
        lastSeen: '2026-12-09T07:00:00.000Z',
        chatVisible: null,
        foreground: null,
        screenOn: null,
        driving: null,
        onCall: null,
        headphones: null,
        nowPlaying: null,
      },
    ],
    localTime: 'Wed 08:00',
    dayPart: 'morning',
    ...patch,
  };
}

describe('PresenceHandler.nowPlaying', () => {
  it('returns desktop nowPlaying by default or for device "desktop"', async () => {
    const h = new PresenceHandler({ snapshot: async () => snapshot() });
    expect(await h.invoke('nowPlaying', [], ctx)).toEqual({ title: 'Desk Track', artist: 'PC', status: 'playing' });
    expect(await h.invoke('nowPlaying', [{ device: 'desktop' }], ctx)).toEqual({ title: 'Desk Track', artist: 'PC', status: 'playing' });
  });

  it('returns phone nowPlaying for device "phone", id, or name, and null when offline', async () => {
    const h = new PresenceHandler({ snapshot: async () => snapshot() });
    const phoneTrack = { title: 'Phone Track', artist: 'Spotify Artist', app: 'Spotify', status: 'playing' };
    expect(await h.invoke('nowPlaying', [{ device: 'phone' }], ctx)).toEqual(phoneTrack);
    expect(await h.invoke('nowPlaying', [{ device: 'dev-1' }], ctx)).toEqual(phoneTrack);
    expect(await h.invoke('nowPlaying', [{ device: 'Pixel 9' }], ctx)).toEqual(phoneTrack);
    expect(await h.invoke('nowPlaying', [{ device: 'Spare Phone' }], ctx)).toBeNull();
    expect(await h.invoke('nowPlaying', [{ device: 'Unknown' }], ctx)).toBeNull();
  });

  it('rejects bad options', async () => {
    const h = new PresenceHandler({ snapshot: async () => snapshot() });
    await expect(h.invoke('nowPlaying', ['phone'], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('nowPlaying', [{ device: '' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
