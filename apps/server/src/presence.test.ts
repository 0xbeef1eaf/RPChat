import { createStandardRegistry } from '@rp/sdk';
import type { ActionContext, HostEvent, Json, PresenceStatus } from '@rp/shared';
import { describe, expect, it } from 'vitest';
import type { GatewayDevice, PhoneActivity } from './gateway.js';
import { DESKTOP_PRESENCE_STALE_MS, RemoteDesktopHandler, ServerPresenceHandler, ServerPresenceProvider } from './remote-handlers.js';
import { withoutDevice } from './routing.js';

const ctx: ActionContext = { packId: 'p', characterId: 'c', sessionId: 's1', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } };

const DESKTOP_MODULES = ['ui', 'media', 'wallpaper', 'webcam', 'widgets'];
const PHONE_ABILITIES = ['notifications', 'overlay', 'audio', 'capture', 'wallpaper', 'vibrate'];

function desktop(over: Partial<GatewayDevice> = {}): GatewayDevice {
  return { id: 'pc', name: 'Workstation', kind: 'desktop', online: true, lastSeen: null, abilities: DESKTOP_MODULES, ...over };
}

function phone(over: Partial<NonNullable<GatewayDevice['phone']>> = {}, dev: Partial<GatewayDevice> = {}): GatewayDevice {
  return {
    id: 'ph1',
    name: 'Pixel',
    kind: 'phone',
    online: true,
    lastSeen: null,
    abilities: PHONE_ABILITIES,
    phone: { foreground: false, chatVisible: null, screenOn: true, driving: null, onCall: null, headphones: null, nowPlaying: null, battery: null, activeAt: null, ...over },
    ...dev,
  };
}

function setup() {
  let now = Date.parse('2026-12-11T12:00:00Z');
  const state = { devices: [] as GatewayDevice[] };
  const gw = {
    deviceList: () => state.devices,
    presenceDevices: () => [],
    phoneActivity: (): PhoneActivity => ({ active: false, chatVisible: false, lastActiveAt: null }),
    broadcastEvent: () => undefined,
  };
  const provider = new ServerPresenceProvider(() => gw as never, () => now);
  const events: HostEvent[] = [];
  provider.subscribe((e) => events.push(e));
  return { provider, state, events, tick: (ms: number) => (now += ms), handler: new ServerPresenceHandler(provider) };
}

const dev = (st: PresenceStatus, id: string) => st.devices.find((d) => d.id === id)!;

describe('ServerPresenceProvider', () => {
  it('implements every sdk.presence method the SDK declares', async () => {
    const { handler } = setup();
    const registry = createStandardRegistry();
    for (const method of Object.keys(registry.get('presence')!.methods)) {
      const args: Json[] = method === 'where' ? ['notify'] : [];
      const outcome = await Promise.resolve(handler.invoke(method, args, ctx)).then(() => 'ok', (err: { code?: string }) => err.code);
      expect(outcome, method).toBe('ok');
    }
  });

  it('fails safe with nothing connected: inactive user, no devices, where() is null', async () => {
    const { provider, handler } = setup();
    const st = provider.status();
    expect(st.devices).toEqual([]);
    expect(st.user).toMatchObject({ active: false, activeOn: null, chatOpenOn: null, onCall: false, driving: false });
    expect(provider.where('notify')).toBeNull();
    expect(() => provider.pick('notify')).toThrow(expect.objectContaining({ code: 'CAPABILITY_FAILED', details: { reason: 'no-device', ability: 'notify', devices: [] } }));
    expect(await handler.invoke('activeWindow', [], ctx)).toBeNull();
    expect(await handler.invoke('nowPlaying', [], ctx)).toBeNull();
  });

  it('lists the desktop with its live sample and abilities', () => {
    const { provider, state } = setup();
    state.devices = [desktop()];
    provider.updateDesktopSnapshot({ idleMs: 5_000, atKeyboard: true, appIdleMs: 1_000, inApp: true, activeWindow: { title: 't', app: 'code' }, inCall: false }, 'pc');
    const st = provider.status();
    const pc = dev(st, 'pc');
    expect(pc).toMatchObject({ kind: 'desktop', online: true, active: true, idleMs: 5_000, screen: 'on' });
    expect(pc.desktop).toMatchObject({ activeWindow: { app: 'code' }, appIdleMs: 1_000, inCall: false });
    expect(pc.can).toEqual(expect.arrayContaining(['ui', 'notify', 'image', 'overlay', 'audio', 'camera-silent', 'motion', 'camera-ask']));
    expect(st.user).toMatchObject({ active: true, activeOn: 'pc', idleMs: 5_000 });
  });

  it('forgets a desktop that stopped pushing, and keeps counting idle time', () => {
    const { provider, state, tick } = setup();
    state.devices = [desktop()];
    provider.updateDesktopSnapshot({ idleMs: 5_000, atKeyboard: true, activeWindow: { title: 't', app: 'code' } }, 'pc');
    tick(DESKTOP_PRESENCE_STALE_MS + 1);
    const pc = dev(provider.status(), 'pc');
    expect(pc.active).toBe(false);
    expect(pc.desktop?.activeWindow).toBeNull();
    expect(pc.idleMs).toBe(5_000 + DESKTOP_PRESENCE_STALE_MS + 1);
  });

  it('marks an offline desktop blocked: offline', () => {
    const { provider, state } = setup();
    state.devices = [desktop({ online: false })];
    const pc = dev(provider.status(), 'pc');
    expect(pc.can).toEqual([]);
    expect(pc.blocked).toMatchObject({ notify: 'offline', overlay: 'offline' });
  });

  it('folds the screen-share and call guards into can/blocked on a desktop', () => {
    const { provider, state } = setup();
    state.devices = [desktop()];
    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true, screenSharing: true, inCall: true }, 'pc');
    const pc = dev(provider.status(), 'pc');
    expect(pc.can).toEqual(expect.arrayContaining(['notify', 'wallpaper']));
    expect(pc.can).not.toContain('overlay');
    expect(pc.blocked).toMatchObject({ overlay: 'screen-share', image: 'screen-share', 'camera-silent': 'screen-share', audio: 'call' });
  });

  it('only offers a desktop camera-ask while the user is at it', () => {
    const { provider, state } = setup();
    state.devices = [desktop()];
    provider.updateDesktopSnapshot({ idleMs: 600_000, atKeyboard: false }, 'pc');
    expect(dev(provider.status(), 'pc').can).not.toContain('camera-ask');
  });

  it('applies the driving and call guards on a phone; an offline phone still takes camera asks', () => {
    const { provider, state } = setup();
    state.devices = [phone({ foreground: true, driving: true })];
    let ph = dev(provider.status(), 'ph1');
    expect(ph.can).toEqual(expect.arrayContaining(['notify', 'camera-ask']));
    expect(ph.blocked).toMatchObject({ overlay: 'driving', image: 'driving', audio: 'driving', wallpaper: 'driving', vibrate: 'driving' });

    state.devices = [phone({ onCall: true })];
    ph = dev(provider.status(), 'ph1');
    expect(ph.blocked).toMatchObject({ overlay: 'call', image: 'call' });
    expect(ph.can).toContain('audio');

    state.devices = [phone({}, { online: false })];
    ph = dev(provider.status(), 'ph1');
    expect(ph.can).toEqual(['camera-ask']);
    expect(ph.blocked).toMatchObject({ notify: 'offline' });
  });

  it('routes voice-ask to a desktop with the recorder while the user is at it, else to a phone with record', () => {
    const { provider, state } = setup();
    const pc = desktop({ abilities: [...DESKTOP_MODULES, 'recorder'] });
    state.devices = [pc, phone({}, { abilities: [...PHONE_ABILITIES, 'record'] })];
    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true }, 'pc');
    expect(dev(provider.status(), 'pc').can).toContain('voice-ask');
    expect(dev(provider.status(), 'ph1').can).toContain('voice-ask');
    expect(provider.pick('voice-ask').id).toBe('pc');
    expect(provider.pick('voice-ask', 'phone').id).toBe('ph1');

    // Away from the desktop, or on a call there: the phone.
    provider.updateDesktopSnapshot({ idleMs: 600_000, atKeyboard: false }, 'pc');
    expect(dev(provider.status(), 'pc').can).not.toContain('voice-ask');
    expect(provider.pick('voice-ask').id).toBe('ph1');
    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true, inCall: true }, 'pc');
    expect(dev(provider.status(), 'pc').blocked).toMatchObject({ 'voice-ask': 'call' });

    // No recorder, no record: nothing can.
    state.devices = [desktop(), phone()];
    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true }, 'pc');
    expect(() => provider.pick('voice-ask')).toThrow(/voice-ask/);
  });

  it('keeps voice-ask on an offline phone and drops it during a phone call', () => {
    const { provider, state } = setup();
    state.devices = [phone({}, { online: false, abilities: [...PHONE_ABILITIES, 'record'] })];
    expect(dev(provider.status(), 'ph1').can).toEqual(['camera-ask', 'voice-ask']);
    state.devices = [phone({ onCall: true }, { abilities: [...PHONE_ABILITIES, 'record'] })];
    expect(dev(provider.status(), 'ph1').blocked).toMatchObject({ 'voice-ask': 'call' });
  });

  it("reports the phone's chat for the character whose session is in front", () => {
    const { provider, state } = setup();
    provider.setSessionResolver((s) => (s === 's9' ? 'p/c' : undefined));
    state.devices = [phone({ foreground: true, chatVisible: 's9' })];
    expect(provider.status({ characterRef: 'p/c', sessionId: 's1' }).user.chatOpenOn).toBe('ph1');
    expect(provider.status({ characterRef: 'p/other', sessionId: 's1' }).user.chatOpenOn).toBeNull();
  });

  it('routes auto to the device the user is on, else the best one that can', () => {
    const { provider, state } = setup();
    state.devices = [desktop(), phone({ foreground: true })];
    provider.updateDesktopSnapshot({ idleMs: 600_000, atKeyboard: false }, 'pc');
    expect(provider.pick('notify').id).toBe('ph1');
    expect(provider.where('video')).toMatchObject({ id: 'pc', kind: 'desktop' }); // only the desktop plays video
    expect(provider.pick('notify', 'desktop').id).toBe('pc');
    expect(provider.pick('notify', 'Workstation').id).toBe('pc');

    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true }, 'pc');
    state.devices = [desktop(), phone()];
    expect(provider.pick('overlay').id).toBe('pc');
  });

  it("routes media.control: auto picks where the user is, else where something plays; never a phone on a call", async () => {
    const { provider, state } = setup();
    const calls: string[] = [];
    const gw = {
      call: async (id: string, module: string, method: string) => {
        calls.push(`${id}:${module}.${method}`);
        return module === 'media-control' ? { nowPlaying: { title: 'On phone', status: 'playing' } } : { title: 'On pc', status: 'paused' };
      },
    };
    const media = new RemoteDesktopHandler({ moduleId: 'media', gateway: () => gw as never, presence: provider });
    state.devices = [desktop(), phone({ nowPlaying: { title: 'Song' } }, { abilities: [...PHONE_ABILITIES, 'media-control'] })];
    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true, nowPlaying: null }, 'pc');
    expect(dev(provider.status(), 'pc').can).toContain('media-control');
    expect(dev(provider.status(), 'ph1').can).toContain('media-control');

    // At the desktop, but only the phone plays: auto goes to the phone.
    expect(await media.invoke('control', [{ action: 'pause' }], ctx)).toEqual({ title: 'On phone', status: 'playing' });
    // The desktop plays too: it stays where the user is.
    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true, nowPlaying: { title: 'Desk', status: 'playing' } }, 'pc');
    await media.invoke('control', [{ action: 'pause', device: 'auto' }], ctx);
    await media.invoke('openUri', ['spotify:track:1', { device: 'phone' }], ctx);
    expect(calls).toEqual(['ph1:media-control.control', 'pc:media.control', 'ph1:media-control.open']);

    // A phone on a call is never driven.
    state.devices = [phone({ onCall: true }, { abilities: [...PHONE_ABILITIES, 'media-control'] })];
    expect(dev(provider.status(), 'ph1').blocked).toMatchObject({ 'media-control': 'call' });
    await expect(media.invoke('control', [{ action: 'play', device: 'phone' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'no-device', devices: [{ id: 'ph1', why: 'call' }] } });
  });

  it('says why no device can, per device', () => {
    const { provider, state } = setup();
    state.devices = [desktop({ online: false }), phone({ driving: true })];
    let err: unknown;
    try {
      provider.pick('overlay');
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'no-device', ability: 'overlay', devices: [{ id: 'pc', why: 'offline' }, { id: 'ph1', why: 'driving' }] } });
    expect(() => provider.pick('notify', 'nope')).toThrow(/No device "nope"/);
  });

  it('raises user-active-on when the user moves between devices', () => {
    const { provider, state, events } = setup();
    state.devices = [desktop(), phone()];
    provider.updateDesktopSnapshot({ idleMs: 0, atKeyboard: true }, 'pc');
    state.devices = [desktop(), phone({ foreground: true })];
    provider.updateDesktopSnapshot({ idleMs: 300_000, atKeyboard: false }, 'pc');
    expect(events.filter((e) => e.name === 'user-active-on').map((e) => e.data)).toEqual([
      { from: null, to: 'pc' },
      { from: 'pc', to: 'ph1' },
    ]);
  });

  it('answers the helpers from the device view', async () => {
    const { provider, state, handler } = setup();
    state.devices = [desktop(), phone({ nowPlaying: { title: 'Song' } })];
    provider.updateDesktopSnapshot({ idleMs: 4_000, atKeyboard: true, appIdleMs: 2_000, activeWindow: { title: 'x', app: 'code' } }, 'pc');
    expect(await handler.invoke('idleMs', [], ctx)).toBe(4_000);
    expect(await handler.invoke('appIdleMs', [], ctx)).toBe(2_000);
    expect(await handler.invoke('activeWindow', [], ctx)).toMatchObject({ app: 'code' });
    expect(await handler.invoke('nowPlaying', [{ device: 'phone' }], ctx)).toMatchObject({ title: 'Song', status: 'playing' });
    expect(await handler.invoke('where', ['notify'], ctx)).toEqual({ id: 'pc', name: 'Workstation', kind: 'desktop' });
  });
});

describe('withoutDevice', () => {
  it('drops device from option objects only', () => {
    expect(withoutDevice(['a.png', { device: 'auto', durationMs: 5 }, 3])).toEqual(['a.png', { durationMs: 5 }, 3]);
  });
});
