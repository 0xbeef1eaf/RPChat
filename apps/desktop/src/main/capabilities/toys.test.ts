import { describe, expect, it } from 'vitest';
import type { HostEvent, ToysSettings } from '@rp/shared';
import { DEFAULT_TOYS_SETTINGS, RpError } from '@rp/shared';
import { mergeSettings } from '@rp/core';
import { drivingRefuses } from '@rp/companion-protocol';
import type { PhoneEvent } from '../companion/gateway.js';
import { PHONE_TOY_EVENT_MAX_AGE_MS, ToysHandler } from './toys.js';
import type { PhoneToysGateway } from './toys.js';

const ctx = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } as const };

/** A stand-in for `CompanionGateway` with one phone that has toys, honouring the driving guard like the real one. */
function fakeGateway(opts: { online?: boolean; driving?: boolean; toys?: Array<Record<string, unknown>>; caps?: { maxStrength: number; maxDurationMs: number } } = {}) {
  const calls: Array<{ device: string; method: string; args: Record<string, unknown> }> = [];
  const eventListeners = new Set<(e: PhoneEvent) => void>();
  const connListeners = new Set<(d: { id: string; name: string }, online: boolean) => void>();
  const phone = { id: 'dev-1', name: 'Pixel', online: opts.online ?? true, abilities: ['toys'] };
  const toys = opts.toys ?? [{ id: 'a1b2c3', name: 'Lovense Lush', features: ['vibrate'], battery: 80 }];
  const g: PhoneToysGateway & { calls: typeof calls; fire(e: PhoneEvent): void; drop(): void; phone: typeof phone } = {
    calls,
    phone,
    async call(device, ability, method, args) {
      if (device !== 'phone' && device !== phone.id && device !== phone.name) throw new RpError('CAPABILITY_FAILED', 'No phone', { reason: 'no-device' });
      if (!phone.online) throw new RpError('CAPABILITY_FAILED', 'Pixel is offline', { reason: 'device-offline', lastSeen: null });
      if (opts.driving && drivingRefuses(ability, method)) throw new RpError('PERMISSION_DENIED', 'driving', { reason: 'driving', device: phone.id });
      calls.push({ device, method, args });
      const pick = typeof args['toy'] === 'string' ? toys.filter((t) => t['id'] === args['toy'] || String(t['name']).toLowerCase().includes(String(args['toy']).toLowerCase())) : toys;
      if (typeof args['toy'] === 'string' && pick.length === 0) throw new RpError('NOT_FOUND', 'no toy on the phone');
      const named = pick.map((t) => ({ id: t['id'], name: t['name'] }));
      const caps = (args['caps'] ?? { maxStrength: 1, maxDurationMs: 600_000 }) as { maxStrength: number; maxDurationMs: number };
      const phoneCaps = opts.caps ?? { maxStrength: 1, maxDurationMs: 600_000 };
      switch (method) {
        case 'list':
          return { toys };
        case 'status':
          return { toys, playing: 1, maxStrength: phoneCaps.maxStrength, maxDurationMs: phoneCaps.maxDurationMs };
        case 'vibrate': {
          const strength = Math.min(args['strength'] as number, caps.maxStrength, phoneCaps.maxStrength);
          return { id: 'p1', toys: named, strength, durationMs: Math.min(args['durationMs'] as number, caps.maxDurationMs), clamped: strength < (args['strength'] as number) };
        }
        case 'pattern':
          return { id: 'p2', toys: named, steps: args['steps'], plays: 1, durationMs: 900, clamped: false };
        case 'stop':
          return { stopped: named };
      }
      return null;
    },
    onlineWith: () => (phone.online ? [{ id: phone.id, name: phone.name }] : []),
    device: (d) => (d === 'phone' || d === phone.id || d === phone.name ? { ...phone } : undefined),
    onPhoneEvent: (l) => {
      eventListeners.add(l);
      return () => eventListeners.delete(l);
    },
    onConnectionChange: (l) => {
      connListeners.add(l);
      return () => connListeners.delete(l);
    },
    fire: (e) => eventListeners.forEach((l) => l(e)),
    drop: () => {
      phone.online = false;
      connListeners.forEach((l) => l({ id: phone.id, name: phone.name }, false));
    },
  };
  return g;
}

function setup(o: { gateway?: Parameters<typeof fakeGateway>[0] | null; settings?: Partial<ToysSettings>; now?: number } = {}) {
  const gateway = o.gateway === null ? undefined : fakeGateway(o.gateway);
  const events: HostEvent[] = [];
  let settings: ToysSettings = { ...DEFAULT_TOYS_SETTINGS, ...o.settings };
  const handler = new ToysHandler({ gateway: () => gateway, settings: async () => settings, emit: (e) => events.push(e), now: () => o.now ?? 1_000_000 });
  if (gateway) handler.attach(gateway);
  return { handler, gateway, events, setSettings: (s: Partial<ToysSettings>) => (settings = { ...settings, ...s }) };
}

describe('settings.toys migration and clamping', () => {
  it('defaults to safe caps, clamps out-of-range values, and drops legacy desktop fields', () => {
    expect(mergeSettings(undefined).toys).toEqual({ maxStrength: 0.5, maxDurationMs: 60_000 });
    const legacy = { enabled: true, connection: 'builtin', serverUrl: 'ws://127.0.0.1:12345', pairedDevices: ['Lovense Hush'], maxStrength: 7, maxDurationMs: -5 };
    expect(mergeSettings({ toys: legacy as unknown as ToysSettings }).toys).toEqual({ maxStrength: 1, maxDurationMs: 1000 });
  });
});

describe('ToysHandler: routing', () => {
  it('list() returns the phone toys with transport phone and phone: ids', async () => {
    const { handler } = setup();
    const list = (await handler.invoke('list', [], ctx)) as unknown as Array<Record<string, unknown>>;
    expect(list).toEqual([{ id: 'phone:a1b2c3', name: 'Lovense Lush', features: ['vibrate'], transport: 'phone', device: 'Pixel', battery: 80 }]);
  });

  it('list({ device: "phone" }) asks the phone; name filters match across connected phones', async () => {
    const { handler, gateway } = setup();
    const phone = (await handler.invoke('list', [{ device: 'phone' }], ctx)) as unknown as Array<{ id: string }>;
    expect(phone.map((d) => d.id)).toEqual(['phone:a1b2c3']);
    const named = (await handler.invoke('list', [{ device: 'lush' }], ctx)) as unknown as Array<{ id: string }>;
    expect(named.map((d) => d.id)).toEqual(['phone:a1b2c3']);
    const none = (await handler.invoke('list', [{ device: 'nothing' }], ctx)) as unknown as Array<{ id: string }>;
    expect(none).toEqual([]);
    expect(gateway!.calls.map((c) => c.method)).toEqual(['list', 'list', 'list']);
  });

  it('vibrate on a phone: id sends the bare toy id and the desktop caps with the call', async () => {
    const { handler, gateway } = setup({ settings: { maxStrength: 0.4, maxDurationMs: 5000 } });
    const r = (await handler.invoke('vibrate', [{ strength: 0.9, durationMs: 20_000, device: 'phone:a1b2c3' }], ctx)) as Record<string, unknown>;
    expect(gateway!.calls).toEqual([{ device: 'dev-1', method: 'vibrate', args: { characterRef: 'p/c', strength: 0.9, durationMs: 20_000, caps: { maxStrength: 0.4, maxDurationMs: 5000 }, toy: 'a1b2c3' } }]);
    expect(r).toMatchObject({ id: 'p1', strength: 0.4, durationMs: 5000, clamped: true, devices: [{ id: 'phone:a1b2c3', transport: 'phone', device: 'Pixel' }] });
  });

  it('a name looks across connected phones and throws NOT_FOUND when nothing matches', async () => {
    const { handler, gateway } = setup();
    const r = (await handler.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'lush' }], ctx)) as Record<string, unknown>;
    expect(gateway!.calls[0]!.args['toy']).toBe('lush');
    expect(r['devices']).toEqual([{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }]);
    await expect(handler.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'nothing' }], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('pattern runs on the phone with its steps, repeat, and desktop caps', async () => {
    const { handler, gateway } = setup();
    const steps = [{ strength: 0.5, durationMs: 300 }, { strength: 0, durationMs: 400 }];
    const r = (await handler.invoke('pattern', [steps, { repeat: 3 }], ctx)) as Record<string, unknown>;
    expect(gateway!.calls[0]).toMatchObject({ method: 'pattern', args: { steps, repeat: 3, caps: { maxStrength: 0.5, maxDurationMs: 60_000 } } });
    expect((r['devices'] as Array<{ transport: string }>).map((d) => d.transport)).toEqual(['phone']);
    expect(r['durationMs']).toBe(900);
  });

  it('validates vibrate and pattern arguments before calling the phone', async () => {
    const { handler, gateway } = setup();
    await expect(handler.invoke('vibrate', [{ strength: 2, durationMs: 1000 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('vibrate', [{ strength: 0.5, durationMs: 0 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('pattern', [[], {}], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('pattern', [[{ strength: -1, durationMs: 100 }], {}], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('pattern', [[{ strength: 0.5, durationMs: 100 }], { repeat: 0 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(gateway!.calls).toEqual([]);
  });

  it('an offline phone fails a phone call with device-offline; no phones available says disabled', async () => {
    const { handler } = setup({ gateway: { online: false } });
    await expect(handler.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'phone' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'device-offline' } });
    const none = setup({ gateway: null });
    await expect(none.handler.invoke('list', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'disabled' } });
  });

  it('supports both stop(device) and stop({ device })', async () => {
    const { handler, gateway } = setup();
    expect(await handler.invoke('stop', ['phone:a1b2c3'], ctx)).toEqual({ stopped: [{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }] });
    expect(await handler.invoke('stop', [{ device: 'phone' }], ctx)).toEqual({ stopped: [{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }] });
    expect(gateway!.calls.at(-1)).toMatchObject({ method: 'stop', args: {} });
  });
});

describe('ToysHandler: driving', () => {
  it('refuses vibrate and pattern on the phone with reason driving; stop, list and status still work', async () => {
    const { handler } = setup({ gateway: { driving: true } });
    await expect(handler.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'phone' }], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { reason: 'driving' } });
    await expect(handler.invoke('pattern', [[{ strength: 0.2, durationMs: 100 }], { device: 'phone' }], ctx)).rejects.toMatchObject({ details: { reason: 'driving' } });
    expect(await handler.invoke('stop', [{ device: 'phone' }], ctx)).toMatchObject({ stopped: [{ id: 'phone:a1b2c3' }] });
    expect(await handler.invoke('list', [{ device: 'phone' }], ctx)).toHaveLength(1);
    expect(await handler.invoke('status', [{ device: 'phone' }], ctx)).toMatchObject({ connected: true, transport: 'phone' });
  });

  it('the protocol keeps list allowed while driving', () => {
    expect(drivingRefuses('toys', 'list')).toBe(false);
    expect(drivingRefuses('toys', 'status')).toBe(false);
    expect(drivingRefuses('toys', 'stop')).toBe(false);
    expect(drivingRefuses('toys', 'vibrate')).toBe(true);
    expect(drivingRefuses('toys', 'pattern')).toBe(true);
  });
});

describe('ToysHandler: status', () => {
  it('reports connected phones and the stricter of desktop and phone caps, and never fails', async () => {
    const { handler } = setup({ gateway: { caps: { maxStrength: 0.3, maxDurationMs: 120_000 } } });
    const s = await handler.status();
    expect(s).toMatchObject({ enabled: true, connected: true, playing: 1, maxStrength: 0.5, maxDurationMs: 60_000 });
    expect(s.devices.map((d) => [d.id, d.transport])).toEqual([['phone:a1b2c3', 'phone']]);
    expect(s.phones).toEqual([expect.objectContaining({ device: 'Pixel', connected: true, maxStrength: 0.3, maxDurationMs: 60_000 })]);
    expect(s).not.toHaveProperty('transport');
  });

  it('is fine with no gateway or offline phones', async () => {
    const none = setup({ gateway: null });
    expect(await none.handler.status()).toEqual({ enabled: false, connected: false, maxStrength: 0.5, maxDurationMs: 60_000, devices: [], playing: 0, phones: [] });
    expect(await none.handler.invoke('status', [{ device: 'phone' }], ctx)).toMatchObject({ enabled: false, connected: false, devices: [], transport: 'phone' });
  });
});

describe('ToysHandler: the global stop', () => {
  it('stopAll stops every connected phone and never throws', async () => {
    const { handler, gateway } = setup();
    const r = await handler.stopAll();
    expect(gateway!.calls).toEqual([{ device: 'dev-1', method: 'stop', args: {} }]);
    expect(r).toEqual({ stopped: 1, phones: 1 });
  });

  it('stop() with no device stops every connected phone', async () => {
    const { handler, gateway } = setup();
    const r = (await handler.invoke('stop', [], ctx)) as { stopped: Array<{ id: string }> };
    expect(r.stopped.map((d) => d.id)).toEqual(['phone:a1b2c3']);
    expect(gateway!.calls.map((c) => c.method)).toEqual(['stop']);
  });

  it('tighter caps in Settings stop what the phones play; looser ones do not', async () => {
    const { handler, gateway, setSettings } = setup();
    await handler.applySettings();
    setSettings({ maxStrength: 0.8 });
    await handler.applySettings();
    expect(gateway!.calls).toEqual([]);
    setSettings({ maxStrength: 0.2 });
    await handler.applySettings();
    expect(gateway!.calls.map((c) => c.method)).toEqual(['stop']);
  });

  it('dispose stops the phone toys', async () => {
    const { handler, gateway } = setup();
    await handler.dispose();
    expect(gateway!.calls.map((c) => c.method)).toEqual(['stop']);
  });
});

describe('ToysHandler: events', () => {
  it('phone toy events become toy-connected / toy-disconnected with transport "phone" and the device', () => {
    const { gateway, events } = setup();
    gateway!.fire({ device: { id: 'dev-1', name: 'Pixel' }, name: 'toy-connected', data: { id: 'a1b2c3', label: 'Lovense Lush', features: ['vibrate'] }, at: 1_000_000 });
    gateway!.fire({ device: { id: 'dev-1', name: 'Pixel' }, name: 'toy-disconnected', data: { id: 'a1b2c3', label: 'Lovense Lush', reason: 'lost' }, at: 1_000_000 });
    expect(events.map((e) => [e.name, e.data])).toEqual([
      ['toy-connected', { server: 'Pixel', devices: [{ id: 'phone:a1b2c3', name: 'Lovense Lush', features: ['vibrate'], transport: 'phone', device: 'Pixel' }], transport: 'phone', device: 'Pixel' }],
      ['toy-disconnected', { reason: 'lost', transport: 'phone', device: 'Pixel', devices: [{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }] }],
    ]);
  });

  it('drops toy events the phone queued long ago, and other phone events', () => {
    const { gateway, events } = setup();
    gateway!.fire({ device: { id: 'dev-1', name: 'Pixel' }, name: 'toy-connected', data: { id: 'a1b2c3', label: 'Lush', features: [] }, at: 1_000_000 - PHONE_TOY_EVENT_MAX_AGE_MS - 1 });
    gateway!.fire({ device: { id: 'dev-1', name: 'Pixel' }, name: 'audio-ended', data: { playId: 'x', reason: 'ended' }, at: 1_000_000 });
    expect(events).toEqual([]);
  });

  it('a phone dropping off raises one toy-disconnected (phone-offline) for the toys it had', async () => {
    const { handler, gateway, events } = setup();
    await handler.invoke('list', [{ device: 'phone' }], ctx);
    gateway!.drop();
    expect(events).toEqual([
      { name: 'toy-disconnected', data: { reason: 'phone-offline', transport: 'phone', device: 'Pixel', devices: [{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }] }, at: new Date(1_000_000).toISOString() },
    ]);
    gateway!.drop();
    expect(events).toHaveLength(1);
  });
});

describe('ToysHandler: per-toy caps', () => {
  const capped = [
    { id: 'a1b2c3', name: 'Lovense Lush', features: ['vibrate'], caps: { maxStrength: 0.2, maxDurationMs: 600_000 } },
    { id: 'd4e5f6', name: 'Lovense Hush', features: ['vibrate'], caps: { maxStrength: 0.9, maxDurationMs: 5000 } },
  ];

  it("list() and status() report each phone toy's caps lowered by the desktop's", async () => {
    const { handler } = setup({ gateway: { toys: capped } });
    const list = (await handler.invoke('list', [], ctx)) as unknown as Array<{ id: string; caps?: unknown }>;
    expect(list.map((d) => [d.id, d.caps])).toEqual([
      ['phone:a1b2c3', { maxStrength: 0.2, maxDurationMs: 60_000 }],
      ['phone:d4e5f6', { maxStrength: 0.5, maxDurationMs: 5000 }],
    ]);
    const status = await handler.status();
    expect(status.devices.find((d) => d.id === 'phone:d4e5f6')?.caps).toEqual({ maxStrength: 0.5, maxDurationMs: 5000 });
  });

  it('a phone that does not report caps (an older app) gets none rather than a guess', async () => {
    const { handler } = setup();
    const list = (await handler.invoke('list', [{ device: 'phone' }], ctx)) as unknown as Array<Record<string, unknown>>;
    expect(list[0]).not.toHaveProperty('caps');
  });

  it('a playback lists each toy with its caps; clamped comes from the phone', async () => {
    const { handler, gateway } = setup({ gateway: { toys: capped } });
    // The fake phone answers with each toy's caps in the result, as the app does.
    const call = gateway!.call.bind(gateway);
    gateway!.call = async (device, ability, method, args, t) => {
      const r = (await call(device, ability, method, args, t)) as Record<string, unknown>;
      if (method !== 'vibrate') return r;
      return { ...r, toys: (r['toys'] as Array<Record<string, unknown>>).map((x) => ({ ...x, caps: capped.find((c) => c.id === x['id'])!.caps })), strength: 0.2, clamped: true };
    };
    const r = (await handler.invoke('vibrate', [{ strength: 0.4, durationMs: 1000, device: 'phone' }], ctx)) as Record<string, unknown>;
    expect(r['clamped']).toBe(true);
    expect(r['devices']).toEqual([
      { id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel', caps: { maxStrength: 0.2, maxDurationMs: 60_000 } },
      { id: 'phone:d4e5f6', name: 'Lovense Hush', transport: 'phone', device: 'Pixel', caps: { maxStrength: 0.5, maxDurationMs: 5000 } },
    ]);
  });
});
