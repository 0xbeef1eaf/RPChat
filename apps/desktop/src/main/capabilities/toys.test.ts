import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import type { HostEvent, Json, ToysSettings } from '@rp/shared';
import { DEFAULT_TOYS_SETTINGS, effectiveToyCaps, migrateToysSettings, normalizePairedToy } from '@rp/shared';
import { mergeSettings } from '@rp/core';
import { ButtplugClient, parseDevice } from './buttplug.js';
import type { ToySocket } from './buttplug.js';
import { TOY_SCAN_MS, ToysHandler, clampRun } from './toys.js';
import type { ToyEngineControl } from './toys.js';
import { ToyEngineError } from './toy-engine.js';

const ctx = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } as const };

type Msg = Record<string, Record<string, unknown>>;

const HUSH = { DeviceName: 'Lovense Hush', DeviceIndex: 0, DeviceMessages: { ScalarCmd: [{ FeatureDescriptor: '', StepCount: 20, ActuatorType: 'Vibrate' }], StopDeviceCmd: {} } };
const EDGE = {
  DeviceName: 'Lovense Edge',
  DeviceIndex: 1,
  DeviceMessages: { ScalarCmd: [{ StepCount: 20, ActuatorType: 'Vibrate' }, { StepCount: 20, ActuatorType: 'Vibrate' }], StopDeviceCmd: {} },
};
const STROKER = { DeviceName: 'Kiiroo Keon', DeviceIndex: 2, DeviceMessages: { LinearCmd: [{ StepCount: 100 }], StopDeviceCmd: {} } };

/** An Intiface stand-in: answers every client message the way a v3 server does and records them. */
function fakeIntiface(opts: { devices?: unknown[]; maxPingTime?: number; refuse?: string[] } = {}) {
  const seen: Msg[] = [];
  const devices = opts.devices ?? [HUSH];
  const answer = (msg: Msg): Msg[] => {
    seen.push(msg);
    const [type] = Object.keys(msg);
    const body = msg[type!]!;
    const Id = body['Id'];
    if (opts.refuse?.includes(type!)) return [{ Error: { Id, ErrorMessage: `${type} refused`, ErrorCode: 4 } }];
    switch (type) {
      case 'RequestServerInfo':
        return [{ ServerInfo: { Id, ServerName: 'Fake Intiface', MessageVersion: 3, MaxPingTime: opts.maxPingTime ?? 0 } }];
      case 'RequestDeviceList':
        return [{ DeviceList: { Id, Devices: devices } }];
      default:
        return [{ Ok: { Id } }];
    }
  };
  const types = (): string[] => seen.map((m) => Object.keys(m)[0]!);
  const of = (type: string): Array<Record<string, unknown>> => seen.filter((m) => type in m).map((m) => m[type]!);
  return { seen, answer, types, of };
}

/** A synchronous in-memory socket wired to a fake Intiface (works under fake timers). */
function fakeSocketFactory(server: ReturnType<typeof fakeIntiface>, opts: { failOpen?: boolean } = {}) {
  const sockets: Array<{ socket: ToySocket; drop(reason: string): void; push(msgs: Msg[]): void }> = [];
  const open = (): ToySocket => {
    let onOpen: () => void = () => undefined;
    let onMessage: (t: string) => void = () => undefined;
    let onClose: (r: string) => void = () => undefined;
    let closed = false;
    const drop = (reason: string) => {
      if (closed) return;
      closed = true;
      onClose(reason);
    };
    const socket: ToySocket = {
      send: (text) => {
        if (closed) throw new Error('socket closed');
        const frame = JSON.parse(text) as Msg[];
        const replies = frame.flatMap((m) => server.answer(m));
        onMessage(JSON.stringify(replies));
      },
      close: () => drop('closed by client'),
      onOpen: (l) => (onOpen = l),
      onMessage: (l) => (onMessage = l),
      onClose: (l) => (onClose = l),
    };
    queueMicrotask(() => (opts.failOpen ? drop('ECONNREFUSED') : onOpen()));
    sockets.push({ socket, drop, push: (msgs) => onMessage(JSON.stringify(msgs)) });
    return socket;
  };
  return { open, sockets };
}

function handlerWith(settings: Partial<ToysSettings>, open?: (url: string) => ToySocket) {
  // These tests drive an external server; the built-in engine has its own block below.
  const current: ToysSettings = { ...DEFAULT_TOYS_SETTINGS, enabled: true, connection: 'external', ...settings };
  const events: HostEvent[] = [];
  const handler = new ToysHandler({
    settings: async () => current,
    ...(open ? { openSocket: open } : {}),
    emit: (e) => events.push(e),
    timeoutMs: 1000,
  });
  return { handler, events, current, invoke: (method: string, ...args: Json[]) => handler.invoke(method, args, ctx) };
}

/** Let resolved promises run (fake timers do not advance microtasks by themselves). */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('parseDevice', () => {
  it('reads scalar actuators and features from a v3 device entry', () => {
    expect(parseDevice(EDGE)).toEqual({
      index: 1,
      name: 'Lovense Edge',
      scalars: [
        { index: 0, actuatorType: 'Vibrate', stepCount: 20 },
        { index: 1, actuatorType: 'Vibrate', stepCount: 20 },
      ],
      features: ['vibrate'],
    });
    expect(parseDevice(STROKER)?.features).toEqual(['position']);
    expect(parseDevice({ DeviceName: 'x' })).toBeUndefined();
  });
});

describe('clampRun', () => {
  it('lowers strengths and cuts the total at the duration cap, and says so', () => {
    const caps = { maxStrength: 0.5, maxDurationMs: 10_000 };
    expect(clampRun([{ strength: 0.3, durationMs: 1000 }], 1, caps)).toEqual({ steps: [{ strength: 0.3, durationMs: 1000 }], durationMs: 1000, clamped: false });
    expect(clampRun([{ strength: 0.9, durationMs: 1000 }], 1, caps)).toEqual({ steps: [{ strength: 0.5, durationMs: 1000 }], durationMs: 1000, clamped: true });
    expect(clampRun([{ strength: 0.2, durationMs: 60_000 }], 1, caps)).toMatchObject({ steps: [{ durationMs: 10_000 }], durationMs: 10_000, clamped: true });
    expect(clampRun([{ strength: 0.2, durationMs: 3000 }], 5, caps)).toMatchObject({ durationMs: 10_000, clamped: true });
    // A loop runs to the cap by design: not a clamp.
    expect(clampRun([{ strength: 0.2, durationMs: 3000 }], null, caps)).toMatchObject({ durationMs: 10_000, clamped: false });
  });
});

describe('settings', () => {
  it('defaults to off with the built-in engine and keeps stored caps in range', () => {
    const d = mergeSettings(undefined).toys;
    expect(d).toEqual({ enabled: false, connection: 'builtin', serverUrl: 'ws://127.0.0.1:12345', pairedDevices: [], maxStrength: 0.5, maxDurationMs: 60_000 });
    const m = mergeSettings({ toys: { enabled: true, maxStrength: 7, maxDurationMs: -5 } as ToysSettings }).toys;
    expect(m).toEqual({ enabled: true, connection: 'builtin', serverUrl: 'ws://127.0.0.1:12345', pairedDevices: [], maxStrength: 1, maxDurationMs: 1000 });
  });

  it('keeps an existing Intiface setup on the external server, and moves an untouched one to built-in', () => {
    const legacy = (toys: Record<string, unknown>) => mergeSettings({ toys: toys as unknown as ToysSettings }).toys;
    // Switched on before the built-in engine existed: they were using Intiface Central.
    expect(legacy({ enabled: true, serverUrl: 'ws://127.0.0.1:12345', maxStrength: 0.5, maxDurationMs: 60_000 })).toMatchObject({ enabled: true, connection: 'external', serverUrl: 'ws://127.0.0.1:12345', pairedDevices: [] });
    // Off, but with their own address typed in: keep it, on the external connection.
    expect(legacy({ enabled: false, serverUrl: 'ws://100.64.0.7:12345', maxStrength: 0.4, maxDurationMs: 30_000 })).toMatchObject({ connection: 'external', serverUrl: 'ws://100.64.0.7:12345', maxStrength: 0.4 });
    // Never touched: the new default.
    expect(legacy({ enabled: false, serverUrl: 'ws://127.0.0.1:12345', maxStrength: 0.5, maxDurationMs: 60_000 })).toMatchObject({ connection: 'builtin' });
    // Already migrated blocks keep their choice, and junk in the paired list is dropped.
    expect(legacy({ enabled: true, connection: 'builtin', serverUrl: 'ws://100.64.0.7:12345', pairedDevices: ['Lovense Hush', 'Lovense Hush', '', 3] })).toMatchObject({ connection: 'builtin', serverUrl: 'ws://100.64.0.7:12345', pairedDevices: [{ name: 'Lovense Hush' }] });
  });

  it('a partial patch keeps the connection the user chose', () => {
    const current = mergeSettings({ toys: { ...DEFAULT_TOYS_SETTINGS, connection: 'external', serverUrl: 'ws://100.64.0.7:12345' } });
    expect(mergeSettings({ toys: { enabled: true } as ToysSettings }, current).toys).toMatchObject({ enabled: true, connection: 'external', serverUrl: 'ws://100.64.0.7:12345' });
    const builtin = mergeSettings({ toys: { ...DEFAULT_TOYS_SETTINGS, enabled: true, pairedDevices: ['Lovense Hush'] } });
    expect(mergeSettings({ toys: { maxStrength: 0.2 } as ToysSettings }, builtin).toys).toMatchObject({ connection: 'builtin', pairedDevices: [{ name: 'Lovense Hush' }], maxStrength: 0.2 });
  });
});

describe('ToysHandler over a real WebSocket', () => {
  let wss: WebSocketServer | undefined;
  afterEach(async () => {
    for (const c of wss?.clients ?? []) c.terminate();
    await new Promise<void>((r) => (wss ? wss.close(() => r()) : r()));
    wss = undefined;
  });

  async function serve(server: ReturnType<typeof fakeIntiface>): Promise<{ url: string; conns: WebSocket[] }> {
    const conns: WebSocket[] = [];
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wss.on('connection', (ws) => {
      conns.push(ws);
      ws.on('message', (data) => {
        const frame = JSON.parse(data.toString()) as Msg[];
        ws.send(JSON.stringify(frame.flatMap((m) => server.answer(m))));
      });
    });
    await new Promise<void>((r) => wss!.once('listening', () => r()));
    return { url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, conns };
  }

  it('does the handshake, lists toys, clamps a vibrate and raises toy-connected', async () => {
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { url } = await serve(server);
    const { handler, events, invoke } = handlerWith({ serverUrl: url, maxStrength: 0.4, maxDurationMs: 5000 });

    const caps = { maxStrength: 0.4, maxDurationMs: 5000 };
    expect(await invoke('list')).toEqual([
      { id: 'bp:0', name: 'Lovense Hush', features: ['vibrate'], caps },
      { id: 'bp:1', name: 'Lovense Edge', features: ['vibrate'], caps },
    ]);
    expect(server.of('RequestServerInfo')[0]).toEqual({ Id: 1, ClientName: 'rpchat', MessageVersion: 3 });
    expect(events.map((e) => e.name)).toEqual(['toy-connected']);
    expect(events[0]!.data).toMatchObject({ server: 'Fake Intiface', devices: [{ id: 'bp:0' }, { id: 'bp:1' }] });

    const r = (await invoke('vibrate', { strength: 0.9, durationMs: 60_000, device: 'edge' })) as Record<string, unknown>;
    expect(r).toMatchObject({ devices: [{ id: 'bp:1', name: 'Lovense Edge' }], strength: 0.4, durationMs: 5000, clamped: true });
    expect(server.of('ScalarCmd').at(-1)).toMatchObject({
      DeviceIndex: 1,
      Scalars: [
        { Index: 0, Scalar: 0.4, ActuatorType: 'Vibrate' },
        { Index: 1, Scalar: 0.4, ActuatorType: 'Vibrate' },
      ],
    });
    expect(await handler.status()).toMatchObject({ connected: true, serverName: 'Fake Intiface', playing: 1, maxStrength: 0.4, maxDurationMs: 5000 });

    await handler.stopAll();
    expect(server.types()).toContain('StopAllDevices');
    expect((await handler.status()).playing).toBe(0);
    await handler.dispose();
  });

  it('cancels patterns and raises toy-disconnected when the server goes away, then connects again on the next call', async () => {
    const server = fakeIntiface();
    const { url, conns } = await serve(server);
    const { handler, events, invoke } = handlerWith({ serverUrl: url });
    await invoke('pattern', [{ strength: 0.3, durationMs: 200 }], { repeat: true });
    expect((await handler.status()).playing).toBe(1);

    conns[0]!.terminate();
    await vi.waitFor(() => expect(events.map((e) => e.name)).toEqual(['toy-connected', 'toy-disconnected']));
    expect(await handler.status()).toMatchObject({ connected: false, playing: 0 });

    expect(await invoke('list')).toHaveLength(1);
    expect(events.at(-1)!.name).toBe('toy-connected');
    expect(conns).toHaveLength(2);
    await handler.dispose();
  });

  it('fails with CAPABILITY_FAILED, naming the address, when nothing listens', async () => {
    const { invoke, handler } = handlerWith({ serverUrl: 'ws://127.0.0.1:1' });
    await expect(invoke('list')).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('ws://127.0.0.1:1') });
    expect((await handler.status()).lastError).toBeTruthy();
    await handler.dispose();
  });
});

describe('ToysHandler (fake socket)', () => {
  it('stays off until enabled: no connection, CAPABILITY_FAILED, and status still answers', async () => {
    const server = fakeIntiface();
    const sockets = fakeSocketFactory(server);
    const { invoke, current } = handlerWith({ enabled: false }, sockets.open);
    await expect(invoke('vibrate', { strength: 0.2, durationMs: 1000 })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('Settings → Toys') });
    expect(await invoke('status')).toMatchObject({ enabled: false, connected: false, devices: [] });
    expect(sockets.sockets).toHaveLength(0);
    current.enabled = true;
    expect(await invoke('list')).toHaveLength(1);
  });

  it('plays pattern steps on time, repeats them, and stops the device at the end', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface();
    const { invoke, handler } = handlerWith({ maxStrength: 0.5 }, fakeSocketFactory(server).open);
    const r = (await invoke('pattern', [{ strength: 0.2, durationMs: 100 }, { strength: 0.8, durationMs: 300 }], { repeat: 2 })) as Record<string, unknown>;
    expect(r).toMatchObject({ plays: 2, durationMs: 800, clamped: true, steps: [{ strength: 0.2, durationMs: 100 }, { strength: 0.5, durationMs: 300 }] });
    const scalars = () => server.of('ScalarCmd').map((m) => (m['Scalars'] as Array<{ Scalar: number }>)[0]!.Scalar);
    expect(scalars()).toEqual([0.2]);
    await vi.advanceTimersByTimeAsync(99);
    expect(scalars()).toEqual([0.2]);
    await vi.advanceTimersByTimeAsync(1);
    expect(scalars()).toEqual([0.2, 0.5]);
    await vi.advanceTimersByTimeAsync(300);
    expect(scalars()).toEqual([0.2, 0.5, 0.2]);
    await vi.advanceTimersByTimeAsync(100);
    expect(scalars()).toEqual([0.2, 0.5, 0.2, 0.5]);
    expect(server.of('StopDeviceCmd')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(server.of('StopDeviceCmd')).toEqual([{ Id: expect.any(Number), DeviceIndex: 0 }]);
    expect((await handler.status()).playing).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(scalars()).toHaveLength(4);
  });

  it('cuts a looping pattern at the duration cap', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface();
    const { invoke, handler } = handlerWith({ maxDurationMs: 1000 }, fakeSocketFactory(server).open);
    const r = (await invoke('pattern', [{ strength: 0.3, durationMs: 150 }], { repeat: true })) as Record<string, unknown>;
    expect(r).toMatchObject({ plays: null, durationMs: 1000 });
    await vi.advanceTimersByTimeAsync(999);
    expect((await handler.status()).playing).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await handler.status()).playing).toBe(0);
    expect(server.of('StopDeviceCmd')).toHaveLength(1);
    const sent = server.of('ScalarCmd').length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(server.of('ScalarCmd')).toHaveLength(sent);
  });

  it('stopAll cancels every running pattern and sends StopAllDevices', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { invoke, handler } = handlerWith({ maxDurationMs: 600_000 }, fakeSocketFactory(server).open);
    await invoke('pattern', [{ strength: 0.3, durationMs: 100 }], { repeat: true, device: 'bp:0' });
    await invoke('vibrate', { strength: 0.3, durationMs: 100_000, device: 'bp:1' });
    expect((await handler.status()).playing).toBe(2);
    expect(await handler.stopAll()).toEqual({ cancelled: 2, sent: true });
    expect(server.types().at(-1)).toBe('StopAllDevices');
    const sent = server.seen.length;
    await vi.advanceTimersByTimeAsync(200_000);
    expect(server.seen).toHaveLength(sent);
  });

  it('a new command on a toy replaces what was playing on it; stop(device) stops only that toy', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { invoke, handler } = handlerWith({}, fakeSocketFactory(server).open);
    await invoke('pattern', [{ strength: 0.3, durationMs: 100 }], { repeat: true });
    await invoke('vibrate', { strength: 0.1, durationMs: 5000, device: 'hush' });
    // The pattern lost the Hush but still drives the Edge.
    expect((await handler.status()).playing).toBe(2);
    expect(await invoke('stop', 'edge')).toEqual({ stopped: [{ id: 'bp:1', name: 'Lovense Edge' }] });
    expect((await handler.status()).playing).toBe(1);
    expect(server.of('StopDeviceCmd').at(-1)).toMatchObject({ DeviceIndex: 1 });
    await expect(invoke('stop', 'nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('validates arguments and refuses toys that cannot vibrate', async () => {
    const server = fakeIntiface({ devices: [STROKER] });
    const { invoke } = handlerWith({}, fakeSocketFactory(server).open);
    await expect(invoke('vibrate', { strength: 1.5, durationMs: 100 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(invoke('vibrate', { strength: 0.5, durationMs: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(invoke('pattern', [])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(invoke('pattern', [{ strength: 0.1, durationMs: 100 }], { repeat: 0 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(invoke('vibrate', { strength: 0.5, durationMs: 100 })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('vibrate') });
  });

  it('a refused first step fails the call and leaves nothing playing', async () => {
    const server = fakeIntiface({ refuse: ['ScalarCmd'] });
    const { invoke, handler } = handlerWith({}, fakeSocketFactory(server).open);
    await expect(invoke('vibrate', { strength: 0.2, durationMs: 1000 })).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('ScalarCmd refused') });
    expect((await handler.status()).playing).toBe(0);
  });

  it('tracks DeviceAdded / DeviceRemoved and scans when no toy is known', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface({ devices: [] });
    const sockets = fakeSocketFactory(server);
    const { invoke, handler } = handlerWith({}, sockets.open);
    expect(await invoke('list')).toEqual([]);
    await flush();
    expect(server.types()).toContain('StartScanning');
    sockets.sockets[0]!.push([{ DeviceAdded: { Id: 0, ...HUSH } }]);
    expect(await invoke('list')).toEqual([{ id: 'bp:0', name: 'Lovense Hush', features: ['vibrate'], caps: { maxStrength: 0.5, maxDurationMs: 60_000 } }]);
    await invoke('vibrate', { strength: 0.2, durationMs: 5000 });
    sockets.sockets[0]!.push([{ DeviceRemoved: { Id: 0, DeviceIndex: 0 } }]);
    expect(await handler.status()).toMatchObject({ devices: [], playing: 0 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(server.types()).toContain('StopScanning');
  });

  it('pings within MaxPingTime when the server asks for it', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface({ maxPingTime: 1000 });
    const { invoke, handler } = handlerWith({}, fakeSocketFactory(server).open);
    await invoke('list');
    await vi.advanceTimersByTimeAsync(1600);
    expect(server.of('Ping').length).toBe(3);
    await handler.dispose();
    await vi.advanceTimersByTimeAsync(5000);
    expect(server.of('Ping').length).toBe(3);
  });

  it('reconnects in the background with backoff after a drop, and not after being switched off', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface();
    const sockets = fakeSocketFactory(server);
    const { invoke, handler, events, current } = handlerWith({}, sockets.open);
    await invoke('list');
    sockets.sockets[0]!.drop('server gone');
    expect(events.map((e) => e.name)).toEqual(['toy-connected', 'toy-disconnected']);
    expect(events[1]!.data).toEqual({ reason: 'server gone', transport: 'desktop' });
    await vi.advanceTimersByTimeAsync(1999);
    expect(sockets.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(sockets.sockets).toHaveLength(2);
    expect((await handler.status()).connected).toBe(true);

    current.enabled = false;
    await handler.applySettings();
    expect((await handler.status()).connected).toBe(false);
    expect(server.types().at(-1)).toBe('StopAllDevices');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sockets.sockets).toHaveLength(2);
  });

  it('a failed reconnect backs off and tries again', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface();
    let fail = false;
    const ok = fakeSocketFactory(server);
    const bad = fakeSocketFactory(server, { failOpen: true });
    let opened = 0;
    const open = (): ToySocket => {
      opened++;
      return fail ? bad.open() : ok.open();
    };
    const { invoke, handler } = handlerWith({}, open);
    await invoke('list');
    fail = true;
    ok.sockets[0]!.drop('gone');
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(opened).toBe(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(opened).toBe(2);
    fail = false;
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(opened).toBe(3);
    expect((await handler.status()).connected).toBe(true);
  });

  it('tighter caps or another server stop what is playing', async () => {
    const server = fakeIntiface();
    const sockets = fakeSocketFactory(server);
    const { invoke, handler, current } = handlerWith({ maxStrength: 0.8 }, sockets.open);
    await handler.applySettings();
    await invoke('vibrate', { strength: 0.7, durationMs: 30_000 });
    current.maxStrength = 0.3;
    await handler.applySettings();
    expect((await handler.status()).playing).toBe(0);
    expect(server.types().at(-1)).toBe('StopAllDevices');

    await invoke('vibrate', { strength: 0.2, durationMs: 30_000 });
    current.serverUrl = 'ws://10.0.0.2:12345';
    await handler.applySettings();
    expect(await handler.status()).toMatchObject({ connected: false, playing: 0 });
    await invoke('list');
    expect(sockets.sockets).toHaveLength(2);
  });

  it('dispose stops everything and refuses later calls', async () => {
    const server = fakeIntiface();
    const { invoke, handler } = handlerWith({}, fakeSocketFactory(server).open);
    await invoke('vibrate', { strength: 0.2, durationMs: 30_000 });
    await handler.dispose();
    expect(server.types().at(-1)).toBe('StopAllDevices');
    await expect(invoke('list')).rejects.toMatchObject({ code: 'CAPABILITY_FAILED' });
  });
});

/** A stand-in for the bundled engine: hands out a new port on every start, counts starts and stops. */
function fakeEngine(opts: { missing?: boolean } = {}) {
  let port = 40_000;
  let running = false;
  const calls = { starts: 0, stops: 0 };
  const engine: ToyEngineControl = {
    ensureRunning: async () => {
      if (opts.missing) throw new ToyEngineError('This build of RPChat does not include the toy engine (intiface-engine).', 'missing');
      if (!running) {
        running = true;
        calls.starts++;
        port++;
      }
      return `ws://127.0.0.1:${port}`;
    },
    stop: async () => {
      if (running) calls.stops++;
      running = false;
    },
    info: () => ({ state: opts.missing ? 'missing' : running ? 'running' : 'stopped' }),
  };
  return { engine, calls, crash: () => (running = false) };
}

function builtinHandler(settings: Partial<ToysSettings>, open: (url: string) => ToySocket, engine?: ToyEngineControl) {
  const current: ToysSettings = { ...DEFAULT_TOYS_SETTINGS, enabled: true, connection: 'builtin', ...settings };
  const events: HostEvent[] = [];
  const urls: string[] = [];
  const handler = new ToysHandler({
    settings: async () => current,
    openSocket: (url) => {
      urls.push(url);
      return open(url);
    },
    emit: (e) => events.push(e),
    timeoutMs: 1000,
    ...(engine ? { engine } : {}),
  });
  return { handler, events, current, urls, invoke: (method: string, ...args: Json[]) => handler.invoke(method, args, ctx) };
}

describe('ToysHandler (built-in engine)', () => {
  it('starts the engine, connects to it on loopback and raises toy-connected with transport desktop', async () => {
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const fake = fakeEngine();
    const { invoke, events, urls } = builtinHandler({ pairedDevices: ['Lovense Hush'] }, fakeSocketFactory(server).open, fake.engine);
    expect(await invoke('list')).toEqual([{ id: 'bp:0', name: 'Lovense Hush', features: ['vibrate'], caps: { maxStrength: 0.5, maxDurationMs: 60_000 } }]);
    expect(fake.calls.starts).toBe(1);
    expect(urls).toEqual(['ws://127.0.0.1:40001']);
    expect(events[0]).toMatchObject({ name: 'toy-connected', data: { transport: 'desktop', devices: [{ id: 'bp:0' }] } });
  });

  it('only paired toys can be driven; the others are listed in status as found', async () => {
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { invoke, handler } = builtinHandler({ pairedDevices: ['Lovense Hush'] }, fakeSocketFactory(server).open, fakeEngine().engine);
    const r = (await invoke('vibrate', { strength: 0.3, durationMs: 1000 })) as { devices: Array<{ name: string }> };
    expect(r.devices.map((d) => d.name)).toEqual(['Lovense Hush']);
    await expect(invoke('vibrate', { strength: 0.3, durationMs: 1000, device: 'Edge' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const status = await handler.status();
    expect(status).toMatchObject({ connection: 'builtin', engine: { state: 'running' }, devices: [{ name: 'Lovense Hush' }] });
    const caps = { maxStrength: 0.5, maxDurationMs: 60_000 };
    expect(status.found).toEqual([
      { id: 'bp:0', name: 'Lovense Hush', features: ['vibrate'], caps, paired: true },
      { id: 'bp:1', name: 'Lovense Edge', features: ['vibrate'], caps, paired: false },
    ]);
  });

  it('with nothing paired, says so in plain words and keeps looking', async () => {
    const server = fakeIntiface({ devices: [HUSH] });
    const { invoke } = builtinHandler({}, fakeSocketFactory(server).open, fakeEngine().engine);
    await expect(invoke('vibrate', { strength: 0.3, durationMs: 1000 })).rejects.toThrow(/No toy is paired yet.*Settings → Toys/);
    expect(server.types()).toContain('StartScanning');
  });

  it('scan() connects and scans; a paired toy that is missing is looked for on connect', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface({ devices: [] });
    const { handler } = builtinHandler({ pairedDevices: ['Lovense Hush'] }, fakeSocketFactory(server).open, fakeEngine().engine);
    const pending = handler.scan();
    await flush();
    const status = await pending;
    expect(status.scanning).toBe(true);
    expect(server.types().filter((t) => t === 'StartScanning')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(TOY_SCAN_MS);
    expect(server.types()).toContain('StopScanning');
    expect((await handler.status()).scanning).toBe(false);
  });

  it('a missing engine gives a clear error and status says so', async () => {
    const { invoke, handler } = builtinHandler({}, fakeSocketFactory(fakeIntiface()).open, fakeEngine({ missing: true }).engine);
    await expect(invoke('list')).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringMatching(/does not include the toy engine/), details: { reason: 'engine-missing' } });
    expect(await handler.status()).toMatchObject({ connected: false, engine: { state: 'missing' }, lastError: expect.stringMatching(/does not include/) });
  });

  it('after the engine dies it is started again on the next call, on its new port', async () => {
    const server = fakeIntiface({ devices: [HUSH] });
    const sockets = fakeSocketFactory(server);
    const fake = fakeEngine();
    const { invoke, events, urls } = builtinHandler({ pairedDevices: ['Lovense Hush'] }, sockets.open, fake.engine);
    await invoke('vibrate', { strength: 0.3, durationMs: 30_000 });
    fake.crash();
    sockets.sockets[0]!.drop('engine exited');
    expect(events.at(-1)).toMatchObject({ name: 'toy-disconnected', data: { reason: 'engine exited', transport: 'desktop' } });
    await invoke('list');
    expect(fake.calls.starts).toBe(2);
    expect(urls).toEqual(['ws://127.0.0.1:40001', 'ws://127.0.0.1:40002']);
  });

  it('switching off or to an external server stops the engine; dispose (quit) stops it too', async () => {
    const server = fakeIntiface({ devices: [HUSH] });
    const sockets = fakeSocketFactory(server);
    const fake = fakeEngine();
    const { invoke, handler, current } = builtinHandler({ pairedDevices: ['Lovense Hush'] }, sockets.open, fake.engine);
    await invoke('vibrate', { strength: 0.3, durationMs: 30_000 });
    current.enabled = false;
    await handler.applySettings();
    expect(fake.calls.stops).toBe(1);
    expect(server.types()).toContain('StopAllDevices');

    current.enabled = true;
    await invoke('list');
    current.connection = 'external';
    await handler.applySettings();
    expect(fake.calls.stops).toBe(2);
    expect((await handler.status()).connected).toBe(false);

    current.connection = 'builtin';
    await invoke('list');
    await handler.dispose();
    expect(fake.calls.stops).toBe(3);
  });

  it('unpairing a toy stops what is playing', async () => {
    const server = fakeIntiface({ devices: [HUSH] });
    const { invoke, handler, current } = builtinHandler({ pairedDevices: ['Lovense Hush'] }, fakeSocketFactory(server).open, fakeEngine().engine);
    await handler.applySettings();
    await invoke('vibrate', { strength: 0.3, durationMs: 30_000 });
    current.pairedDevices = [];
    await handler.applySettings();
    expect((await handler.status()).playing).toBe(0);
    expect(server.types().at(-1)).toBe('StopAllDevices');
  });
});

describe('ButtplugClient', () => {
  it('rejects pending requests when the connection closes', async () => {
    const server = fakeIntiface();
    const sockets = fakeSocketFactory(server);
    const client = await ButtplugClient.connect('ws://x', { open: sockets.open });
    expect(client.serverName).toBe('Fake Intiface');
    client.close('bye');
    await expect(client.stopAll()).rejects.toThrow(/not connected/);
  });
});

describe('per-toy caps: the maths and the migration', () => {
  it('the stricter of the global cap and the toy\'s own applies; no own cap means the global one', () => {
    const s = { ...DEFAULT_TOYS_SETTINGS, maxStrength: 0.5, maxDurationMs: 60_000, pairedDevices: [{ name: 'A', maxStrength: 0.2 }, { name: 'B', maxStrength: 0.9, maxDurationMs: 5000 }, { name: 'C' }] };
    expect(effectiveToyCaps(s, 'A')).toEqual({ maxStrength: 0.2, maxDurationMs: 60_000 });
    // A toy cap can only lower: 0.9 above the global 0.5 changes nothing.
    expect(effectiveToyCaps(s, 'B')).toEqual({ maxStrength: 0.5, maxDurationMs: 5000 });
    expect(effectiveToyCaps(s, 'C')).toEqual({ maxStrength: 0.5, maxDurationMs: 60_000 });
    expect(effectiveToyCaps(s, 'not paired')).toEqual({ maxStrength: 0.5, maxDurationMs: 60_000 });
    expect(effectiveToyCaps(s, undefined)).toEqual({ maxStrength: 0.5, maxDurationMs: 60_000 });
    // A 0% toy cap is a real cap, not "unset".
    expect(effectiveToyCaps({ ...s, pairedDevices: [{ name: 'A', maxStrength: 0 }] }, 'A').maxStrength).toBe(0);
  });

  it('old settings with bare names load as entries without caps, so nothing changes', () => {
    const old = { enabled: true, connection: 'builtin' as const, serverUrl: 'ws://127.0.0.1:12345', pairedDevices: ['Lovense Hush', 'Lovense Edge'], maxStrength: 0.4, maxDurationMs: 20_000 };
    const now = migrateToysSettings(old);
    expect(now.pairedDevices).toEqual([{ name: 'Lovense Hush' }, { name: 'Lovense Edge' }]);
    for (const n of ['Lovense Hush', 'Lovense Edge']) expect(effectiveToyCaps(now, n)).toEqual({ maxStrength: 0.4, maxDurationMs: 20_000 });
    // Through the stored-settings path as well.
    expect(mergeSettings({ toys: old as unknown as ToysSettings }).toys.pairedDevices).toEqual([{ name: 'Lovense Hush' }, { name: 'Lovense Edge' }]);
  });

  it('holds stored toy caps to range, drops junk, and keeps the first entry for a name', () => {
    expect(normalizePairedToy({ name: 'A', maxStrength: 4, maxDurationMs: 10 })).toEqual({ name: 'A', maxStrength: 1, maxDurationMs: 1000 });
    expect(normalizePairedToy({ name: 'A', maxStrength: 'high', maxDurationMs: null })).toEqual({ name: 'A' });
    expect(normalizePairedToy({ maxStrength: 0.2 })).toBeUndefined();
    expect(normalizePairedToy(3)).toBeUndefined();
    const m = migrateToysSettings({ pairedDevices: [{ name: 'A', maxStrength: 0.1 }, 'A', { name: 'B', maxDurationMs: 9000 }] });
    expect(m.pairedDevices).toEqual([{ name: 'A', maxStrength: 0.1 }, { name: 'B', maxDurationMs: 9000 }]);
  });
});

describe('ToysHandler: per-toy caps', () => {
  const caps = (s: number, d: number) => ({ maxStrength: s, maxDurationMs: d });
  /** The last ScalarCmd strength sent to a device index. */
  const lastScalar = (server: ReturnType<typeof fakeIntiface>, index: number): number | undefined => {
    const cmds = server.of('ScalarCmd').filter((c) => c['DeviceIndex'] === index);
    const last = cmds[cmds.length - 1] as { Scalars: Array<{ Scalar: number }> } | undefined;
    return last?.Scalars[0]?.Scalar;
  };
  const stopsOf = (server: ReturnType<typeof fakeIntiface>, index: number): number => server.of('StopDeviceCmd').filter((c) => c['DeviceIndex'] === index).length;

  it('list and status report each toy\'s effective caps', async () => {
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { invoke, handler } = builtinHandler({ pairedDevices: [{ name: 'Lovense Hush', maxStrength: 0.2 }, { name: 'Lovense Edge', maxDurationMs: 3000 }] }, fakeSocketFactory(server).open, fakeEngine().engine);
    const list = (await invoke('list')) as Array<{ name: string; caps: unknown }>;
    expect(list.map((d) => [d.name, d.caps])).toEqual([
      ['Lovense Hush', caps(0.2, 60_000)],
      ['Lovense Edge', caps(0.5, 3000)],
    ]);
    expect((await handler.status()).devices.map((d) => d.caps)).toEqual([caps(0.2, 60_000), caps(0.5, 3000)]);
  });

  it('a vibrate above one toy\'s cap is lowered on that toy only, and reported as clamped', async () => {
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { invoke, handler } = builtinHandler({ pairedDevices: [{ name: 'Lovense Hush', maxStrength: 0.2 }, { name: 'Lovense Edge' }] }, fakeSocketFactory(server).open, fakeEngine().engine);
    const r = (await invoke('vibrate', { strength: 0.4, durationMs: 1000 })) as Record<string, unknown>;
    expect(lastScalar(server, 0)).toBe(0.2);
    expect(lastScalar(server, 1)).toBe(0.4);
    expect(r).toMatchObject({ strength: 0.4, durationMs: 1000, clamped: true });
    expect(r['devices']).toEqual([
      { id: 'bp:0', name: 'Lovense Hush', caps: caps(0.2, 60_000) },
      { id: 'bp:1', name: 'Lovense Edge', caps: caps(0.5, 60_000) },
    ]);
    // One call is one playing item, whatever caps its toys have.
    expect((await handler.status()).playing).toBe(1);
    // Within every cap: not clamped.
    const ok = (await invoke('vibrate', { strength: 0.1, durationMs: 1000 })) as Record<string, unknown>;
    expect(ok['clamped']).toBe(false);
  });

  it('a pattern stops on a toy at that toy\'s length cap while the others play on', async () => {
    vi.useFakeTimers();
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { invoke, handler } = builtinHandler({ pairedDevices: [{ name: 'Lovense Hush', maxDurationMs: 2000 }, { name: 'Lovense Edge' }] }, fakeSocketFactory(server).open, fakeEngine().engine);
    const pending = invoke('pattern', [{ strength: 0.3, durationMs: 500 }, { strength: 0.1, durationMs: 500 }], { repeat: 10 });
    await vi.advanceTimersByTimeAsync(0);
    const r = (await pending) as Record<string, unknown>;
    // 10 plays of 1 s: Hush is cut at 2 s (clamped), Edge runs its 10 s.
    expect(r).toMatchObject({ durationMs: 10_000, clamped: true });
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(stopsOf(server, 0)).toBe(1);
    expect(stopsOf(server, 1)).toBe(0);
    expect((await handler.status()).playing).toBe(1);
    await vi.advanceTimersByTimeAsync(8000);
    await flush();
    expect(stopsOf(server, 1)).toBe(1);
    expect((await handler.status()).playing).toBe(0);
  });

  it('lowering one toy\'s cap while it plays stops that toy only; raising it changes nothing', async () => {
    const server = fakeIntiface({ devices: [HUSH, EDGE] });
    const { invoke, handler, current } = builtinHandler({ pairedDevices: [{ name: 'Lovense Hush' }, { name: 'Lovense Edge' }] }, fakeSocketFactory(server).open, fakeEngine().engine);
    await handler.applySettings();
    await invoke('vibrate', { strength: 0.3, durationMs: 30_000 });
    current.pairedDevices = [{ name: 'Lovense Hush', maxStrength: 0.8 }, { name: 'Lovense Edge' }];
    await handler.applySettings();
    // 0.8 is above the global 0.5: the effective cap did not get stricter.
    expect(stopsOf(server, 0)).toBe(0);
    current.pairedDevices = [{ name: 'Lovense Hush', maxStrength: 0.1 }, { name: 'Lovense Edge' }];
    await handler.applySettings();
    expect(stopsOf(server, 0)).toBe(1);
    expect(stopsOf(server, 1)).toBe(0);
    expect(server.types()).not.toContain('StopAllDevices');
    expect((await handler.status()).playing).toBe(1);
    current.pairedDevices = [{ name: 'Lovense Hush', maxStrength: 0.1 }, { name: 'Lovense Edge', maxDurationMs: 5000 }];
    await handler.applySettings();
    expect(stopsOf(server, 1)).toBe(1);
    expect((await handler.status()).playing).toBe(0);
    await handler.dispose();
  });
});
