import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, HostEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CameraHandler, CameraService } from './camera.js';
import type { GatewayDevice } from './gateway.js';

const logger = { info: () => undefined, warn: () => undefined };

function setup(dir: string) {
  const devices: GatewayDevice[] = [];
  const calls: Array<{ device: string; module: string; method: string; body: unknown }> = [];
  let reply: (module: string, method: string) => Promise<unknown> = async () => null;
  const gw = {
    deviceList: () => devices,
    call: (device: string, module: string, method: string, body: unknown) => {
      calls.push({ device, module, method, body });
      return reply(module, method);
    },
  };
  const presence = {
    pick: (_ability: string, device?: string) => {
      const d = devices.find((x) => x.id === device || x.kind === device) ?? devices[0];
      if (!d) throw new RpError('CAPABILITY_FAILED', 'none', { reason: 'no-device' } as never);
      return { id: d.id, name: d.name, kind: d.kind, online: d.online };
    },
  };
  const events: HostEvent[] = [];
  const make = () =>
    new CameraService({
      dir,
      gateway: () => gw as never,
      presence: presence as never,
      homeDir: () => dir,
      emit: (e) => events.push(e),
      logger,
    });
  return { devices, calls, events, make, setReply: (fn: typeof reply) => (reply = fn) };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('CameraService', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('asks on a desktop with buttons; "Take photo" uses its webcam and answers the character', async () => {
    const t = setup(dir);
    t.devices.push({ id: 'pc', name: 'PC', kind: 'desktop', online: true, lastSeen: null, abilities: ['webcam', 'ui'] });
    const cam = t.make();
    const r = cam.ask('p/c', 's1', { id: 'outfit', reason: 'Show me' });
    expect(r).toMatchObject({ device: 'pc', online: true });
    await flush();
    expect(t.calls[0]).toMatchObject({ device: 'pc', module: 'ui', method: 'notify' });
    const actions = ((t.calls[0]!.body as { args: Json[] }).args[2] as { actions: Array<{ id: string }> }).actions.map((a) => a.id);
    expect(actions).toEqual([`camera-take:${r.requestId}`, `camera-decline:${r.requestId}`]);

    t.setReply(async () => ({ source: 'home', path: 'webcam/a.jpg' }));
    expect(await cam.onNotifyAction(actions[0]!)).toBe(true);
    expect(t.calls[1]).toMatchObject({ module: 'webcam', method: 'takeImage' });
    expect(t.events.map((e) => e.name)).toEqual(['camera-taken']);
    expect(t.events[0]!.data).toMatchObject({ characterRef: 'p/c', id: 'outfit', device: 'pc', asset: { path: 'webcam/a.jpg' } });
    expect(cam.pending('p/c')).toEqual([]);
  });

  it('"Not now" declines', async () => {
    const t = setup(dir);
    t.devices.push({ id: 'pc', name: 'PC', kind: 'desktop', online: true, lastSeen: null, abilities: ['webcam'] });
    const cam = t.make();
    const r = cam.ask('p/c', 's1', { id: 'x', reason: 'r' });
    expect(await cam.onNotifyAction(`camera-decline:${r.requestId}`)).toBe(true);
    expect(t.events.map((e) => [e.name, (e.data as { id: string }).id])).toEqual([['camera-declined', 'x']]);
    expect(await cam.onNotifyAction('something-else')).toBe(false);
  });

  it('keeps an ask for an offline phone, survives a restart and delivers when the phone is back', async () => {
    const t = setup(dir);
    t.devices.push({ id: 'ph', name: 'Pixel', kind: 'phone', online: false, lastSeen: null, abilities: ['capture'] });
    const r = t.make().ask('p/c', 's1', { id: 'proof', reason: 'Bed made?', facing: 'back' });
    expect(r).toMatchObject({ device: 'ph', online: false });
    await flush();
    expect(t.calls).toEqual([]);

    const cam = t.make(); // restart
    expect(cam.pending('p/c')).toMatchObject([{ id: 'proof', target: 'ph' }]);
    t.devices[0]!.online = true;
    t.setReply(async () => {
      throw new RpError('CAPABILITY_FAILED', 'no', { reason: 'cancelled' } as never);
    });
    cam.deviceReady('ph');
    await flush();
    expect(t.calls[0]).toMatchObject({ device: 'ph', module: 'capture', method: 'take', body: { kind: 'photo', facing: 'back', reason: 'Bed made?', characterRef: 'p/c' } });
    expect(t.events.map((e) => e.name)).toEqual(['camera-declined']);
    expect(cam.pending('p/c')).toEqual([]);
  });

  it('stays open when the phone drops mid-ask, and expires in the end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const t = setup(dir);
    t.devices.push({ id: 'ph', name: 'Pixel', kind: 'phone', online: true, lastSeen: null, abilities: ['capture'] });
    t.setReply(async () => {
      throw new RpError('CAPABILITY_FAILED', 'gone', { reason: 'device-offline' } as never);
    });
    const cam = t.make();
    cam.ask('p/c', 's1', { id: 'a', reason: 'r', expiresInMs: 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(cam.pending('p/c')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_001);
    expect(t.events.map((e) => e.name)).toEqual(['camera-expired']);
    expect(cam.pending('p/c')).toEqual([]);
  });

  it('validates asks, keeps ids unique, and cancels', () => {
    const t = setup(dir);
    t.devices.push({ id: 'ph', name: 'Pixel', kind: 'phone', online: false, lastSeen: null, abilities: ['capture'] });
    const cam = t.make();
    expect(() => cam.ask('p/c', 's1', { reason: 'r' })).toThrow(/id is required/);
    expect(() => cam.ask('p/c', 's1', { id: 'a', reason: 'r', seconds: 5 })).toThrow(/seconds is for kind "video"/);
    cam.ask('p/c', 's1', { id: 'a', reason: 'r' });
    expect(() => cam.ask('p/c', 's1', { id: 'a', reason: 'r' })).toThrow(/already open/);
    expect(cam.cancel('p/other', 'a')).toBe(false);
    expect(cam.cancel('p/c', 'a')).toBe(true);
    expect(cam.pending('p/c')).toEqual([]);
  });

  describe('countdownSeconds', () => {
    it('is checked, kept on the stored ask, and survives a restart', () => {
      const t = setup(dir);
      t.devices.push({ id: 'ph', name: 'Pixel', kind: 'phone', online: false, lastSeen: null, abilities: ['capture'] });
      const cam = t.make();
      for (const bad of [-1, 31, 2.5, '3', true]) {
        expect(() => cam.ask('p/c', 's1', { id: 'x', reason: 'r', countdownSeconds: bad })).toThrow(/countdownSeconds must be a whole number from 0 to 30/);
      }
      cam.ask('p/c', 's1', { id: 'a', reason: 'r', countdownSeconds: 5 });
      cam.ask('p/c', 's1', { id: 'b', reason: 'r', countdownSeconds: 0 });
      cam.ask('p/c', 's1', { id: 'c', reason: 'r' });
      const kept = t.make().pending('p/c');
      expect(kept.map((a) => a.countdownSeconds)).toEqual([5, 0, undefined]);
    });

    const deliver = async (abilities: string[], countdownSeconds?: number) => {
      const t = setup(fs.mkdtempSync(path.join(dir, 'd-')));
      t.devices.push({ id: 'ph', name: 'Pixel', kind: 'phone', online: true, lastSeen: null, abilities });
      t.setReply(async () => {
        throw new RpError('CAPABILITY_FAILED', 'gone', { reason: 'device-offline' } as never);
      });
      t.make().ask('p/c', 's1', { id: 'a', reason: 'r', ...(countdownSeconds !== undefined ? { countdownSeconds } : {}) });
      await flush();
      return t.calls[0]!.body as Record<string, unknown>;
    };

    it('goes in capture.take to a phone offering capture-countdown', async () => {
      expect(await deliver(['capture', 'capture-countdown'], 10)).toMatchObject({ kind: 'photo', countdownSeconds: 10 });
      expect(await deliver(['capture', 'capture-countdown'], 0)).toMatchObject({ countdownSeconds: 0 });
      expect(await deliver(['capture', 'capture-countdown'])).not.toHaveProperty('countdownSeconds');
    });

    it('is left out for a phone without the marker (its decoding is strict)', async () => {
      const body = await deliver(['capture'], 10);
      expect(body).toMatchObject({ kind: 'photo', reason: 'r' });
      expect(body).not.toHaveProperty('countdownSeconds');
    });
  });

  describe('capture (awaited)', () => {
    const ctx = (trigger: ActionContext['trigger'] = { kind: 'sandbox', runId: 'r' }): ActionContext => ({ packId: 'p', characterId: 'c', sessionId: 's1', packRoot: '/x', trigger });

    it('resolves with the photo, and camera-taken still fires', async () => {
      const t = setup(dir);
      t.devices.push({ id: 'pc', name: 'PC', kind: 'desktop', online: true, lastSeen: null, abilities: ['webcam', 'ui'] });
      const cam = t.make();
      const p = cam.capture('p/c', 's1', { reason: 'Show me' }, ctx());
      const [a] = cam.pending('p/c');
      expect(a!.id).toMatch(/^capture:/);
      expect(Date.parse(a!.expiresAt) - Date.parse(a!.createdAt)).toBe(5 * 60_000);
      t.setReply(async () => ({ source: 'home', path: 'webcam/a.jpg' }));
      await cam.onNotifyAction(`camera-take:${a!.requestId}`);
      expect(await p).toMatchObject({ asset: { path: 'webcam/a.jpg' }, kind: 'photo', device: 'pc' });
      expect(t.events.map((e) => e.name)).toEqual(['camera-taken']);
    });

    it('resolves { declined } on "Not now" and { expired } on cancel', async () => {
      const t = setup(dir);
      t.devices.push({ id: 'pc', name: 'PC', kind: 'desktop', online: true, lastSeen: null, abilities: ['webcam'] });
      const cam = t.make();
      const p = cam.capture('p/c', 's1', { reason: 'r' }, ctx());
      await cam.onNotifyAction(`camera-decline:${cam.pending('p/c')[0]!.requestId}`);
      expect(await p).toEqual({ declined: true });
      const q = cam.capture('p/c', 's1', { reason: 'r' }, ctx());
      expect(cam.cancel('p/c', cam.pending('p/c')[0]!.id)).toBe(true);
      expect(await q).toEqual({ expired: true });
    });

    it('resolves { expired } after timeoutMs (capped at 9 minutes) and withdraws the ask', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const t = setup(dir);
      t.devices.push({ id: 'ph', name: 'Pixel', kind: 'phone', online: false, lastSeen: null, abilities: ['capture'] });
      const cam = t.make();
      let out: unknown;
      void cam.capture('p/c', 's1', { reason: 'r', timeoutMs: 60 * 60_000 }, ctx()).then((r) => (out = r));
      await vi.advanceTimersByTimeAsync(9 * 60_000 - 1);
      expect(out).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2);
      expect(out).toEqual({ expired: true });
      expect(t.events.map((e) => e.name)).toEqual(['camera-expired']);
      expect(cam.pending('p/c')).toEqual([]);
    });

    it("goes to the event trigger's device by default, through sdk.camera.capture", async () => {
      const t = setup(dir);
      t.devices.push({ id: 'pc', name: 'PC', kind: 'desktop', online: true, lastSeen: null, abilities: ['webcam'] });
      t.devices.push({ id: 'ph', name: 'Pixel', kind: 'phone', online: false, lastSeen: null, abilities: ['capture'] });
      const cam = t.make();
      const handler = new CameraHandler(cam);
      const trig = { kind: 'event', subscriptionId: 'sub', event: 'todo-ticked', device: 'ph' } as const;
      const p = handler.invoke('capture', [{ reason: 'r' }], ctx(trig));
      expect(cam.pending('p/c')).toMatchObject([{ device: 'ph', target: 'ph' }]);
      void handler.invoke('capture', [{ reason: 'r', device: 'pc' }], ctx(trig));
      void handler.invoke('capture', [{ reason: 'r' }], ctx({ kind: 'event', subscriptionId: 'sub', event: 'x' }));
      expect(cam.pending('p/c').map((a) => a.target)).toEqual(['ph', 'pc', 'pc']);
      cam.cancel('p/c', cam.pending('p/c')[0]!.id);
      expect(await p).toEqual({ expired: true });
    });
  });
});
