import { describe, expect, it, vi } from 'vitest';
import type { HostEvent, Json, ToysSettings, ToysStatus } from '@rp/shared';
import { RpError } from '@rp/shared';
import { drivingRefuses } from '@rp/companion-protocol';
import type { PhoneEvent } from '../companion/gateway.js';
import { PHONE_TOY_EVENT_MAX_AGE_MS, ToysRouter, tagDesktopToyEvent } from './toys-router.js';
import type { DesktopToys, PhoneToysGateway } from './toys-router.js';

const ctx = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } as const };

const HUSH = { id: 'bp:0', name: 'Lovense Hush', features: ['vibrate'] };

/** A stand-in for `ToysHandler` (Intiface) that records what it was asked. */
function fakeDesktop(opts: { enabled?: boolean; devices?: typeof HUSH[]; fail?: RpError } = {}) {
  const calls: Array<{ method: string; args: Json[] }> = [];
  const devices = opts.devices ?? [HUSH];
  const status: ToysStatus = { enabled: opts.enabled ?? true, connected: opts.enabled ?? true, serverName: 'Intiface', serverUrl: 'ws://127.0.0.1:12345', maxStrength: 0.5, maxDurationMs: 60_000, devices, playing: 0 };
  const desktop: DesktopToys & { calls: typeof calls; stopAll: ReturnType<typeof vi.fn> } = {
    calls,
    async invoke(method, args) {
      calls.push({ method, args });
      if (opts.fail) throw opts.fail;
      const o = (args[0] ?? {}) as Record<string, Json>;
      const named = (o['device'] ? devices.filter((d) => d.id === o['device'] || d.name.toLowerCase().includes(String(o['device']).toLowerCase())) : devices).map((d) => ({ id: d.id, name: d.name }));
      if (o['device'] && named.length === 0) throw new RpError('NOT_FOUND', `No toy matches "${String(o['device'])}"`);
      switch (method) {
        case 'list':
          return devices as unknown as Json;
        case 'vibrate':
          return { id: 'd1', devices: named, strength: Math.min(Number(o['strength']), 0.5), durationMs: o['durationMs'] as number, clamped: Number(o['strength']) > 0.5 } as unknown as Json;
        case 'pattern':
          return { id: 'd2', devices: devices.map((d) => ({ id: d.id, name: d.name })), steps: args[0]!, plays: 1, durationMs: 700, clamped: false } as unknown as Json;
        case 'stop': {
          const which = typeof args[0] === 'string' ? devices.filter((d) => d.id === args[0] || d.name.includes(String(args[0]))) : devices;
          if (typeof args[0] === 'string' && which.length === 0) throw new RpError('NOT_FOUND', 'no such toy');
          return { stopped: which.map((d) => ({ id: d.id, name: d.name })) } as unknown as Json;
        }
      }
      return null;
    },
    status: async () => status,
    stopAll: vi.fn(async () => ({ cancelled: 1, sent: true })),
    connect: async () => status,
    applySettings: vi.fn(async () => undefined),
    dispose: vi.fn(async () => undefined),
  };
  return desktop;
}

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

function setup(o: { desktop?: Parameters<typeof fakeDesktop>[0]; gateway?: Parameters<typeof fakeGateway>[0] | null; settings?: Partial<ToysSettings>; now?: number } = {}) {
  const desktop = fakeDesktop(o.desktop);
  const gateway = o.gateway === null ? undefined : fakeGateway(o.gateway);
  const events: HostEvent[] = [];
  let settings: ToysSettings = { enabled: o.desktop?.enabled ?? true, serverUrl: 'ws://x', maxStrength: 0.5, maxDurationMs: 60_000, ...o.settings };
  const router = new ToysRouter({ desktop, gateway: () => gateway, settings: async () => settings, emit: (e) => events.push(e), now: () => o.now ?? 1_000_000 });
  if (gateway) router.attach(gateway);
  return { router, desktop, gateway, events, setSettings: (s: Partial<ToysSettings>) => (settings = { ...settings, ...s }) };
}

describe('ToysRouter: routing', () => {
  it('list() without a device merges the Intiface toys and the phone toys, each with its transport and a phone: id', async () => {
    const { router } = setup();
    const list = (await router.invoke('list', [], ctx)) as unknown as Array<Record<string, unknown>>;
    expect(list).toEqual([
      { ...HUSH, transport: 'desktop' },
      { id: 'phone:a1b2c3', name: 'Lovense Lush', features: ['vibrate'], transport: 'phone', device: 'Pixel', battery: 80 },
    ]);
  });

  it('list({ device: "phone" }) asks only the phone; { device: "desktop" } only Intiface', async () => {
    const { router, desktop, gateway } = setup();
    const phone = (await router.invoke('list', [{ device: 'phone' }], ctx)) as unknown as Array<{ id: string }>;
    expect(phone.map((d) => d.id)).toEqual(['phone:a1b2c3']);
    expect(desktop.calls).toEqual([]);
    const pc = (await router.invoke('list', [{ device: 'desktop' }], ctx)) as unknown as Array<{ id: string }>;
    expect(pc.map((d) => d.id)).toEqual(['bp:0']);
    expect(gateway!.calls.map((c) => c.method)).toEqual(['list']);
  });

  it('with Intiface switched off, no device means the phone toys only', async () => {
    const { router, desktop } = setup({ desktop: { enabled: false } });
    const r = (await router.invoke('vibrate', [{ strength: 0.3, durationMs: 1000 }], ctx)) as Record<string, unknown>;
    expect(desktop.calls).toEqual([]);
    expect(r['devices']).toEqual([{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }]);
  });

  it('vibrate on a phone: id sends the bare toy id and the desktop caps with the call', async () => {
    const { router, gateway, desktop } = setup({ settings: { maxStrength: 0.4, maxDurationMs: 5000 } });
    const r = (await router.invoke('vibrate', [{ strength: 0.9, durationMs: 20_000, device: 'phone:a1b2c3' }], ctx)) as Record<string, unknown>;
    expect(desktop.calls).toEqual([]);
    expect(gateway!.calls).toEqual([{ device: 'dev-1', method: 'vibrate', args: { characterRef: 'p/c', strength: 0.9, durationMs: 20_000, caps: { maxStrength: 0.4, maxDurationMs: 5000 }, toy: 'a1b2c3' } }]);
    expect(r).toMatchObject({ id: 'p1', strength: 0.4, durationMs: 5000, clamped: true, devices: [{ id: 'phone:a1b2c3', transport: 'phone' }] });
  });

  it('a name looks in both places and plays wherever it matches', async () => {
    const { router, desktop, gateway } = setup();
    const r = (await router.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'lush' }], ctx)) as Record<string, unknown>;
    expect(desktop.calls.map((c) => c.method)).toEqual(['vibrate']);
    expect(gateway!.calls[0]!.args['toy']).toBe('lush');
    expect(r['devices']).toEqual([{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }]);
    expect(r['skipped']).toEqual([expect.objectContaining({ transport: 'desktop', reason: 'not_found' })]);
    await expect(router.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'nothing' }], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('no device drives both; pattern runs on the phone with its steps', async () => {
    const { router, gateway } = setup();
    const steps = [{ strength: 0.5, durationMs: 300 }, { strength: 0, durationMs: 400 }];
    const r = (await router.invoke('pattern', [steps, { repeat: 3 }], ctx)) as Record<string, unknown>;
    expect(gateway!.calls[0]).toMatchObject({ method: 'pattern', args: { steps, repeat: 3, caps: { maxStrength: 0.5, maxDurationMs: 60_000 } } });
    expect((r['devices'] as Array<{ transport: string }>).map((d) => d.transport)).toEqual(['desktop', 'phone']);
    expect(r['durationMs']).toBe(900);
  });

  it('an offline phone fails a phone call with device-offline; no toys anywhere says so', async () => {
    const { router } = setup({ gateway: { online: false } });
    await expect(router.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'phone' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'device-offline' } });
    const none = setup({ desktop: { enabled: false }, gateway: null });
    await expect(none.router.invoke('list', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'disabled' } });
  });

  it('keeps the old stop(device) form and adds stop({ device })', async () => {
    const { router, gateway } = setup();
    expect(await router.invoke('stop', ['bp:0'], ctx)).toEqual({ stopped: [{ id: 'bp:0', name: 'Lovense Hush', transport: 'desktop' }] });
    expect(await router.invoke('stop', [{ device: 'phone' }], ctx)).toEqual({ stopped: [{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }] });
    expect(gateway!.calls.at(-1)).toMatchObject({ method: 'stop', args: {} });
  });
});

describe('ToysRouter: driving', () => {
  it('refuses vibrate and pattern on the phone with reason driving; stop, list and status still work', async () => {
    const { router } = setup({ gateway: { driving: true } });
    await expect(router.invoke('vibrate', [{ strength: 0.2, durationMs: 1000, device: 'phone' }], ctx)).rejects.toMatchObject({ code: 'PERMISSION_DENIED', details: { reason: 'driving' } });
    await expect(router.invoke('pattern', [[{ strength: 0.2, durationMs: 100 }], { device: 'phone' }], ctx)).rejects.toMatchObject({ details: { reason: 'driving' } });
    expect(await router.invoke('stop', [{ device: 'phone' }], ctx)).toMatchObject({ stopped: [{ id: 'phone:a1b2c3' }] });
    expect(await router.invoke('list', [{ device: 'phone' }], ctx)).toHaveLength(1);
    expect(await router.invoke('status', [{ device: 'phone' }], ctx)).toMatchObject({ connected: true, transport: 'phone' });
  });

  it('without a device, the desktop toys still play and the phone part is reported as skipped (driving)', async () => {
    const { router } = setup({ gateway: { driving: true } });
    const r = (await router.invoke('vibrate', [{ strength: 0.2, durationMs: 1000 }], ctx)) as Record<string, unknown>;
    expect(r['devices']).toEqual([{ id: 'bp:0', name: 'Lovense Hush', transport: 'desktop' }]);
    expect(r['skipped']).toEqual([expect.objectContaining({ transport: 'phone', device: 'Pixel', reason: 'driving' })]);
  });

  it('the protocol keeps list allowed while driving', () => {
    expect(drivingRefuses('toys', 'list')).toBe(false);
    expect(drivingRefuses('toys', 'status')).toBe(false);
    expect(drivingRefuses('toys', 'stop')).toBe(false);
    expect(drivingRefuses('toys', 'vibrate')).toBe(true);
    expect(drivingRefuses('toys', 'pattern')).toBe(true);
  });
});

describe('ToysRouter: status', () => {
  it('merges both places, never fails, and reports the stricter of the two caps for the phone', async () => {
    const { router } = setup({ gateway: { caps: { maxStrength: 0.3, maxDurationMs: 120_000 } } });
    const s = (await router.invoke('status', [], ctx)) as Record<string, unknown>;
    expect(s).toMatchObject({ enabled: true, connected: true, playing: 1, maxStrength: 0.5, desktop: { connected: true, serverName: 'Intiface' } });
    expect((s['devices'] as Array<{ id: string; transport: string }>).map((d) => [d.id, d.transport])).toEqual([['bp:0', 'desktop'], ['phone:a1b2c3', 'phone']]);
    expect(s['phones']).toEqual([expect.objectContaining({ device: 'Pixel', connected: true, maxStrength: 0.3, maxDurationMs: 60_000 })]);
    expect(s).not.toHaveProperty('transport');
  });

  it('is connected with only phone toys, and fine with no gateway at all', async () => {
    const phoneOnly = setup({ desktop: { enabled: false } });
    expect(await phoneOnly.router.invoke('status', [], ctx)).toMatchObject({ enabled: true, connected: true });
    const none = setup({ gateway: null, desktop: { enabled: false } });
    expect(await none.router.invoke('status', [{ device: 'phone' }], ctx)).toMatchObject({ enabled: false, connected: false, devices: [], transport: 'phone' });
  });
});

describe('ToysRouter: the global stop', () => {
  it('stopAll stops Intiface and every connected phone, and never throws', async () => {
    const { router, desktop, gateway } = setup();
    desktop.stopAll.mockRejectedValueOnce(new Error('boom'));
    const r = await router.stopAll();
    expect(desktop.stopAll).toHaveBeenCalled();
    expect(gateway!.calls).toEqual([{ device: 'dev-1', method: 'stop', args: {} }]);
    expect(r.phones).toBe(1);
  });

  it('stop() with no device is the global stop for both', async () => {
    const { router, gateway } = setup();
    const r = (await router.invoke('stop', [], ctx)) as { stopped: Array<{ id: string }> };
    expect(r.stopped.map((d) => d.id)).toEqual(['bp:0', 'phone:a1b2c3']);
    expect(gateway!.calls.map((c) => c.method)).toEqual(['stop']);
  });

  it('tighter caps in Settings stop what the phones play; looser ones do not', async () => {
    const { router, gateway, setSettings } = setup();
    await router.applySettings();
    setSettings({ maxStrength: 0.8 });
    await router.applySettings();
    expect(gateway!.calls).toEqual([]);
    setSettings({ maxStrength: 0.2 });
    await router.applySettings();
    expect(gateway!.calls.map((c) => c.method)).toEqual(['stop']);
  });

  it('dispose stops the phone toys as well', async () => {
    const { router, desktop, gateway } = setup();
    await router.dispose();
    expect(desktop.dispose).toHaveBeenCalled();
    expect(gateway!.calls.map((c) => c.method)).toEqual(['stop']);
  });
});

describe('ToysRouter: events', () => {
  it('desktop events get transport "desktop" without losing their fields', () => {
    const e = tagDesktopToyEvent({ name: 'toy-connected', data: { server: 'Intiface', devices: [HUSH] } as unknown as Json, at: 'x' });
    expect(e.data).toEqual({ server: 'Intiface', devices: [{ ...HUSH, transport: 'desktop' }], transport: 'desktop' });
    expect(tagDesktopToyEvent({ name: 'toy-disconnected', data: { reason: 'gone' }, at: 'x' }).data).toEqual({ reason: 'gone', transport: 'desktop' });
    const other = { name: 'safe-stop' as const, data: {}, at: 'x' };
    expect(tagDesktopToyEvent(other)).toBe(other);
  });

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
    const { router, gateway, events } = setup();
    await router.invoke('list', [{ device: 'phone' }], ctx);
    gateway!.drop();
    expect(events).toEqual([
      { name: 'toy-disconnected', data: { reason: 'phone-offline', transport: 'phone', device: 'Pixel', devices: [{ id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel' }] }, at: new Date(1_000_000).toISOString() },
    ]);
    gateway!.drop();
    expect(events).toHaveLength(1);
  });
});

describe('ToysRouter: per-toy caps', () => {
  const capped = [
    { id: 'a1b2c3', name: 'Lovense Lush', features: ['vibrate'], caps: { maxStrength: 0.2, maxDurationMs: 600_000 } },
    { id: 'd4e5f6', name: 'Lovense Hush', features: ['vibrate'], caps: { maxStrength: 0.9, maxDurationMs: 5000 } },
  ];

  it('list() and status() report each phone toy\'s caps lowered by the desktop\'s, and pass the desktop toys\' caps through', async () => {
    const desktopCapped = { ...HUSH, caps: { maxStrength: 0.3, maxDurationMs: 60_000 } };
    const { router } = setup({ desktop: { devices: [desktopCapped] }, gateway: { toys: capped } });
    const list = (await router.invoke('list', [], ctx)) as unknown as Array<{ id: string; caps?: unknown }>;
    expect(list.map((d) => [d.id, d.caps])).toEqual([
      ['bp:0', { maxStrength: 0.3, maxDurationMs: 60_000 }],
      ['phone:a1b2c3', { maxStrength: 0.2, maxDurationMs: 60_000 }],
      ['phone:d4e5f6', { maxStrength: 0.5, maxDurationMs: 5000 }],
    ]);
    const status = (await router.invoke('status', [], ctx)) as unknown as { devices: Array<{ id: string; caps?: unknown }> };
    expect(status.devices.find((d) => d.id === 'phone:d4e5f6')?.caps).toEqual({ maxStrength: 0.5, maxDurationMs: 5000 });
  });

  it('a phone that does not report caps (an older app) gets none rather than a guess', async () => {
    const { router } = setup();
    const list = (await router.invoke('list', [{ device: 'phone' }], ctx)) as unknown as Array<Record<string, unknown>>;
    expect(list[0]).not.toHaveProperty('caps');
  });

  it('a playback lists each toy with its caps; clamped comes from whichever place clamped', async () => {
    const { router, gateway } = setup({
      desktop: { enabled: false },
      gateway: { toys: capped },
    });
    // The fake phone answers with each toy's caps in the result, as the app does.
    const call = gateway!.call.bind(gateway);
    gateway!.call = async (device, ability, method, args, t) => {
      const r = (await call(device, ability, method, args, t)) as Record<string, unknown>;
      if (method !== 'vibrate') return r;
      return { ...r, toys: (r['toys'] as Array<Record<string, unknown>>).map((x) => ({ ...x, caps: capped.find((c) => c.id === x['id'])!.caps })), strength: 0.2, clamped: true };
    };
    const r = (await router.invoke('vibrate', [{ strength: 0.4, durationMs: 1000, device: 'phone' }], ctx)) as Record<string, unknown>;
    expect(r['clamped']).toBe(true);
    expect(r['devices']).toEqual([
      { id: 'phone:a1b2c3', name: 'Lovense Lush', transport: 'phone', device: 'Pixel', caps: { maxStrength: 0.2, maxDurationMs: 60_000 } },
      { id: 'phone:d4e5f6', name: 'Lovense Hush', transport: 'phone', device: 'Pixel', caps: { maxStrength: 0.5, maxDurationMs: 5000 } },
    ]);
  });
});
