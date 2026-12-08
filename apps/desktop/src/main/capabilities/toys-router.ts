/**
 * `sdk.toys` across both places a toy can be connected (docs/spec/companion.md §6.1):
 *
 * - **desktop**: the user's Intiface server (`toys.ts`, `bp:<n>` ids), unchanged;
 * - **phone**: toys paired with the phone companion over Bluetooth (`phone:<id>` ids), driven with
 *   the phone's `toys` ability through `CompanionGateway.call`.
 *
 * `device` picks where a call goes: left out, every toy in both places; `"desktop"` or a `bp:` id,
 * the desktop only; `"phone"`, a paired phone's id or name, or a `phone:` id, the phone only; any
 * other text, the toys whose name contains it, in both places.
 *
 * Safety:
 * - The desktop's caps (Settings → Toys `maxStrength` / `maxDurationMs`) go with every phone call,
 *   and the phone applies them under its own, possibly stricter, caps. Patterns run on the phone,
 *   which stops its toys the moment the desktop link drops.
 * - `stopAll()` (tray, Settings, quit, resets, uninstall, the phone's Stop) stops the phone's toys too.
 * - While a phone reports driving, the gateway refuses `toys.vibrate` / `toys.pattern` with
 *   `details.reason: 'driving'` before sending (`drivingRefuses`), and the phone refuses them too.
 *   `list`, `status` and `stop` stay allowed.
 * - The Intiface connection itself is `toys.ts`'s business; this file only routes and merges.
 */
import { randomUUID } from 'node:crypto';
import type { ActionContext, CapabilityHandler, HostEvent, Json, ToyCaps, ToyDeviceView, ToysSettings, ToysStatus } from '@rp/shared';
import { RpError, characterRef, globalToyCaps, stricterToyCaps } from '@rp/shared';
import type { PhoneEvent } from '../companion/gateway.js';

export const PHONE_TOY_PREFIX = 'phone:';
/** How long a phone has to answer a toys call. */
export const PHONE_TOYS_TIMEOUT_MS = 10_000;
/** `status()` never waits long for a phone: it must stay cheap and never fail. */
export const PHONE_TOYS_STATUS_TIMEOUT_MS = 4000;
/**
 * A toy event the phone queued while offline describes a past the desktop already reported (it
 * raised `toy-disconnected` when the phone dropped): older than this, it is dropped.
 */
export const PHONE_TOY_EVENT_MAX_AGE_MS = 120_000;

/** The part of `CompanionGateway` the phone toys need. */
export interface PhoneToysGateway {
  call(device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  onlineWith(ability: string): Array<{ id: string; name: string }>;
  device(device: string): { id: string; name: string; online: boolean; abilities: string[] } | undefined;
  onPhoneEvent(listener: (event: PhoneEvent) => void): () => void;
  onConnectionChange(listener: (device: { id: string; name: string }, online: boolean) => void): () => void;
}

/** The part of `ToysHandler` (Intiface) the router drives. */
export interface DesktopToys {
  invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void>;
  status(): Promise<ToysStatus>;
  stopAll(): Promise<{ cancelled: number; sent: boolean }>;
  connect(): Promise<ToysStatus>;
  /** Settings → Toys: look for Bluetooth toys with the built-in engine. */
  scan(): Promise<ToysStatus>;
  applySettings(): Promise<void>;
  dispose(): Promise<void>;
}

export interface ToysRouterDeps {
  desktop: DesktopToys;
  settings(): Promise<ToysSettings>;
  /** The companion gateway, once there is one. */
  gateway(): PhoneToysGateway | undefined;
  emit?: (event: HostEvent) => void;
  logger?: { info(msg: string): void; warn(msg: string, err?: unknown): void };
  now?: () => number;
}

type Caps = ToyCaps;
type Named = { id: string; name: string; transport: 'desktop' | 'phone'; device?: string; caps?: Caps };

/** Where a call goes. `phones` are device ids or names for `gateway.call`; `toy` is passed on as the toy filter. */
interface Scope {
  desktop: boolean;
  /** Text for the desktop's own `device` (an id or part of a name), or undefined for every toy. */
  desktopDevice?: string;
  phones: string[];
  /** The phone's `toy` argument: a bare phone toy id or part of a name. */
  phoneToy?: string;
  /** Whether the caller named one place (an error there is the answer, not a skipped part). */
  single: boolean;
}

/** `toy-connected` / `toy-disconnected` from `toys.ts` (Intiface), with the transport added. */
export function tagDesktopToyEvent(event: HostEvent): HostEvent {
  if (event.name !== 'toy-connected' && event.name !== 'toy-disconnected') return event;
  const data = (event.data && typeof event.data === 'object' && !Array.isArray(event.data) ? event.data : {}) as Record<string, Json>;
  const devices = Array.isArray(data['devices']) ? data['devices'].map((d) => (d && typeof d === 'object' && !Array.isArray(d) ? { ...d, transport: 'desktop' } : d)) : undefined;
  return { ...event, data: { ...data, ...(devices ? { devices } : {}), transport: 'desktop' } };
}

function failed(message: string, details?: Record<string, Json>): RpError {
  return new RpError('CAPABILITY_FAILED', message, details);
}

function asObject(value: Json | undefined, what: string): Record<string, Json> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', `${what} must be an object`);
  return value;
}

function deviceArg(value: Json | undefined): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) throw new RpError('INVALID_ARGUMENT', 'device must be "phone", "desktop", a toy id or part of its name');
  return value.trim();
}

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown, max = 64): string | undefined => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const reasonOf = (err: unknown): string | undefined => (err instanceof RpError ? str(rec(err.details)['reason']) : undefined);

/** A `caps` object from the phone, or undefined when it is not one. */
function capsOf(raw: unknown): Caps | undefined {
  const c = rec(raw);
  const strength = num(c['maxStrength']);
  const duration = num(c['maxDurationMs']);
  if (strength === undefined || duration === undefined) return undefined;
  return { maxStrength: Math.max(0, Math.min(1, strength)), maxDurationMs: Math.max(0, Math.round(duration)) };
}

/**
 * A phone toy as the phone describes it, as `list()` shows it. `desktopCaps` (Settings → Toys)
 * lowers the toy's caps as the phone reported them (`caps`: the stricter of the phone's own and
 * the toy's), since the phone applies all three.
 */
export function phoneToyView(raw: unknown, device: string, desktopCaps?: Caps): ToyDeviceView | undefined {
  const t = rec(raw);
  const id = str(t['id'], 32);
  const name = str(t['name']);
  if (!id || !/^[a-z0-9-]+$/.test(id) || !name) return undefined;
  const features = Array.isArray(t['features']) ? t['features'].filter((f): f is string => typeof f === 'string').slice(0, 6) : [];
  const battery = num(t['battery']);
  const phoneCaps = capsOf(t['caps']);
  // Only a phone that reports a toy's caps (app versions with per-toy caps) gets them: an older
  // one may have stricter caps of its own that the desktop does not know.
  const caps = phoneCaps && desktopCaps ? stricterToyCaps(desktopCaps, phoneCaps) : phoneCaps;
  return { id: PHONE_TOY_PREFIX + id, name, features, transport: 'phone', device, ...(battery !== undefined ? { battery: Math.max(0, Math.min(100, Math.round(battery))) } : {}), ...(caps ? { caps } : {}) };
}

function phoneNamed(raw: unknown, device: string, desktopCaps?: Caps): Named[] {
  return (Array.isArray(raw) ? raw : [])
    .map((t) => phoneToyView(t, device, desktopCaps))
    .filter((t): t is ToyDeviceView => t !== undefined)
    .map((t) => ({ id: t.id, name: t.name, transport: 'phone' as const, device, ...(t.caps ? { caps: t.caps } : {}) }));
}

function desktopNamed(raw: unknown): Named[] {
  return (Array.isArray(raw) ? raw : []).map(rec).map((d) => {
    const caps = capsOf(d['caps']);
    return { id: String(d['id']), name: String(d['name']), transport: 'desktop' as const, ...(caps ? { caps } : {}) };
  });
}

/** The error to throw when every part of a call failed: a real failure beats "no such toy". */
function pickError(errors: unknown[]): unknown {
  return errors.find((e) => !(e instanceof RpError && e.code === 'NOT_FOUND')) ?? errors[0];
}

export class ToysRouter implements CapabilityHandler {
  readonly moduleId = 'toys';
  /** The phone toys each phone last reported, by device id, for `toy-disconnected` when it drops. */
  private readonly phoneToys = new Map<string, { name: string; toys: Map<string, ToyDeviceView> }>();
  private unsubscribe: Array<() => void> = [];
  private attached: PhoneToysGateway | undefined;
  private lastCaps: Caps | undefined;

  constructor(private readonly deps: ToysRouterDeps) {}

  private get now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Hear the phones' toy events and their connection changes. Called once the gateway exists. */
  attach(gateway: PhoneToysGateway): void {
    if (this.attached === gateway) return;
    this.detach();
    this.attached = gateway;
    this.unsubscribe = [gateway.onPhoneEvent((e) => this.onPhoneEvent(e)), gateway.onConnectionChange((d, online) => this.onConnection(d, online))];
  }

  private detach(): void {
    for (const u of this.unsubscribe) u();
    this.unsubscribe = [];
    this.attached = undefined;
  }

  private gateway(): PhoneToysGateway | undefined {
    const g = this.deps.gateway();
    if (g) this.attach(g);
    return g;
  }

  private async caps(): Promise<Caps> {
    return globalToyCaps(await this.deps.settings());
  }

  // ---- routing ------------------------------------------------------------------------------

  private async scope(device: string | undefined): Promise<Scope> {
    const g = this.gateway();
    const online = (): string[] => (g ? g.onlineWith('toys').map((d) => d.id) : []);
    if (device === undefined) return { desktop: (await this.deps.settings()).enabled, phones: online(), single: false };
    const lower = device.toLowerCase();
    if (lower === 'desktop') return { desktop: true, phones: [], single: true };
    if (lower.startsWith('bp:')) return { desktop: true, desktopDevice: device, phones: [], single: true };
    if (lower === 'phone') return { desktop: false, phones: ['phone'], single: true };
    if (lower.startsWith(PHONE_TOY_PREFIX)) {
      const id = device.slice(PHONE_TOY_PREFIX.length);
      const owner = [...this.phoneToys.entries()].find(([, p]) => p.toys.has(device))?.[0];
      return { desktop: false, phones: owner ? [owner] : g ? online() : ['phone'], phoneToy: id, single: true };
    }
    // A paired phone named by its id or name: every toy on that phone.
    const phone = g?.device(device);
    if (phone && (phone.id === device || phone.name === device)) return { desktop: false, phones: [phone.id], single: true };
    // Part of a toy's name: look in both places.
    return { desktop: (await this.deps.settings()).enabled, desktopDevice: device, phones: online(), phoneToy: device, single: false };
  }

  private phoneCall(device: string, method: string, args: Record<string, unknown>, timeoutMs = PHONE_TOYS_TIMEOUT_MS): Promise<unknown> {
    const g = this.gateway();
    if (!g) throw failed('The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
    return g.call(device, 'toys', method, args, timeoutMs);
  }

  private phoneName(device: string): string {
    return this.gateway()?.device(device)?.name ?? device;
  }

  /**
   * Run one call in every place the scope names. Resolves with the parts that worked; when none
   * did, throws the most telling error. A part that failed while another worked is reported in
   * `skipped`, so the pack can say "the phone toy is not there".
   */
  private async fanOut<T>(scope: Scope, desktopPart: () => Promise<T>, phonePart: (device: string) => Promise<T>): Promise<{ parts: T[]; skipped: Array<Record<string, Json>> }> {
    const jobs: Array<{ where: Record<string, Json>; run: () => Promise<T> }> = [];
    if (scope.desktop) jobs.push({ where: { transport: 'desktop' }, run: desktopPart });
    for (const d of scope.phones) jobs.push({ where: { transport: 'phone', device: this.phoneName(d) }, run: () => phonePart(d) });
    if (jobs.length === 0) {
      throw failed('No toys are available. The user can turn on Settings → Toys (Intiface on this computer), or pair a toy in the phone companion (Toys) and let the desktop use it.', { reason: 'disabled' });
    }
    const settled = await Promise.allSettled(jobs.map((j) => j.run()));
    const parts: T[] = [];
    const errors: unknown[] = [];
    const skipped: Array<Record<string, Json>> = [];
    settled.forEach((r, i) => {
      if (r.status === 'fulfilled') parts.push(r.value);
      else {
        errors.push(r.reason);
        const reason = reasonOf(r.reason) ?? (r.reason instanceof RpError ? r.reason.code.toLowerCase() : 'failed');
        skipped.push({ ...jobs[i]!.where, reason, message: r.reason instanceof Error ? r.reason.message : String(r.reason) });
      }
    });
    if (parts.length === 0) throw pickError(errors);
    return { parts, skipped };
  }

  // ---- the sdk ------------------------------------------------------------------------------

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'status':
        return (await this.sdkStatus(deviceArg(asObject(args[0], 'opts')['device']))) as unknown as Json;
      case 'list':
        return (await this.list(deviceArg(asObject(args[0], 'opts')['device']), context)) as unknown as Json;
      case 'vibrate':
        return this.vibrate(asObject(args[0], 'opts'), context);
      case 'pattern':
        return this.pattern(args[0], asObject(args[1], 'opts'), context);
      case 'stop': {
        // stop("bp:0") as before, or stop({ device }).
        const a = args[0];
        const device = a !== null && typeof a === 'object' && !Array.isArray(a) ? deviceArg(a['device']) : deviceArg(a);
        return this.stop(device, context);
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `toys.${method} is not a method`);
    }
  }

  private async list(device: string | undefined, context: ActionContext): Promise<ToyDeviceView[]> {
    const scope = await this.scope(device);
    // A name filters list() too: the toys that match, in both places.
    const nameFilter = !scope.single && scope.desktopDevice !== undefined ? scope.desktopDevice.toLowerCase() : undefined;
    const { parts } = await this.fanOut<ToyDeviceView[]>(
      scope,
      async () => {
        const all = ((await this.deps.desktop.invoke('list', [], context)) ?? []) as unknown as ToyDeviceView[];
        const tagged = all.map((d) => ({ ...d, transport: 'desktop' as const }));
        return scope.desktopDevice && scope.single ? tagged.filter((d) => d.id === scope.desktopDevice) : tagged;
      },
      async (d) => {
        const name = this.phoneName(d);
        const caps = await this.caps();
        const r = rec(await this.phoneCall(d, 'list', { characterRef: characterRef(context.packId, context.characterId) }));
        const views = (Array.isArray(r['toys']) ? r['toys'] : []).map((t) => phoneToyView(t, name, caps)).filter((t): t is ToyDeviceView => t !== undefined);
        this.remember(this.gateway()?.device(d)?.id ?? d, name, views);
        return scope.phoneToy && scope.single ? views.filter((v) => v.id === PHONE_TOY_PREFIX + scope.phoneToy) : views;
      },
    );
    const all = parts.flat();
    return nameFilter ? all.filter((d) => d.name.toLowerCase().includes(nameFilter) || d.id.toLowerCase() === nameFilter) : all;
  }

  private async vibrate(opts: Record<string, Json>, context: ActionContext): Promise<Json> {
    // The desktop checks its own arguments; the phone gets the same checks before anything is sent.
    const strength = opts['strength'];
    const durationMs = opts['durationMs'];
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 1) throw new RpError('INVALID_ARGUMENT', 'strength must be a number from 0 to 1');
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) throw new RpError('INVALID_ARGUMENT', 'durationMs must be a positive number of milliseconds');
    const scope = await this.scope(deviceArg(opts['device']));
    const caps = await this.caps();
    const { parts, skipped } = await this.fanOut<Record<string, unknown>>(
      scope,
      async () => rec(await this.deps.desktop.invoke('vibrate', [{ strength, durationMs, ...(scope.desktopDevice ? { device: scope.desktopDevice } : {}) }], context)),
      async (d) => ({ ...rec(await this.phoneCall(d, 'vibrate', { characterRef: characterRef(context.packId, context.characterId), strength, durationMs, caps, ...(scope.phoneToy ? { toy: scope.phoneToy } : {}) })), device: this.phoneName(d) }),
    );
    return this.merged(parts, skipped, scope, caps, (p) => ({ strength: Math.max(...p.map((x) => num(x['strength']) ?? 0)) }));
  }

  private async pattern(steps: Json | undefined, opts: Record<string, Json>, context: ActionContext): Promise<Json> {
    if (!Array.isArray(steps) || steps.length === 0) throw new RpError('INVALID_ARGUMENT', 'steps must be an array of 1..100 { strength, durationMs }');
    const scope = await this.scope(deviceArg(opts['device']));
    const repeat = opts['repeat'];
    const caps = await this.caps();
    const { parts, skipped } = await this.fanOut<Record<string, unknown>>(
      scope,
      async () => rec(await this.deps.desktop.invoke('pattern', [steps, { ...(repeat !== undefined ? { repeat } : {}), ...(scope.desktopDevice ? { device: scope.desktopDevice } : {}) }], context)),
      async (d) => ({ ...rec(await this.phoneCall(d, 'pattern', { characterRef: characterRef(context.packId, context.characterId), steps, caps, ...(repeat !== undefined && repeat !== null ? { repeat } : {}), ...(scope.phoneToy ? { toy: scope.phoneToy } : {}) })), device: this.phoneName(d) }),
    );
    return this.merged(parts, skipped, scope, caps, (p) => ({ steps: (p[0]!['steps'] ?? []) as Json, plays: (p[0]!['plays'] ?? null) as Json }));
  }

  /** One playback result out of each place's: every toy, the longest duration, clamped if any part was. */
  private merged(parts: Array<Record<string, unknown>>, skipped: Array<Record<string, Json>>, scope: Scope, caps: Caps, extra: (parts: Array<Record<string, unknown>>) => Record<string, Json>): Json {
    const devices: Named[] = [];
    for (const p of parts) {
      if (Array.isArray(p['toys'])) {
        // A phone's answer: `toys` with bare ids, and the phone's name added here.
        const device = str(p['device']) ?? '';
        devices.push(...phoneNamed(p['toys'].map((t) => ({ ...rec(t), features: [] })), device, caps));
      } else devices.push(...desktopNamed(p['devices']));
    }
    const out: Record<string, Json> = {
      id: parts.length === 1 ? (str(parts[0]!['id'], 128) ?? randomUUID()) : randomUUID(),
      devices: devices.map((d) => ({ id: d.id, name: d.name, transport: d.transport, ...(d.device ? { device: d.device } : {}), ...(d.caps ? { caps: d.caps } : {}) })) as unknown as Json,
      ...extra(parts),
      durationMs: Math.max(...parts.map((p) => num(p['durationMs']) ?? 0)),
      clamped: parts.some((p) => p['clamped'] === true),
    };
    if (!scope.single && skipped.length > 0) out['skipped'] = skipped;
    return out;
  }

  private async stop(device: string | undefined, context: ActionContext): Promise<Json> {
    if (device === undefined) {
      const desktop = rec(await this.deps.desktop.invoke('stop', [], context));
      const phones = await this.stopPhones();
      return { stopped: [...desktopNamed(desktop['stopped']), ...phones] } as unknown as Json;
    }
    const scope = await this.scope(device);
    const { parts } = await this.fanOut<Named[]>(
      scope,
      async () => desktopNamed(rec(await this.deps.desktop.invoke('stop', scope.desktopDevice ? [scope.desktopDevice] : [], context))['stopped']),
      async (d) => phoneNamed(rec(await this.phoneCall(d, 'stop', { characterRef: characterRef(context.packId, context.characterId), ...(scope.phoneToy ? { toy: scope.phoneToy } : {}) }))['stopped'], this.phoneName(d)),
    );
    return { stopped: parts.flat() } as unknown as Json;
  }

  /** Stop every toy on every connected phone. Never throws. */
  private async stopPhones(): Promise<Named[]> {
    const g = this.gateway();
    if (!g) return [];
    const phones = g.onlineWith('toys');
    const results = await Promise.allSettled(phones.map(async (p) => phoneNamed(rec(await g.call(p.id, 'toys', 'stop', {}, PHONE_TOYS_STATUS_TIMEOUT_MS))['stopped'], p.name)));
    const out: Named[] = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') out.push(...r.value);
      else this.deps.logger?.warn(`[toys] stopping the toys on ${phones[i]!.name} failed`, r.reason);
    });
    return out;
  }

  /**
   * `sdk.toys.status({ device? })`: never connects and never fails. Without `device`, both places:
   * `connected` is true when either can play, `devices` lists every toy with its `transport`, and
   * `phones` says what each connected phone allows.
   */
  async sdkStatus(device?: string): Promise<Record<string, unknown>> {
    const desktop = await this.deps.desktop.status();
    const desktopPart = { ...desktop, devices: desktop.devices.map((d) => ({ ...d, transport: 'desktop' as const })), transport: 'desktop' as const };
    const lower = device?.toLowerCase();
    if (lower === 'desktop' || lower?.startsWith('bp:')) return desktopPart;
    const g = this.gateway();
    const phoneStatus = async (id: string): Promise<Record<string, unknown>> => {
      const d = g?.device(id);
      if (!d) return { device: null, enabled: false, connected: false, devices: [], playing: 0, maxStrength: desktop.maxStrength, maxDurationMs: desktop.maxDurationMs };
      const base = { device: d.name, enabled: d.abilities.includes('toys'), connected: false, devices: [] as ToyDeviceView[], playing: 0, maxStrength: desktop.maxStrength, maxDurationMs: desktop.maxDurationMs };
      if (!d.online || !base.enabled) return base;
      try {
        const r = rec(await g!.call(d.id, 'toys', 'status', {}, PHONE_TOYS_STATUS_TIMEOUT_MS));
        const desktopCaps = { maxStrength: desktop.maxStrength, maxDurationMs: desktop.maxDurationMs };
        const devices = (Array.isArray(r['toys']) ? r['toys'] : []).map((t) => phoneToyView(t, d.name, desktopCaps)).filter((t): t is ToyDeviceView => t !== undefined);
        this.remember(d.id, d.name, devices);
        return {
          ...base,
          connected: true,
          devices,
          playing: num(r['playing']) ?? 0,
          // What really applies: the stricter of the desktop's caps and the phone's own.
          maxStrength: Math.min(desktop.maxStrength, num(r['maxStrength']) ?? 1),
          maxDurationMs: Math.min(desktop.maxDurationMs, num(r['maxDurationMs']) ?? Infinity),
        };
      } catch (err) {
        return { ...base, lastError: err instanceof Error ? err.message : String(err), ...(reasonOf(err) ? { reason: reasonOf(err) } : {}) };
      }
    };
    if (device !== undefined) {
      // "phone", a phone toy id or a phone's id or name.
      const id = lower === 'phone' || lower?.startsWith(PHONE_TOY_PREFIX) ? 'phone' : device;
      const p = await phoneStatus(id);
      return { enabled: p['enabled'], connected: p['connected'], serverName: p['device'], maxStrength: p['maxStrength'], maxDurationMs: p['maxDurationMs'], devices: p['devices'], playing: p['playing'], transport: 'phone', device: p['device'], ...(p['lastError'] ? { lastError: p['lastError'] } : {}) };
    }
    const phones = await Promise.all((g?.onlineWith('toys') ?? []).map((p) => phoneStatus(p.id)));
    const { transport: _desktopOnly, ...shared } = desktopPart;
    return {
      ...shared,
      enabled: desktop.enabled || phones.some((p) => p['enabled'] === true),
      connected: desktop.connected || phones.some((p) => p['connected'] === true),
      devices: [...desktopPart.devices, ...phones.flatMap((p) => p['devices'] as ToyDeviceView[])],
      playing: desktop.playing + phones.reduce((n, p) => n + ((p['playing'] as number) ?? 0), 0),
      desktop: { enabled: desktop.enabled, connected: desktop.connected, serverName: desktop.serverName, playing: desktop.playing },
      phones,
    };
  }

  // ---- what the host calls -------------------------------------------------------------------

  /** Settings → Toys: the Intiface server's state (the phone has its own screen). */
  status(): Promise<ToysStatus> {
    return this.deps.desktop.status();
  }

  /** Settings → Toys: scan for the desktop's Bluetooth toys (the phone pairs its own in the app). */
  scan(): Promise<ToysStatus> {
    return this.deps.desktop.scan();
  }

  connect(): Promise<ToysStatus> {
    return this.deps.desktop.connect();
  }

  /**
   * The global stop (tray, Settings, quit, resets, uninstall, the phone's Stop): every desktop toy
   * and every toy on every connected phone. Never throws.
   */
  async stopAll(): Promise<{ cancelled: number; sent: boolean; phones: number }> {
    const [desktop, phones] = await Promise.all([
      this.deps.desktop.stopAll().catch((err: unknown) => {
        this.deps.logger?.warn('[toys] stop all on the desktop failed', err);
        return { cancelled: 0, sent: false };
      }),
      this.stopPhones(),
    ]);
    return { ...desktop, phones: phones.length };
  }

  /** Settings changed: the desktop follows; tighter caps also stop what the phones play (they got the old caps). */
  async applySettings(): Promise<void> {
    await this.deps.desktop.applySettings();
    const caps = await this.caps();
    const before = this.lastCaps;
    this.lastCaps = caps;
    if (before && (caps.maxStrength < before.maxStrength || caps.maxDurationMs < before.maxDurationMs)) await this.stopPhones();
  }

  async dispose(): Promise<void> {
    await Promise.all([this.deps.desktop.dispose(), this.stopPhones()]);
    this.detach();
  }

  // ---- phone events --------------------------------------------------------------------------

  private remember(deviceId: string, name: string, toys: ToyDeviceView[]): void {
    this.phoneToys.set(deviceId, { name, toys: new Map(toys.map((t) => [t.id, t])) });
  }

  private onPhoneEvent(e: PhoneEvent): void {
    if (e.name !== 'toy-connected' && e.name !== 'toy-disconnected') return;
    if (this.now - e.at > PHONE_TOY_EVENT_MAX_AGE_MS) return;
    const at = new Date(e.at).toISOString();
    const known = this.phoneToys.get(e.device.id) ?? { name: e.device.name, toys: new Map<string, ToyDeviceView>() };
    known.name = e.device.name;
    this.phoneToys.set(e.device.id, known);
    if (e.name === 'toy-connected') {
      // Events say `label` (a Dart event class cannot have a `name` field); call results say `name`.
      const view = phoneToyView({ ...e.data, name: e.data['label'] }, e.device.name);
      if (!view) return;
      known.toys.set(view.id, view);
      this.deps.logger?.info(`[toys] ${view.name} connected on ${e.device.name}`);
      this.deps.emit?.({ name: 'toy-connected', data: { server: e.device.name, devices: [view] as unknown as Json, transport: 'phone', device: e.device.name }, at });
      return;
    }
    const id = PHONE_TOY_PREFIX + String(e.data['id'] ?? '');
    const name = str(e.data['label']) ?? known.toys.get(id)?.name ?? id;
    known.toys.delete(id);
    const reason = str(e.data['reason']) ?? 'lost';
    this.deps.logger?.info(`[toys] ${name} went away on ${e.device.name} (${reason})`);
    this.deps.emit?.({ name: 'toy-disconnected', data: { reason, transport: 'phone', device: e.device.name, devices: [{ id, name, transport: 'phone', device: e.device.name }] }, at });
  }

  /** A phone dropped off: its toys stopped there (the phone's dead-man stop); say so once. */
  private onConnection(device: { id: string; name: string }, online: boolean): void {
    if (online) return;
    const known = this.phoneToys.get(device.id);
    this.phoneToys.delete(device.id);
    if (!known || known.toys.size === 0) return;
    const devices = [...known.toys.values()].map((t) => ({ id: t.id, name: t.name, transport: 'phone', device: device.name }));
    this.deps.logger?.info(`[toys] ${device.name} went offline; its ${devices.length} toy(s) stopped there`);
    this.deps.emit?.({ name: 'toy-disconnected', data: { reason: 'phone-offline', transport: 'phone', device: device.name, devices }, at: new Date(this.now).toISOString() });
  }
}
