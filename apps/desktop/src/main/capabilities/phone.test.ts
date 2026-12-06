import { describe, expect, it } from 'vitest';
import { RpError } from '@rp/shared';
import { PhoneHandler, healthSince } from './phone.js';

const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const DAY = 86_400_000;

function handler(answer: unknown = {}) {
  const calls: Array<{ device: string; ability: string; method: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
  const h = new PhoneHandler({
    now: () => NOW,
    call: async (device, ability, method, args, timeoutMs) => {
      calls.push({ device, ability, method, args, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  return { h, calls };
}

describe('sdk.phone.health', () => {
  it('asks the phone for health.read with an ISO since and both kinds by default', async () => {
    const { h, calls } = handler({
      steps: { total: 12345.4, days: [{ date: '2026-12-05', steps: 8000 }, { date: '2026-12-06', steps: 4345.4 }] },
      workouts: [{ type: 'running', start: '2026-12-05T07:00:00.000Z', end: '2026-12-05T07:30:00.000Z', durationMin: 30.2, energyKcal: 301.6, distanceKm: 5.0123, secret: 'x' }],
      extra: 'dropped',
    });
    const r = await h.invoke('health', [{ since: '2026-12-05T00:00:00.000Z' }]);
    expect(calls).toEqual([{ device: 'phone', ability: 'health', method: 'read', args: { since: '2026-12-05T00:00:00.000Z', kinds: ['steps', 'workouts'] }, timeoutMs: 30_000 }]);
    expect(r).toEqual({
      since: '2026-12-05T00:00:00.000Z',
      steps: { total: 12345, days: [{ date: '2026-12-05', steps: 8000 }, { date: '2026-12-06', steps: 4345 }] },
      workouts: [{ type: 'running', start: '2026-12-05T07:00:00.000Z', end: '2026-12-05T07:30:00.000Z', durationMin: 30, energyKcal: 302, distanceKm: 5.01 }],
    });
  });

  it('passes the device and only the kinds asked for', async () => {
    const { h, calls } = handler({ steps: { total: 10, days: [] }, workouts: [{ start: 'a', end: 'b' }] });
    const r = await h.invoke('health', [{ since: NOW - DAY, kinds: ['steps', 'steps'], device: 'Pixel 9' }]);
    expect(calls[0]).toMatchObject({ device: 'Pixel 9', args: { kinds: ['steps'] } });
    expect(r).toEqual({ since: new Date(NOW - DAY).toISOString(), steps: { total: 10, days: [] } });
  });

  it('moves since up to 30 days and refuses bad arguments', async () => {
    expect(healthSince(NOW - 90 * DAY, NOW)).toBe(NOW - 30 * DAY);
    const { h, calls } = handler();
    await expect(h.invoke('health', [{ since: NOW + 1000 }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('health', [{ since: 'yesterday' }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('health', [{ since: NOW - DAY, kinds: ['heart'] }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('health', [{ since: NOW - DAY, kinds: [] }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('health', [{ since: NOW - DAY, device: '' }])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('health', [])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toEqual([]);
    await expect(h.invoke('nope', [])).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
  });

  it('passes the gateway errors through (offline phone, ability off)', async () => {
    const offline = new RpError('CAPABILITY_FAILED', 'Pixel 9 is offline', { reason: 'device-offline', lastSeen: null });
    await expect(handler(offline).h.invoke('health', [{ since: NOW - DAY }])).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'device-offline' } });
    await expect(new PhoneHandler({}).invoke('health', [{ since: NOW - DAY }])).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'no-device' } });
  });
});
