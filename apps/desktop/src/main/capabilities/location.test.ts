import { describe, expect, it } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { LocationHandler, parseWireFenceId, roundingErrorM } from './location.js';

const ctx = { packId: 'com.example.velvet', characterId: 'luna', sessionId: 's1', callId: 'c1' } as unknown as ActionContext;
const NOW = Date.parse('2026-12-06T12:00:00Z');

function handler(reply: (method: string, args: Record<string, unknown>) => unknown = () => ({})) {
  const calls: Array<{ device: string; ability: string; method: string; args: Record<string, unknown> }> = [];
  const h = new LocationHandler({
    call: async (device, ability, method, args) => {
      calls.push({ device, ability, method, args });
      return reply(method, args);
    },
    now: () => NOW,
  });
  return { h, calls };
}

describe('LocationHandler', () => {
  it('rounds current() on the desktop too, and defaults to the phone and round 3', async () => {
    const { h, calls } = handler(() => ({ lat: 48.858_37, lon: 2.294_48, accuracyM: 500.4, at: NOW }));
    expect(await h.invoke('current', [], ctx)).toEqual({ lat: 48.858, lon: 2.294, accuracyM: 500, at: '2026-12-06T12:00:00.000Z' });
    expect(calls[0]).toMatchObject({ device: 'phone', ability: 'location', method: 'current', args: { round: 3 } });
    expect(await h.invoke('current', [{ round: 1, device: 'Pixel 9' }], ctx)).toMatchObject({ lat: 48.9, lon: 2.3, accuracyM: Math.round(roundingErrorM(1)) });
    expect(calls[1]!.device).toBe('Pixel 9');
    await expect(h.invoke('current', [{ round: 7 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('current', [{ device: 'desktop' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('distanceFrom maps home, here and fence ids, and rounds to 0.1 km', async () => {
    const { h, calls } = handler(() => ({ km: 3.14159 }));
    expect(await h.invoke('distanceFrom', ['home'], ctx)).toBe(3.1);
    await h.invoke('distanceFrom', ['here'], ctx);
    await h.invoke('distanceFrom', ['ring-1'], ctx);
    expect(calls.map((c) => c.args)).toEqual([
      { from: 'home' },
      { from: 'here', characterRef: 'com.example.velvet/luna' },
      { from: 'fence', id: 'com.example.velvet/luna:ring-1' },
    ]);
    await expect(h.invoke('distanceFrom', ['a:b'], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('checks fences before they reach the phone', async () => {
    const { h, calls } = handler((_, args) => ({ fence: { ...args, addedAt: NOW }, evicted: [] }));
    const base = { id: 'tether', center: 'home', radiusM: 200, on: ['enter'] };
    await expect(h.invoke('geofence.add', [{ ...base, radiusM: 149 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', details: { min: 150 } });
    await expect(h.invoke('geofence.add', [{ ...base, on: [] }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('geofence.add', [{ ...base, on: ['near'] }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('geofence.add', [{ ...base, id: 'other/char:x' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('geofence.add', [{ ...base, center: { lat: 91, lon: 0 } }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('geofence.add', [{ ...base, expiresAt: NOW - 1 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toHaveLength(0);

    const r = await h.invoke('geofence.add', [{ ...base, on: ['dwell', 'exit', 'dwell'], expiresAt: '2026-12-06T15:00:00Z' }], ctx);
    expect(calls[0]!.args).toEqual({
      id: 'com.example.velvet/luna:tether',
      characterRef: 'com.example.velvet/luna',
      center: 'home',
      radiusM: 200,
      on: ['dwell', 'exit'],
      dwellMs: 300_000,
      expiresAt: Date.parse('2026-12-06T15:00:00Z'),
    });
    expect(r).toEqual({
      fence: { id: 'tether', center: 'home', radiusM: 200, on: ['dwell', 'exit'], dwellMs: 300_000, expiresAt: '2026-12-06T15:00:00.000Z', addedAt: '2026-12-06T12:00:00.000Z' },
      evicted: [],
    });
  });

  it('lists only this character\'s fences, even if the phone sends more', async () => {
    const { h } = handler(() => ({
      fences: [
        { id: 'com.example.velvet/luna:a', center: { lat: 1, lon: 2 }, radiusM: 150, on: ['exit'], dwellMs: null, expiresAt: null, addedAt: NOW },
        { id: 'com.example.velvet/other:b', center: 'home', radiusM: 150, on: ['exit'], addedAt: NOW },
      ],
    }));
    expect(await h.invoke('geofence.list', [], ctx)).toEqual([
      { id: 'a', center: { lat: 1, lon: 2 }, radiusM: 150, on: ['exit'], dwellMs: null, expiresAt: null, addedAt: '2026-12-06T12:00:00.000Z' },
    ]);
  });

  it('parses phone fence ids', () => {
    expect(parseWireFenceId('com.example.velvet/luna:tether')).toEqual({ characterRef: 'com.example.velvet/luna', id: 'tether' });
    expect(parseWireFenceId('tether')).toBeUndefined();
    expect(parseWireFenceId('noslash:tether')).toBeUndefined();
    expect(parseWireFenceId('a/b:')).toBeUndefined();
  });
});
