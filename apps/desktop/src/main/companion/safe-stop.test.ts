import { describe, expect, it } from 'vitest';
import { HushService } from '@rp/core';
import type { HostEvent } from '@rp/shared';
import { createSafeStop } from './safe-stop.js';

describe('safe-stop', () => {
  it('stops toys and media, hushes every character with one high wake each, and tells every character', async () => {
    let now = Date.parse('2026-01-01T12:00:00Z');
    const hush = new HushService({ now: () => new Date(now) });
    const calls: string[] = [];
    const events: HostEvent[] = [];
    const safeStop = createSafeStop({
      stopToys: async () => calls.push('toys'),
      closeMedia: async () => calls.push('media'),
      hush,
      emit: (e) => events.push(e),
      logger: { warn: () => undefined },
    });
    await safeStop({ at: '2026-01-01T11:59:58.000Z', source: 'notification', device: 'Pixel 9' });
    expect(calls.sort()).toEqual(['media', 'toys']);
    expect(events).toEqual([{ name: 'safe-stop', data: { by: 'phone', at: '2026-01-01T11:59:58.000Z', source: 'notification', device: 'Pixel 9' }, at: expect.any(String) }]);
    // No characterRef: every character gets it.
    expect((events[0]!.data as Record<string, unknown>)['characterRef']).toBeUndefined();

    expect(hush.allowNotify('p/velvet')).toBe(false);
    expect(hush.allowWake('p/velvet')).toBe(false);
    expect(hush.allowWake('p/velvet', 'high')).toBe(true);
    expect(hush.allowWake('p/velvet', 'high')).toBe(false);
    expect(hush.allowWake('q/daddi', 'high')).toBe(true);
    now += 15 * 60_000;
    expect(hush.allowNotify('p/velvet')).toBe(true);
  });

  it('still hushes and tells the characters when a stop fails', async () => {
    const hush = new HushService({ now: () => new Date() });
    const events: HostEvent[] = [];
    const warnings: string[] = [];
    await createSafeStop({
      stopToys: async () => Promise.reject(new Error('phone offline')),
      closeMedia: async () => undefined,
      hush,
      emit: (e) => events.push(e),
      logger: { warn: (m) => warnings.push(m) },
    })({ at: new Date().toISOString(), source: 'app', device: 'Pixel 9' });
    expect(hush.state()).not.toBeNull();
    expect(events).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });
});
