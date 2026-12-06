/**
 * `sdk.toys`: the user's sex toys over the Buttplug protocol v3 (see `buttplug.ts`), through the
 * engine rpchat runs itself (`toy-engine.ts`, the default) or an Intiface server the user runs.
 * Safety lives here, not in the sandbox:
 *
 * - Off until the user enables it (`settings.toys.enabled`); nothing connects before that.
 * - Every strength is lowered to `settings.toys.maxStrength` and every vibrate/pattern run is cut
 *   at `settings.toys.maxDurationMs`; the result says what really runs.
 * - Patterns are played by the host, so they outlive the action, and every one of them is
 *   cancelled by `stopAll()` — the tray item, the Settings button, app quit, engine stop, a
 *   character or session reset and a pack uninstall — and by the connection dropping.
 * - With the built-in engine, only the toys the user paired in Settings → Toys
 *   (`settings.toys.pairedDevices`) can be driven; anything else nearby that the engine connects
 *   to is shown in Settings and otherwise ignored (the global stop still stops it).
 */
import { randomUUID } from 'node:crypto';
import type { ActionContext, CapabilityHandler, HostEvent, Json, ToyDeviceView, ToyEngineState, ToysSettings, ToysStatus } from '@rp/shared';
import { RpError, clampToyMaxDuration, clampToyMaxStrength } from '@rp/shared';
import { ButtplugClient } from './buttplug.js';
import type { ButtplugDevice, ToySocket } from './buttplug.js';
import { ToyEngineError } from './toy-engine.js';

/** Shortest step a pattern may have, ms: below this a BLE toy cannot keep up anyway. */
export const TOY_STEP_MIN_MS = 50;
export const TOY_PATTERN_MAX_STEPS = 100;
/** After connecting with no toy known, scan this long for one. */
export const TOY_SCAN_MS = 10_000;
/** Reconnect backoff after an unexpected drop, while the module is on. */
export const TOY_RECONNECT_MIN_MS = 2000;
export const TOY_RECONNECT_MAX_MS = 30_000;

/** The built-in engine as the handler uses it (`ToyEngine`, or a fake in tests). */
export interface ToyEngineControl {
  ensureRunning(): Promise<string>;
  stop(): Promise<void>;
  info(): { state: ToyEngineState; error?: string };
}

/** `transport` on `toy-connected` / `toy-disconnected`: these toys hang off this computer. */
export const TOY_TRANSPORT_DESKTOP = 'desktop';
/** The connection key for the built-in engine (its port changes on every start). */
const BUILTIN = 'builtin';

export interface ToysHandlerDeps {
  settings(): Promise<ToysSettings>;
  /** The bundled engine (`connection: 'builtin'`); without it the built-in connection reports it is missing. */
  engine?: ToyEngineControl;
  /** Transport factory; the real WebSocket by default. */
  openSocket?: (url: string) => ToySocket;
  /** Raise `toy-connected` / `toy-disconnected`. */
  emit?: (event: HostEvent) => void;
  logger?: { info(msg: string): void; warn(msg: string, err?: unknown): void };
  /** Request/handshake timeout, ms (tests shorten it). */
  timeoutMs?: number;
}

interface Step {
  strength: number;
  durationMs: number;
}

interface Playback {
  id: string;
  devices: Set<number>;
  steps: Step[];
  /** null = loop until stopped or the duration cap. */
  plays: number | null;
  step: number;
  play: number;
  stepTimer?: ReturnType<typeof setTimeout>;
  endTimer?: ReturnType<typeof setTimeout>;
}

/** Which connection a settings block asks for: `BUILTIN` or the external server's address. */
function targetOf(s: ToysSettings): string {
  return s.connection === 'builtin' ? BUILTIN : s.serverUrl;
}

export function toyId(index: number): string {
  return `bp:${index}`;
}

function view(device: ButtplugDevice): ToyDeviceView {
  return { id: toyId(device.index), name: device.displayName ?? device.name, features: device.features };
}

function failed(message: string, details?: Record<string, Json>): RpError {
  return new RpError('CAPABILITY_FAILED', message, details);
}

function asObject(value: Json | undefined, what: string): Record<string, Json> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', `${what} must be an object`);
  return value;
}

function strengthArg(value: Json | undefined, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new RpError('INVALID_ARGUMENT', `${what} must be a number from 0 to 1`);
  return value;
}

function durationArg(value: Json | undefined, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) throw new RpError('INVALID_ARGUMENT', `${what} must be a positive number of milliseconds`);
  return Math.max(TOY_STEP_MIN_MS, Math.round(value));
}

function deviceArg(value: Json | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'device must be a toy id or part of its name');
  return value.trim();
}

/** Pure: the user's caps applied to a run. `requestedMs` is Infinity for a loop. */
export function clampRun(steps: Step[], plays: number | null, caps: { maxStrength: number; maxDurationMs: number }): { steps: Step[]; durationMs: number; clamped: boolean } {
  let clamped = false;
  const out = steps.map((s) => {
    const strength = Math.min(s.strength, caps.maxStrength);
    const durationMs = Math.min(s.durationMs, caps.maxDurationMs);
    if (strength < s.strength || durationMs < s.durationMs) clamped = true;
    return { strength, durationMs };
  });
  const cycle = out.reduce((sum, s) => sum + s.durationMs, 0);
  const requested = plays === null ? Infinity : cycle * plays;
  const durationMs = Math.min(requested, caps.maxDurationMs);
  if (plays !== null && durationMs < requested) clamped = true;
  return { steps: out, durationMs, clamped };
}

export class ToysHandler implements CapabilityHandler {
  readonly moduleId = 'toys';
  private client: ButtplugClient | undefined;
  /** `BUILTIN`, or the external server's address. */
  private clientTarget = '';
  private scanning = false;
  private connecting: Promise<ButtplugClient> | undefined;
  private readonly playbacks = new Map<string, Playback>();
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private reconnectDelay = TOY_RECONNECT_MIN_MS;
  private scanTimer: ReturnType<typeof setTimeout> | undefined;
  private lastError: string | undefined;
  private lastCaps: { maxStrength: number; maxDurationMs: number } | undefined;
  private disposed = false;

  constructor(private readonly deps: ToysHandlerDeps) {}

  async invoke(method: string, args: Json[], _context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'status':
        return (await this.status()) as unknown as Json;
      case 'list': {
        const client = await this.ensureConnected();
        return this.usable(client, await this.deps.settings()).map(view) as unknown as Json;
      }
      case 'vibrate': {
        const opts = asObject(args[0], 'opts');
        const strength = strengthArg(opts['strength'], 'strength');
        const durationMs = durationArg(opts['durationMs'], 'durationMs');
        const result = await this.play(deviceArg(opts['device']), [{ strength, durationMs }], 1);
        return { id: result.id, devices: result.devices, strength: result.steps[0]!.strength, durationMs: result.durationMs, clamped: result.clamped } as unknown as Json;
      }
      case 'pattern': {
        const raw = args[0];
        if (!Array.isArray(raw) || raw.length === 0 || raw.length > TOY_PATTERN_MAX_STEPS) throw new RpError('INVALID_ARGUMENT', `steps must be an array of 1..${TOY_PATTERN_MAX_STEPS} { strength, durationMs }`);
        const steps = raw.map((s, i) => {
          const step = asObject(s, `steps[${i}]`);
          return { strength: strengthArg(step['strength'], `steps[${i}].strength`), durationMs: durationArg(step['durationMs'], `steps[${i}].durationMs`) };
        });
        const opts = asObject(args[1], 'opts');
        const repeat = opts['repeat'];
        let plays: number | null = 1;
        if (repeat === true) plays = null;
        else if (repeat === undefined || repeat === null || repeat === false) plays = 1;
        else if (typeof repeat === 'number' && Number.isInteger(repeat) && repeat >= 1 && repeat <= 10_000) plays = repeat;
        else throw new RpError('INVALID_ARGUMENT', 'repeat must be true, false or a whole number of plays from 1');
        const result = await this.play(deviceArg(opts['device']), steps, plays);
        return { id: result.id, devices: result.devices, steps: result.steps, plays, durationMs: result.durationMs, clamped: result.clamped } as unknown as Json;
      }
      case 'stop': {
        const device = deviceArg(args[0]);
        if (device === undefined) {
          const client = this.client?.connected ? this.client : undefined;
          const all = client ? this.usable(client, await this.deps.settings()).map((d) => ({ id: toyId(d.index), name: view(d).name })) : [];
          await this.stopAll();
          return { stopped: all } as unknown as Json;
        }
        const client = await this.ensureConnected();
        const targets = this.resolve(client, await this.deps.settings(), device, false);
        for (const d of targets) this.release(d.index);
        await Promise.all(targets.map((d) => client.stopDevice(d.index).catch((err: unknown) => this.deps.logger?.warn(`[toys] stop ${d.name} failed`, err))));
        return { stopped: targets.map((d) => ({ id: toyId(d.index), name: view(d).name })) } as unknown as Json;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `toys.${method} is not a method`);
    }
  }

  async status(): Promise<ToysStatus> {
    const s = await this.deps.settings();
    const client = this.client?.connected ? this.client : undefined;
    const builtin = s.connection === 'builtin';
    const paired = new Set(s.pairedDevices);
    return {
      enabled: s.enabled,
      connected: client !== undefined,
      serverName: client?.serverName ?? null,
      serverUrl: builtin ? (client ? this.clientUrl : '') : s.serverUrl,
      maxStrength: clampToyMaxStrength(s.maxStrength),
      maxDurationMs: clampToyMaxDuration(s.maxDurationMs),
      devices: client ? this.usable(client, s).map(view) : [],
      playing: this.playbacks.size,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      connection: builtin ? 'builtin' : 'external',
      ...(builtin
        ? {
            engine: this.deps.engine?.info() ?? { state: 'missing' as const, error: 'This build of RPChat does not include the toy engine.' },
            scanning: this.scanning,
            found: client ? [...client.devices.values()].map((d) => ({ ...view(d), paired: paired.has(d.name) })) : [],
          }
        : {}),
    };
  }

  /**
   * The global stop: cancel every running vibrate and pattern and tell the server to stop every
   * device. Never throws and never connects; resolves once the server answered (or gave up).
   */
  async stopAll(): Promise<{ cancelled: number; sent: boolean }> {
    const cancelled = this.playbacks.size;
    for (const p of [...this.playbacks.values()]) this.cancel(p);
    let sent = false;
    const client = this.client?.connected ? this.client : undefined;
    if (client) {
      try {
        await client.stopAll();
        sent = true;
      } catch (err) {
        this.deps.logger?.warn('[toys] StopAllDevices failed', err);
      }
    }
    if (cancelled > 0 || sent) this.deps.logger?.info(`[toys] stop all: ${cancelled} running pattern(s) cancelled${sent ? ', StopAllDevices sent' : ''}`);
    return { cancelled, sent };
  }

  /** Connect now (Settings → Toys "Connect"). Throws like the sdk calls do. */
  async connect(): Promise<ToysStatus> {
    await this.ensureConnected();
    return this.status();
  }

  /**
   * Settings → Toys "Scan": connect (starting the built-in engine) and look for toys for
   * `TOY_SCAN_MS`. Found toys show up in `status().found`; pairing one is a settings change.
   */
  async scan(): Promise<ToysStatus> {
    const client = await this.ensureConnected();
    this.scanFor(client);
    return this.status();
  }

  /**
   * Settings changed: switched off → stop and disconnect; another server → stop and drop the old
   * connection (the next call connects to the new one); tighter caps → stop what is playing.
   */
  async applySettings(): Promise<void> {
    const s = await this.deps.settings();
    const caps = { maxStrength: clampToyMaxStrength(s.maxStrength), maxDurationMs: clampToyMaxDuration(s.maxDurationMs) };
    const before = this.lastCaps;
    this.lastCaps = caps;
    const pairedBefore = this.lastPaired;
    this.lastPaired = (s.pairedDevices ?? []).join('\n');
    if (!s.enabled) {
      this.cancelReconnect();
      if (this.client || this.playbacks.size > 0) {
        await this.stopAll();
        this.disconnect('switched off in Settings');
      }
      await this.deps.engine?.stop();
      return;
    }
    if (this.client && this.clientTarget !== targetOf(s)) {
      await this.stopAll();
      this.disconnect(s.connection === 'builtin' || this.clientTarget === BUILTIN ? 'connection changed' : 'server address changed');
    }
    if (s.connection !== 'builtin') await this.deps.engine?.stop();
    if (this.clientTarget !== targetOf(s)) return;
    // A toy taken off the paired list must not keep running what a character started.
    if (pairedBefore !== undefined && pairedBefore !== this.lastPaired && this.playbacks.size > 0) {
      await this.stopAll();
      return;
    }
    if (before && (caps.maxStrength < before.maxStrength || caps.maxDurationMs < before.maxDurationMs) && this.playbacks.size > 0) await this.stopAll();
  }

  private lastPaired: string | undefined;

  async dispose(): Promise<void> {
    if (this.disposed) return;
    await this.stopAll();
    this.disposed = true;
    this.cancelReconnect();
    this.disconnect('app stopping');
    await this.deps.engine?.stop();
  }

  // ---- playback ----------------------------------------------------------------------------

  private async play(device: string | undefined, steps: Step[], plays: number | null): Promise<{ id: string; devices: Array<{ id: string; name: string }>; steps: Step[]; durationMs: number; clamped: boolean }> {
    const client = await this.ensureConnected();
    const s = await this.deps.settings();
    const caps = { maxStrength: clampToyMaxStrength(s.maxStrength), maxDurationMs: clampToyMaxDuration(s.maxDurationMs) };
    const run = clampRun(steps, plays, caps);
    const targets = this.resolve(client, s, device, true);
    for (const d of targets) this.release(d.index);
    const p: Playback = { id: randomUUID(), devices: new Set(targets.map((d) => d.index)), steps: run.steps, plays, step: 0, play: 0 };
    this.playbacks.set(p.id, p);
    // The first step is sent before the call returns, so a server that refuses it fails the call.
    try {
      await this.send(client, p, run.steps[0]!.strength);
    } catch (err) {
      this.cancel(p);
      await Promise.all(targets.map((d) => client.stopDevice(d.index).catch(() => undefined)));
      throw failed(`The toy server refused the command: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!this.playbacks.has(p.id)) throw failed('The toys were stopped before the command started');
    p.endTimer = setTimeout(() => void this.finish(p), run.durationMs);
    p.stepTimer = setTimeout(() => this.next(p), run.steps[0]!.durationMs);
    return { id: p.id, devices: targets.map((d) => ({ id: toyId(d.index), name: view(d).name })), steps: run.steps, durationMs: run.durationMs, clamped: run.clamped };
  }

  private next(p: Playback): void {
    if (!this.playbacks.has(p.id)) return;
    p.step++;
    if (p.step >= p.steps.length) {
      p.step = 0;
      p.play++;
      if (p.plays !== null && p.play >= p.plays) {
        void this.finish(p);
        return;
      }
    }
    const step = p.steps[p.step]!;
    const client = this.client;
    if (client?.connected) this.send(client, p, step.strength).catch((err: unknown) => this.deps.logger?.warn('[toys] pattern step failed', err));
    p.stepTimer = setTimeout(() => this.next(p), step.durationMs);
  }

  private send(client: ButtplugClient, p: Playback, strength: number): Promise<unknown> {
    return Promise.all(
      [...p.devices].map((index) => {
        const device = client.devices.get(index);
        if (!device) return Promise.resolve();
        const scalars = device.scalars.filter((a) => a.actuatorType === 'Vibrate').map((a) => ({ index: a.index, scalar: strength, actuatorType: a.actuatorType }));
        return scalars.length > 0 ? client.scalar(index, scalars) : Promise.resolve();
      }),
    );
  }

  private async finish(p: Playback): Promise<void> {
    if (!this.playbacks.has(p.id)) return;
    this.cancel(p);
    const client = this.client;
    if (client?.connected) await Promise.all([...p.devices].map((i) => client.stopDevice(i).catch((err: unknown) => this.deps.logger?.warn('[toys] stop after a run failed', err))));
  }

  private cancel(p: Playback): void {
    if (p.stepTimer) clearTimeout(p.stepTimer);
    if (p.endTimer) clearTimeout(p.endTimer);
    this.playbacks.delete(p.id);
  }

  /** Take a device out of whatever is playing on it; a playback with no device left ends. */
  private release(index: number): void {
    for (const p of [...this.playbacks.values()]) {
      if (!p.devices.delete(index)) continue;
      if (p.devices.size === 0) this.cancel(p);
    }
  }

  /** The toys characters may drive: every connected one, or with the built-in engine the paired ones. */
  private usable(client: ButtplugClient, s: ToysSettings): ButtplugDevice[] {
    const all = [...client.devices.values()];
    if (s.connection !== 'builtin') return all;
    const paired = new Set(s.pairedDevices);
    return all.filter((d) => paired.has(d.name));
  }

  private resolve(client: ButtplugClient, s: ToysSettings, device: string | undefined, vibrate: boolean): ButtplugDevice[] {
    const all = this.usable(client, s);
    if (all.length === 0) {
      if (s.connection !== 'builtin') throw failed('No toy is connected to the Intiface server: switch one on and pair it in Intiface Central', { devices: [] });
      // Perhaps it was switched on since: look for it, so the next try can find it.
      this.scanFor(client);
      throw failed(
        s.pairedDevices.length === 0
          ? 'No toy is paired yet. The user can pair one in Settings → Toys.'
          : `No paired toy is connected. RPChat is looking for ${s.pairedDevices.join(', ')}: the user should switch it on nearby.`,
        { devices: [] },
      );
    }
    let matched: ButtplugDevice[];
    if (device === undefined) matched = all;
    else {
      const exact = all.filter((d) => toyId(d.index) === device);
      const needle = device.toLowerCase();
      matched = exact.length > 0 ? exact : all.filter((d) => d.name.toLowerCase().includes(needle) || (d.displayName ?? '').toLowerCase().includes(needle));
      if (matched.length === 0) throw new RpError('NOT_FOUND', `No toy matches "${device}"`, { devices: all.map((d) => view(d).name) });
    }
    if (!vibrate) return matched;
    const vibrators = matched.filter((d) => d.scalars.some((a) => a.actuatorType === 'Vibrate'));
    if (vibrators.length === 0) throw failed(`${device === undefined ? 'No connected toy' : `"${device}"`} can vibrate`, { devices: matched.map((d) => ({ name: view(d).name, features: d.features })) as unknown as Json });
    return vibrators;
  }

  // ---- connection ----------------------------------------------------------------------------

  private async ensureConnected(): Promise<ButtplugClient> {
    if (this.disposed) throw failed('The app is stopping');
    const s = await this.deps.settings();
    if (!s.enabled) throw failed('Toys are switched off. The user can turn them on in Settings → Toys.', { reason: 'disabled' });
    const target = targetOf(s);
    if (this.client?.connected && this.clientTarget === target) return this.client;
    if (this.client && this.clientTarget !== target) {
      await this.stopAll();
      this.disconnect(target === BUILTIN || this.clientTarget === BUILTIN ? 'connection changed' : 'server address changed');
    }
    this.connecting ??= this.openTarget(s).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async openTarget(s: ToysSettings): Promise<ButtplugClient> {
    if (s.connection !== 'builtin') return this.open(s.serverUrl, s.serverUrl, s);
    const engine = this.deps.engine;
    if (!engine) {
      this.lastError = 'This build of RPChat does not include the toy engine.';
      throw failed(`${this.lastError} The user can connect to an Intiface server instead (Settings → Toys → Advanced).`, { reason: 'engine-missing' });
    }
    let url: string;
    try {
      url = await engine.ensureRunning();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      const reason = err instanceof ToyEngineError && err.reason === 'missing' ? 'engine-missing' : 'engine-failed';
      throw failed(this.lastError, { reason });
    }
    return this.open(url, BUILTIN, s);
  }

  private clientUrl = '';

  private async open(url: string, target: string, s: ToysSettings): Promise<ButtplugClient> {
    const builtin = target === BUILTIN;
    let client: ButtplugClient | undefined;
    try {
      client = await ButtplugClient.connect(url, {
        ...(this.deps.openSocket ? { open: this.deps.openSocket } : {}),
        ...(this.deps.timeoutMs !== undefined ? { timeoutMs: this.deps.timeoutMs } : {}),
        events: {
          onClose: (reason) => this.onClientClose(client, reason),
          onDeviceRemoved: (index) => {
            this.release(index);
          },
        },
      });
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      if (builtin) throw failed(`Could not connect to RPChat's toy engine: ${this.lastError}`, { reason: 'engine-failed' });
      throw failed(`Could not reach the Intiface server at ${url}: ${this.lastError}. Start Intiface Central and its server, or check the address in Settings → Toys.`, { reason: 'unreachable', url });
    }
    if (this.disposed) {
      client.close('app stopping');
      throw failed('The app is stopping');
    }
    this.client = client;
    this.clientUrl = url;
    this.clientTarget = target;
    this.lastError = undefined;
    this.reconnectDelay = TOY_RECONNECT_MIN_MS;
    this.cancelReconnect();
    const devices = this.usable(client, s).map(view);
    this.deps.logger?.info(`[toys] connected to ${client.serverName ?? 'Buttplug server'} at ${url}${builtin ? ' (built-in engine)' : ''} (${devices.length} toy(s))`);
    this.deps.emit?.({ name: 'toy-connected', data: { server: client.serverName, devices, transport: TOY_TRANSPORT_DESKTOP } as unknown as Json, at: new Date().toISOString() });
    // Look for toys when none is known yet, or (built-in) when a paired one is not connected.
    const names = new Set([...client.devices.values()].map((d) => d.name));
    if (client.devices.size === 0 || (builtin && s.pairedDevices.some((n) => !names.has(n)))) this.scanFor(client);
    return client;
  }

  /** Look for toys for `TOY_SCAN_MS`. Errors (no Bluetooth adapter, say) are only logged. */
  private scanFor(client: ButtplugClient): void {
    if (this.scanning) return;
    this.scanning = true;
    client.startScanning().then(
      () => {
        if (this.scanTimer) clearTimeout(this.scanTimer);
        this.scanTimer = setTimeout(() => {
          this.scanTimer = undefined;
          this.scanning = false;
          if (client.connected) client.stopScanning().catch(() => undefined);
        }, TOY_SCAN_MS);
      },
      (err: unknown) => {
        this.scanning = false;
        this.deps.logger?.warn('[toys] StartScanning failed', err);
      },
    );
  }

  private onClientClose(client: ButtplugClient | undefined, reason: string): void {
    // A failed connect closes a client that never became ours.
    if (!client || client !== this.client) return;
    this.client = undefined;
    if (this.scanTimer) clearTimeout(this.scanTimer);
    this.scanTimer = undefined;
    this.scanning = false;
    // Nothing can reach the toys now; Intiface stops them itself when a client goes away.
    const cancelled = this.playbacks.size;
    for (const p of [...this.playbacks.values()]) this.cancel(p);
    this.lastError = reason;
    this.deps.logger?.info(`[toys] disconnected (${reason})${cancelled > 0 ? `; ${cancelled} running pattern(s) cancelled` : ''}`);
    this.deps.emit?.({ name: 'toy-disconnected', data: { reason, transport: TOY_TRANSPORT_DESKTOP }, at: new Date().toISOString() });
    if (!this.intentional && !this.disposed) this.scheduleReconnect();
  }

  private intentional = false;

  private disconnect(reason: string): void {
    const client = this.client;
    if (!client) return;
    this.intentional = true;
    try {
      client.close(reason);
    } finally {
      this.intentional = false;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(TOY_RECONNECT_MAX_MS, this.reconnectDelay * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void (async () => {
        if (this.disposed || this.client?.connected) return;
        const s = await this.deps.settings();
        if (!s.enabled) return;
        try {
          await this.ensureConnected();
        } catch {
          this.scheduleReconnect();
        }
      })();
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }
}
