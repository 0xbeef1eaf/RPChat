import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActionContext, LoadedPack } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { DisplayBackend } from '../display/backend.js';
import type { CommandRunner } from './commands-runner.js';
import { PhoneHandler, alarmTime, captureOptions, healthSince, phoneDevice, phoneSteps } from './phone.js';
import { WallpaperHandler } from './wallpaper.js';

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

  it('reads sleep only when asked, with times rounded to 5 minutes', async () => {
    const { h, calls } = handler({
      sleep: [
        { start: '2026-12-05T22:57:29.000Z', end: '2026-12-06T06:33:00.000Z', durationMin: 455.5, stages: ['deep'] },
        { start: 'nope', end: '2026-12-06T06:33:00.000Z' },
        { start: '2026-12-06T13:01:00.000Z', end: '2026-12-06T13:44:00.000Z' },
        'junk',
      ],
    });
    const r = await h.invoke('health', [{ since: NOW - DAY, kinds: ['sleep'] }]);
    expect(calls[0]).toMatchObject({ args: { kinds: ['sleep'] } });
    expect(r).toEqual({
      since: new Date(NOW - DAY).toISOString(),
      sleep: [
        { start: '2026-12-05T22:55:00.000Z', end: '2026-12-06T06:35:00.000Z', durationMin: 456 },
        { start: '2026-12-06T13:00:00.000Z', end: '2026-12-06T13:45:00.000Z', durationMin: 45 },
      ],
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

const ctx: ActionContext = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
const ACTION_NOW = Date.parse('2026-12-06T20:00:00Z');

function rig(opts: { hushed?: boolean; offline?: boolean } = {}) {
  const calls: Array<{ device: string; ability: string; method: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
  const shares: Array<{ device: string; packId: string; asset: string }> = [];
  const phone = {
    call: async (device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number) => {
      if (opts.offline) throw new RpError('CAPABILITY_FAILED', 'Pixel 9 is offline', { reason: 'device-offline', lastSeen: '2026-12-06T19:00:00.000Z' });
      calls.push({ device, ability, method, args, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
      return { ok: true };
    },
    shareAsset: (device: string, packId: string, asset: string) => {
      shares.push({ device, packId, asset });
      return { blob: 'asset:token-1', device: 'dev-1' };
    },
  };
  const handler = new PhoneHandler({ call: phone.call, shareAsset: phone.shareAsset, allowNotify: () => !opts.hushed, now: () => ACTION_NOW });
  return { handler, calls, shares };
}

describe('PhoneHandler', () => {
  it('vibrate: checked steps go to vibrate.play on "phone" by default', async () => {
    const r = rig();
    const out = await r.handler.invoke('vibrate', [[{ strength: 0.5, durationMs: 10 }, { strength: 0, durationMs: 200.4 }], { repeat: 3 }], ctx);
    expect(r.calls).toEqual([{ device: 'phone', ability: 'vibrate', method: 'play', args: { characterRef: 'p/c', steps: [{ strength: 0.5, durationMs: 50 }, { strength: 0, durationMs: 200 }], repeat: 3 } }]);
    expect(out).toEqual({ ok: true, device: 'phone' });
  });

  it('routes to a named device, and refuses "desktop"', async () => {
    const r = rig();
    await r.handler.invoke('stopVibrate', [{ device: 'Pixel 9' }], ctx);
    expect(r.calls[0]).toMatchObject({ device: 'Pixel 9', ability: 'vibrate', method: 'stop' });
    await expect(r.handler.invoke('vibrate', [[{ strength: 1, durationMs: 100 }], { device: 'desktop' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('bad steps fail before anything is sent', async () => {
    const r = rig();
    expect(() => phoneSteps([])).toThrow(RpError);
    await expect(r.handler.invoke('vibrate', [[{ strength: 2, durationMs: 100 }]], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(r.handler.invoke('vibrate', [[{ strength: 1, durationMs: 100 }], { repeat: 0 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(r.calls).toEqual([]);
  });

  it('an offline phone fails fast with device-offline', async () => {
    const r = rig({ offline: true });
    await expect(r.handler.invoke('focus', [{ on: true }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'device-offline' } });
  });

  it('alarm: an ISO time becomes ms, the label is cut, the past is refused', async () => {
    const r = rig();
    expect(alarmTime('2026-12-07T07:00:00Z')).toBe(Date.parse('2026-12-07T07:00:00Z'));
    await r.handler.invoke('alarm', [{ at: '2026-12-07T07:00:00Z', label: `  ${'x'.repeat(60)} ` }], ctx);
    expect(r.calls[0]).toEqual({ device: 'phone', ability: 'alarm', method: 'set', args: { characterRef: 'p/c', at: Date.parse('2026-12-07T07:00:00Z'), label: 'x'.repeat(40) } });
    await expect(r.handler.invoke('alarm', [{ at: ACTION_NOW - 1 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(r.handler.invoke('alarm', [{ at: 'soon' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await r.handler.invoke('cancelAlarm', [42], ctx);
    expect(r.calls[1]).toMatchObject({ ability: 'alarm', method: 'cancel', args: { characterRef: 'p/c', id: 42 } });
  });

  it('focus: on/off with untilMs', async () => {
    const r = rig();
    await r.handler.invoke('focus', [{ on: true, untilMs: 1800000.7 }], ctx);
    expect(r.calls[0]).toEqual({ device: 'phone', ability: 'focus', method: 'set', args: { characterRef: 'p/c', on: true, untilMs: 1800001 } });
    await expect(r.handler.invoke('focus', [{}], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('flash: text goes as is; an asset is shared as a one-use blob with a longer timeout', async () => {
    const r = rig();
    await r.handler.invoke('flash', [{ text: ' Good girl ', durationMs: 800 }], ctx);
    expect(r.calls[0]).toEqual({ device: 'phone', ability: 'overlay', method: 'show', args: { characterRef: 'p/c', text: 'Good girl', durationMs: 800 } });
    await r.handler.invoke('flash', [{ asset: { path: 'images/spiral.png', kind: 'image' } }], ctx);
    expect(r.shares).toEqual([{ device: 'phone', packId: 'p', asset: 'images/spiral.png' }]);
    expect(r.calls[1]).toEqual({ device: 'dev-1', ability: 'overlay', method: 'show', args: { characterRef: 'p/c', blob: 'asset:token-1' }, timeoutMs: 60000 });
    await expect(r.handler.invoke('flash', [{}], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(r.handler.invoke('flash', [{ text: 'a', asset: 'b.png' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(r.handler.invoke('flash', [{ asset: { source: 'home', path: 'x.png' } }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('in the quiet window after Stop, vibrate, alarm and flash do nothing; focus still works', async () => {
    const r = rig({ hushed: true });
    expect(await r.handler.invoke('vibrate', [[{ strength: 1, durationMs: 100 }]], ctx)).toMatchObject({ hushed: true });
    expect(await r.handler.invoke('alarm', [{ at: ACTION_NOW + 60000 }], ctx)).toMatchObject({ hushed: true });
    expect(await r.handler.invoke('flash', [{ text: 'x' }], ctx)).toMatchObject({ hushed: true });
    expect(r.calls).toEqual([]);
    await r.handler.invoke('focus', [{ on: false }], ctx);
    expect(r.calls).toHaveLength(1);
  });

  it('unknown methods: CAPABILITY_UNKNOWN', async () => {
    await expect(rig().handler.invoke('nope', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
  });
});

describe('sdk.wallpaper with device', () => {
  let tmp: string;
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-wp-phone-'));
    fs.mkdirSync(path.join(tmp, 'pack', 'images'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'pack', 'images', 'spiral.png'), 'png');
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function harness() {
    const sets: Array<{ device: string; packId: string; asset: string; screen: string }> = [];
    const restores: string[] = [];
    const ran: string[] = [];
    const handler = new WallpaperHandler({
      commands: { runChecked: async (name: string) => void ran.push(name), isConfigured: async () => false } as unknown as CommandRunner,
      packs: { getLoaded: () => ({ root: path.join(tmp, 'pack') }) as LoadedPack },
      backend: () => ({}) as DisplayBackend,
      restoreFile: async () => '',
      phone: {
        set: async (device, packId, asset, screen) => void sets.push({ device, packId, asset, screen }),
        restore: async (device) => {
          restores.push(device);
          return { restored: { home: 'saved' } };
        },
      },
    });
    return { handler, sets, restores, ran };
  }

  it('sends set to the phone with the screen, never running the desktop command', async () => {
    const h = harness();
    expect(await h.handler.invoke('set', ['images/spiral.png', { device: 'phone', screen: 'both' }], ctx)).toEqual({ asset: 'images/spiral.png', device: 'phone', screen: 'both' });
    expect(h.sets).toEqual([{ device: 'phone', packId: 'p', asset: 'images/spiral.png', screen: 'both' }]);
    expect(h.ran).toEqual([]);
  });

  it('defaults to the home screen and checks the asset path and screen', async () => {
    const h = harness();
    await h.handler.invoke('set', ['images/spiral.png', { device: 'Pixel 9' }], ctx);
    expect(h.sets[0]!.screen).toBe('home');
    await expect(h.handler.invoke('set', ['images/spiral.png', { device: 'phone', screen: 'car' }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.handler.invoke('set', ['../../etc/passwd', { device: 'phone' }], ctx)).rejects.toBeTruthy();
  });

  it('restore({ device }) restores on the phone; "desktop" stays on the desktop', async () => {
    const h = harness();
    expect(await h.handler.invoke('restore', [{ device: 'phone' }], ctx)).toBe(true);
    expect(h.restores).toEqual(['phone']);
    await h.handler.invoke('set', ['images/spiral.png', { device: 'desktop' }], ctx);
    expect(h.ran).toEqual(['wallpaper']);
    expect(h.sets).toEqual([]);
  });
});

const captureContext = { packId: 'p', characterId: 'velvet', sessionId: 's1' } as unknown as ActionContext;

describe('sdk.phone.capture', () => {
  it('parses capture options with defaults and limits', () => {
    expect(captureOptions(undefined)).toEqual({ kind: 'photo', timeoutMs: 300000 });
    expect(captureOptions({ kind: 'video', seconds: 4.6, facing: 'front', overlay: '  say cheese ', timeoutMs: 20000, device: 'Pixel 9' })).toEqual({
      kind: 'video', seconds: 5, facing: 'front', overlay: 'say cheese', timeoutMs: 20000,
    });
    for (const bad of [{ kind: 'audio' }, { seconds: 3 }, { kind: 'video', seconds: 61 }, { facing: 'up' }, { overlay: 'x'.repeat(121) }, { timeoutMs: 999 }, { timeoutMs: 300001 }, 'nope']) {
      expect(() => captureOptions(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    }
    expect(phoneDevice(' Pixel 9 ')).toBe('Pixel 9');
  });

  it('calls the gateway for the calling character', async () => {
    const calls: unknown[] = [];
    const h = new PhoneHandler({
      capture: async (device, ref, opts) => {
        calls.push({ device, ref, opts });
        return { asset: { source: 'home', path: 'companion/a.jpg', kind: 'image', mime: 'image/jpeg', bytes: 1, tags: ['companion'] }, kind: 'photo', takenAt: '2026-12-06T12:00:00.000Z', device: 'Pixel 9', verified: true };
      },
    });
    expect(await h.invoke('capture', [{ overlay: 'hi' }], captureContext)).toMatchObject({ verified: true });
    expect(calls).toEqual([{ device: 'phone', ref: 'p/velvet', opts: { kind: 'photo', overlay: 'hi', timeoutMs: 300000 } }]);
    await expect(new PhoneHandler({}).invoke('capture', [], captureContext)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED' });
    await expect(h.invoke('nope', [], captureContext)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
  });
});

describe('sdk.phone.notifications', () => {
  it('calls phone-notifications.list and cleans the returned notifications', async () => {
    const calls: unknown[] = [];
    const posted = Date.parse('2026-12-09T18:30:00.000Z');
    const h = new PhoneHandler({
      call: async (device, ability, method, args) => {
        calls.push({ device, ability, method, args });
        return {
          notifications: [
            { id: '0|com.whatsapp|1', packageName: 'com.whatsapp', app: 'WhatsApp', title: 'Alex', text: 'See you soon', subText: 'Work', category: 'msg', postedAt: posted, extra: 'dropped' },
            { packageName: '', postedAt: posted },
            { packageName: 'com.bad', postedAt: -1 },
          ],
        };
      },
    });
    const list = await h.invoke('notifications', [{ device: 'Pixel 9' }], captureContext);
    expect(calls).toEqual([{ device: 'Pixel 9', ability: 'phone-notifications', method: 'list', args: { characterRef: 'p/velvet' } }]);
    expect(list).toEqual([
      { id: '0|com.whatsapp|1', packageName: 'com.whatsapp', app: 'WhatsApp', title: 'Alex', text: 'See you soon', subText: 'Work', category: 'msg', postedAt: '2026-12-09T18:30:00.000Z' },
    ]);
    await expect(new PhoneHandler({}).invoke('notifications', [], captureContext)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'no-device' } });
  });
});
