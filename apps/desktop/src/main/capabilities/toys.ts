/**
 * `sdk.toys`: toys paired with the phone companion over Bluetooth (`phone:<id>` ids), driven with
 * the phone's `toys` ability through `CompanionGateway.call` (docs/spec/companion.md).
 *
 * `device` picks where a call goes: left out, every toy on every connected phone; `"phone"`, a
 * paired phone's id or name, or a `phone:` id, that phone (or toy); any other text, the toys whose
 * name contains it across connected phones.
 *
 * Safety:
 * - The desktop's caps (Settings → Toys `maxStrength` / `maxDurationMs`) go with every phone call,
 *   and the phone applies them under its own, possibly stricter, global and per-toy caps. Patterns
 *   run on the phone, which stops its toys the moment the desktop link drops.
 * - `stopAll()` (tray, Settings, quit, resets, uninstall, the phone's Stop) stops every connected
 *   phone's toys.
 * - While a phone reports driving, the gateway refuses `toys.vibrate` / `toys.pattern` with
 *   `details.reason: 'driving'` before sending (`drivingRefuses`), and the phone refuses them too.
 *   `list`, `status` and `stop` stay allowed.
 */
import { randomUUID } from 'node:crypto';
import type { ActionContext, CapabilityHandler, HostEvent, Json, ToyCaps, ToyDeviceView, ToyPhoneStatus, ToysSettings, ToysStatus } from '@rp/shared';
import { RpError, characterRef, globalToyCaps, stricterToyCaps } from '@rp/shared';

export const PHONE_TOY_PREFIX = 'phone:';
/** Maximum number of steps allowed in one `pattern` call. */
export const TOY_PATTERN_MAX_STEPS = 100;
/** How long a phone has to answer a toys call. */
export const PHONE_TOYS_TIMEOUT_MS = 10_000;
/** `status()` never waits long for a phone: it must stay cheap and never fail. */
export const PHONE_TOYS_STATUS_TIMEOUT_MS = 4000;
/**
 * A toy event the phone queued while offline describes a past the desktop already reported (it
 * raised `toy-disconnected` when the phone dropped): older than this, it is dropped.
 */
export const PHONE_TOY_EVENT_MAX_AGE_MS = 120_000;

/** An event from a phone that the gateway does not handle itself. */
export interface PhoneEvent {
  device: { id: string; name: string };
  name: string;
  data: Record<string, unknown>;
  /** When it happened on the phone (ms). */
  at: number;
}

/** The part of a phone gateway the phone toys need. */
export interface PhoneToysGateway {
  call(device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  onlineWith(ability: string): Array<{ id: string; name: string }>;
  device(device: string): { id: string; name: string; online: boolean; abilities: string[] } | undefined;
  onPhoneEvent(listener: (event: PhoneEvent) => void): () => void;
  onConnectionChange(listener: (device: { id: string; name: string }, online: boolean) => void): () => void;
}

export interface ToysHandlerDeps {
  settings(): Promise<ToysSettings>;
  /** The companion gateway, once there is one. */
  gateway(): PhoneToysGateway | undefined;
  emit?: (event: HostEvent) => void;
  logger?: { info(msg: string): void; warn(msg: string, err?: unknown): void };
  now?: () => number;
}

type Caps = ToyCaps;
type Named = { id: string; name: string; transport: 'phone'; device?: string; caps?: Caps };

/** Where a call goes. `phones` are device ids or names for `gateway.call`; `phoneToy` is passed on as the toy filter. */
interface Scope {
  phones: string[];
  /** The phone's `toy` argument: a bare phone toy id or part of a name. */
  phoneToy?: string;
  /** Whether the caller named one phone or one toy id (an error there is the answer, not a skipped part). */
  single: boolean;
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
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) throw new RpError('INVALID_ARGUMENT', 'device must be "phone", a toy id or part of its name');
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

/** The error to throw when every part of a call failed: a real failure beats "no such toy". */
function pickError(errors: unknown[]): unknown {
  return errors.find((e) => !(e instanceof RpError && e.code === 'NOT_FOUND')) ?? errors[0];
}

export class ToysHandler implements CapabilityHandler {
  readonly moduleId = 'toys';
  /** The phone toys each phone last reported, by device id, for `toy-disconnected` when it drops. */
  private readonly phoneToys = new Map<string, { name: string; toys: Map<string, ToyDeviceView> }>();
  private unsubscribe: Array<() => void> = [];
  private attached: PhoneToysGateway | undefined;
  private lastCaps: Caps | undefined;

  constructor(private readonly deps: ToysHandlerDeps) {}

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

  private scope(device: string | undefined): Scope {
    const g = this.gateway();
    const online = (): string[] => (g ? g.onlineWith('toys').map((d) => d.id) : []);
    if (device === undefined) return { phones: online(), single: false };
    const lower = device.toLowerCase();
    if (lower === 'phone') return { phones: ['phone'], single: true };
    if (lower.startsWith(PHONE_TOY_PREFIX)) {
      const id = device.slice(PHONE_TOY_PREFIX.length);
      const owner = [...this.phoneToys.entries()].find(([, p]) => p.toys.has(device))?.[0];
      return { phones: owner ? [owner] : g ? online() : ['phone'], phoneToy: id, single: true };
    }
    // A paired phone named by its id or name: every toy on that phone.
    const phone = g?.device(device);
    if (phone && (phone.id === device || phone.name === device)) return { phones: [phone.id], single: true };
    // Part of a toy's name: look across connected phones.
    return { phones: online(), phoneToy: device, single: false };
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
   * Run one call on every phone the scope names. Resolves with the parts that worked; when none
   * did, throws the most telling error. A phone that failed while another worked is reported in
   * `skipped`.
   */
  private async fanOut<T>(scope: Scope, phonePart: (device: string) => Promise<T>): Promise<{ parts: T[]; skipped: Array<Record<string, Json>> }> {
    const jobs = scope.phones.map((d) => ({ where: { transport: 'phone', device: this.phoneName(d) } as Record<string, Json>, run: () => phonePart(d) }));
    if (jobs.length === 0) {
      throw failed('No toys are available. Pair a toy in the phone companion (Toys) and turn on "Let characters use these toys".', { reason: 'disabled' });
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
    const ref = characterRef(context.packId, context.characterId);
    switch (method) {
      case 'status':
        return (await this.sdkStatus(deviceArg(asObject(args[0], 'opts')['device']))) as unknown as Json;
      case 'list':
        return (await this.list(deviceArg(asObject(args[0], 'opts')['device']), ref)) as unknown as Json;
      case 'vibrate':
        return this.vibrate(asObject(args[0], 'opts'), ref);
      case 'pattern':
        return this.pattern(args[0], asObject(args[1], 'opts'), ref);
      case 'stop': {
        // stop("phone:<id>") or stop({ device }).
        const a = args[0];
        const device = a !== null && typeof a === 'object' && !Array.isArray(a) ? deviceArg(a['device']) : deviceArg(a);
        return this.stop(device, ref);
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `toys.${method} is not a method`);
    }
  }

  private async list(device: string | undefined, ref: string): Promise<ToyDeviceView[]> {
    const scope = this.scope(device);
    const nameFilter = !scope.single && scope.phoneToy !== undefined ? scope.phoneToy.toLowerCase() : undefined;
    const { parts } = await this.fanOut<ToyDeviceView[]>(scope, async (d) => {
      const name = this.phoneName(d);
      const caps = await this.caps();
      const r = rec(await this.phoneCall(d, 'list', { characterRef: ref }));
      const views = (Array.isArray(r['toys']) ? r['toys'] : []).map((t) => phoneToyView(t, name, caps)).filter((t): t is ToyDeviceView => t !== undefined);
      this.remember(this.gateway()?.device(d)?.id ?? d, name, views);
      return scope.phoneToy && scope.single ? views.filter((v) => v.id === PHONE_TOY_PREFIX + scope.phoneToy) : views;
    });
    const all = parts.flat();
    return nameFilter ? all.filter((d) => d.name.toLowerCase().includes(nameFilter) || d.id.toLowerCase() === nameFilter) : all;
  }

  private async vibrate(opts: Record<string, Json>, ref: string): Promise<Json> {
    const strength = opts['strength'];
    const durationMs = opts['durationMs'];
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 1) throw new RpError('INVALID_ARGUMENT', 'strength must be a number from 0 to 1');
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) throw new RpError('INVALID_ARGUMENT', 'durationMs must be a positive number of milliseconds');
    const scope = this.scope(deviceArg(opts['device']));
    const caps = await this.caps();
    const { parts, skipped } = await this.fanOut<Record<string, unknown>>(scope, async (d) => ({
      ...rec(await this.phoneCall(d, 'vibrate', { characterRef: ref, strength, durationMs, caps, ...(scope.phoneToy ? { toy: scope.phoneToy } : {}) })),
      device: this.phoneName(d),
    }));
    return this.merged(parts, skipped, scope, caps, (p) => ({ strength: Math.max(...p.map((x) => num(x['strength']) ?? 0)) }));
  }

  private async pattern(steps: Json | undefined, opts: Record<string, Json>, ref: string): Promise<Json> {
    if (!Array.isArray(steps) || steps.length === 0 || steps.length > TOY_PATTERN_MAX_STEPS) {
      throw new RpError('INVALID_ARGUMENT', `steps must be an array of 1..${TOY_PATTERN_MAX_STEPS} { strength, durationMs }`);
    }
    for (let i = 0; i < steps.length; i++) {
      const step = asObject(steps[i], `steps[${i}]`);
      const s = step['strength'];
      const d = step['durationMs'];
      if (typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > 1) throw new RpError('INVALID_ARGUMENT', `steps[${i}].strength must be a number from 0 to 1`);
      if (typeof d !== 'number' || !Number.isFinite(d) || d <= 0) throw new RpError('INVALID_ARGUMENT', `steps[${i}].durationMs must be a positive number of milliseconds`);
    }
    const repeat = opts['repeat'];
    if (repeat !== undefined && repeat !== null && repeat !== false && repeat !== true && !(typeof repeat === 'number' && Number.isInteger(repeat) && repeat >= 1 && repeat <= 10_000)) {
      throw new RpError('INVALID_ARGUMENT', 'repeat must be true, false or a whole number of plays from 1');
    }
    const scope = this.scope(deviceArg(opts['device']));
    const caps = await this.caps();
    const { parts, skipped } = await this.fanOut<Record<string, unknown>>(scope, async (d) => ({
      ...rec(await this.phoneCall(d, 'pattern', { characterRef: ref, steps, caps, ...(repeat !== undefined && repeat !== null ? { repeat } : {}), ...(scope.phoneToy ? { toy: scope.phoneToy } : {}) })),
      device: this.phoneName(d),
    }));
    return this.merged(parts, skipped, scope, caps, (p) => ({ steps: (p[0]!['steps'] ?? []) as Json, plays: (p[0]!['plays'] ?? null) as Json }));
  }

  /** One playback result out of each phone's: every toy, the longest duration, clamped if any part was. */
  private merged(parts: Array<Record<string, unknown>>, skipped: Array<Record<string, Json>>, scope: Scope, caps: Caps, extra: (parts: Array<Record<string, unknown>>) => Record<string, Json>): Json {
    const devices: Named[] = [];
    for (const p of parts) {
      if (Array.isArray(p['toys'])) {
        const device = str(p['device']) ?? '';
        devices.push(...phoneNamed(p['toys'].map((t) => ({ ...rec(t), features: [] })), device, caps));
      }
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

  private async stop(device: string | undefined, ref: string): Promise<Json> {
    if (device === undefined) {
      const { stopped } = await this.stopPhones(ref);
      return { stopped } as unknown as Json;
    }
    const scope = this.scope(device);
    const { parts } = await this.fanOut<Named[]>(scope, async (d) => phoneNamed(rec(await this.phoneCall(d, 'stop', { characterRef: ref, ...(scope.phoneToy ? { toy: scope.phoneToy } : {}) }))['stopped'], this.phoneName(d)));
    return { stopped: parts.flat() } as unknown as Json;
  }

  /** Stop every toy on every connected phone. Never throws. */
  private async stopPhones(ref?: string): Promise<{ stopped: Named[]; phones: number }> {
    const g = this.gateway();
    if (!g) return { stopped: [], phones: 0 };
    const phones = g.onlineWith('toys');
    const args = ref ? { characterRef: ref } : {};
    const results = await Promise.allSettled(phones.map(async (p) => phoneNamed(rec(await g.call(p.id, 'toys', 'stop', args, PHONE_TOYS_STATUS_TIMEOUT_MS))['stopped'], p.name)));
    const stopped: Named[] = [];
    let ok = 0;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') {
        ok++;
        stopped.push(...r.value);
      } else {
        this.deps.logger?.warn(`[toys] stopping the toys on ${phones[i]!.name} failed`, r.reason);
      }
    });
    return { stopped, phones: ok };
  }

  /**
   * `sdk.toys.status({ device? })` and Settings → Toys: never throws. Without `device`, queries
   * every connected phone that offers `toys`; with `device`, queries that phone.
   */
  async sdkStatus(device?: string): Promise<ToysStatus> {
    const desktopCaps = await this.caps();
    const g = this.gateway();
    const phoneStatus = async (id: string): Promise<ToyPhoneStatus> => {
      const d = g?.device(id);
      if (!d) return { device: null, enabled: false, connected: false, devices: [], playing: 0, maxStrength: desktopCaps.maxStrength, maxDurationMs: desktopCaps.maxDurationMs };
      const base: ToyPhoneStatus = { device: d.name, enabled: d.abilities.includes('toys'), connected: false, devices: [], playing: 0, maxStrength: desktopCaps.maxStrength, maxDurationMs: desktopCaps.maxDurationMs };
      if (!d.online || !base.enabled) return base;
      try {
        const r = rec(await g!.call(d.id, 'toys', 'status', {}, PHONE_TOYS_STATUS_TIMEOUT_MS));
        const devices = (Array.isArray(r['toys']) ? r['toys'] : []).map((t) => phoneToyView(t, d.name, desktopCaps)).filter((t): t is ToyDeviceView => t !== undefined);
        this.remember(d.id, d.name, devices);
        return {
          ...base,
          connected: true,
          devices,
          playing: num(r['playing']) ?? 0,
          // What really applies: the stricter of the desktop's caps and the phone's own.
          maxStrength: Math.min(desktopCaps.maxStrength, num(r['maxStrength']) ?? 1),
          maxDurationMs: Math.min(desktopCaps.maxDurationMs, num(r['maxDurationMs']) ?? Infinity),
        };
      } catch (err) {
        const reason = reasonOf(err);
        return { ...base, lastError: err instanceof Error ? err.message : String(err), ...(reason ? { reason } : {}) };
      }
    };
    if (device !== undefined) {
      const lower = device.toLowerCase();
      const owner = lower.startsWith(PHONE_TOY_PREFIX) ? [...this.phoneToys.entries()].find(([, p]) => p.toys.has(device))?.[0] : undefined;
      const id = lower === 'phone' ? 'phone' : lower.startsWith(PHONE_TOY_PREFIX) ? (owner ?? 'phone') : device;
      const p = await phoneStatus(id);
      return {
        enabled: p.enabled,
        connected: p.connected,
        maxStrength: p.maxStrength,
        maxDurationMs: p.maxDurationMs,
        devices: p.devices,
        playing: p.playing,
        phones: p.device ? [p] : [],
        transport: 'phone',
        device: p.device,
        ...(p.lastError ? { lastError: p.lastError } : {}),
      };
    }
    const phones = await Promise.all((g?.onlineWith('toys') ?? []).map((p) => phoneStatus(p.id)));
    return {
      enabled: phones.some((p) => p.enabled),
      connected: phones.some((p) => p.connected),
      maxStrength: desktopCaps.maxStrength,
      maxDurationMs: desktopCaps.maxDurationMs,
      devices: phones.flatMap((p) => p.devices),
      playing: phones.reduce((n, p) => n + p.playing, 0),
      phones,
    };
  }

  // ---- what the host calls -------------------------------------------------------------------

  /** Settings → Toys: connected phones, their toys and the caps that apply. */
  status(): Promise<ToysStatus> {
    return this.sdkStatus();
  }

  /**
   * The global stop (tray, Settings, quit, resets, uninstall, the phone's Stop): every toy on
   * every connected phone. Never throws.
   */
  async stopAll(): Promise<{ stopped: number; phones: number }> {
    const { stopped, phones } = await this.stopPhones();
    return { stopped: stopped.length, phones };
  }

  /** Settings changed: tighter global caps stop what the phones play (they got the old caps). */
  async applySettings(): Promise<void> {
    const caps = await this.caps();
    const before = this.lastCaps;
    this.lastCaps = caps;
    if (before && (caps.maxStrength < before.maxStrength || caps.maxDurationMs < before.maxDurationMs)) await this.stopPhones();
  }

  async dispose(): Promise<void> {
    await this.stopPhones();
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
