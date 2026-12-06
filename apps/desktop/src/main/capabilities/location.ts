/**
 * `sdk.location`: the paired phone's location and geofences, through the companion's `location`
 * ability (docs/spec/companion.md §6.1, §6.3; the wire shapes are in
 * packages/companion-protocol/README.md). The phone does the work: it rounds coordinates before
 * they leave it, works out distances, keeps "home" and "here", and lets the OS watch the fences.
 *
 * This handler checks arguments and keeps characters apart: every fence id on the phone is
 * `<characterRef>:<id>`, so packs cannot see, remove or clash with each other's fences.
 */
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';

export const LOCATION_ABILITY = 'location';
/** Below this the Android Geofencing API gets unreliable (design §6.3). */
export const GEOFENCE_MIN_RADIUS_M = 150;
export const GEOFENCE_MAX_RADIUS_M = 100_000;
export const GEOFENCE_DEFAULT_DWELL_MS = 5 * 60_000;
export const GEOFENCE_MAX_DWELL_MS = 24 * 3600_000;
export const LOCATION_DEFAULT_ROUND = 3;
export const LOCATION_MAX_ROUND = 5;
/** The pack's own part of a fence id. No colon: the phone's id is `<ref>:<id>`. */
export const GEOFENCE_ID_PATTERN = /^[A-Za-z0-9_.-]{1,48}$/;
/** Matches the protocol's `GeofenceId` (Android allows 100 characters per fence id). */
const WIRE_REF_PATTERN = /^[A-Za-z0-9_./-]{1,50}$/;
const TRANSITIONS = ['enter', 'exit', 'dwell'] as const;
type Transition = (typeof TRANSITIONS)[number];
/** Location fixes can take a while outdoors; geofence calls may also need a fix ("here"). */
const LOCATION_CALL_TIMEOUT_MS = 30_000;

export interface LocationHandlerDeps {
  /** `CompanionGateway.call`: one ability call, never queued; offline fails at once. */
  call(device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  now?: () => number;
}

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function optsOf(v: unknown): Obj {
  if (v === undefined || v === null) return {};
  if (!isObj(v)) throw new RpError('INVALID_ARGUMENT', 'options must be an object');
  return v;
}

/** `opts.device`: "phone" (the default) or a paired device id or name. There is no desktop location. */
export function locationDevice(v: unknown): string {
  if (v === undefined || v === null) return 'phone';
  if (v === 'desktop') throw new RpError('INVALID_ARGUMENT', 'location comes from the phone: device must be "phone" or a paired device id or name');
  if (typeof v !== 'string' || !v.trim() || v.length > 128) throw new RpError('INVALID_ARGUMENT', 'device must be "phone" or a paired device id or name');
  return v.trim();
}

function finite(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be a number`);
  return v;
}

function roundTo(n: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
}

/** How far rounding to `decimals` can move a point, at worst (half a step of latitude). */
export function roundingErrorM(decimals: number): number {
  return (111_320 * 10 ** -decimals) / 2;
}

function iso(ms: unknown): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function badReply(method: string): RpError {
  return new RpError('CAPABILITY_FAILED', `The phone gave an unexpected answer to location.${method}`, { reason: 'bad-reply' });
}

export class LocationHandler implements CapabilityHandler {
  readonly moduleId = 'location';

  constructor(private readonly deps: LocationHandlerDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private call(device: string, method: string, args: Obj): Promise<unknown> {
    return this.deps.call(device, LOCATION_ABILITY, method, args, LOCATION_CALL_TIMEOUT_MS);
  }

  /** The prefix of this character's fences on the phone. */
  private prefix(context: ActionContext): string {
    const ref = characterRef(context.packId, context.characterId);
    if (!WIRE_REF_PATTERN.test(ref)) throw new RpError('CAPABILITY_FAILED', 'This character id is too long for phone geofences', { reason: 'ref-too-long' });
    return `${ref}:`;
  }

  private wireId(v: unknown, context: ActionContext): string {
    if (typeof v !== 'string' || !GEOFENCE_ID_PATTERN.test(v)) throw new RpError('INVALID_ARGUMENT', 'a geofence id is 1-48 letters, digits, "_", "." or "-"');
    return this.prefix(context) + v;
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'current':
        return this.current(optsOf(args[0]));
      case 'distanceFrom':
        return this.distanceFrom(args[0], optsOf(args[1]), context);
      case 'geofence.add':
        return this.add(args[0], optsOf(args[1]), context);
      case 'geofence.remove': {
        const opts = optsOf(args[1]);
        const r = await this.call(locationDevice(opts['device']), 'geofenceRemove', { id: this.wireId(args[0], context) });
        if (!isObj(r) || typeof r['removed'] !== 'boolean') throw badReply('geofenceRemove');
        return { removed: r['removed'] };
      }
      case 'geofence.list': {
        const opts = optsOf(args[0]);
        const prefix = this.prefix(context);
        const r = await this.call(locationDevice(opts['device']), 'geofenceList', { characterRef: prefix.slice(0, -1) });
        if (!isObj(r) || !Array.isArray(r['fences'])) throw badReply('geofenceList');
        // The phone filters too; never trust it to keep characters apart.
        return r['fences'].filter((f): f is Obj => isObj(f) && typeof f['id'] === 'string' && f['id'].startsWith(prefix)).map((f) => fenceView(f, prefix));
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `location.${method} does not exist`);
    }
  }

  private async current(opts: Obj): Promise<Json> {
    const round = opts['round'] === undefined || opts['round'] === null ? LOCATION_DEFAULT_ROUND : opts['round'];
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 0 || round > LOCATION_MAX_ROUND) {
      throw new RpError('INVALID_ARGUMENT', `round must be a whole number from 0 to ${LOCATION_MAX_ROUND} (decimals; 3 is about 100 m)`);
    }
    const r = await this.call(locationDevice(opts['device']), 'current', { round });
    if (!isObj(r) || typeof r['lat'] !== 'number' || typeof r['lon'] !== 'number') throw badReply('current');
    // The phone already rounded; rounding again costs nothing and holds even for an old app.
    return {
      lat: roundTo(r['lat'], round),
      lon: roundTo(r['lon'], round),
      accuracyM: Math.round(Math.max(roundingErrorM(round), typeof r['accuracyM'] === 'number' && Number.isFinite(r['accuracyM']) ? r['accuracyM'] : 0)),
      at: iso(r['at']) ?? new Date(this.now()).toISOString(),
    };
  }

  private async distanceFrom(from: unknown, opts: Obj, context: ActionContext): Promise<Json> {
    let args: Obj;
    if (from === 'home') args = { from: 'home' };
    else if (from === 'here') args = { from: 'here', characterRef: this.prefix(context).slice(0, -1) };
    else if (typeof from === 'string') args = { from: 'fence', id: this.wireId(from, context) };
    else throw new RpError('INVALID_ARGUMENT', 'distanceFrom takes "home", "here" or one of your geofence ids');
    const r = await this.call(locationDevice(opts['device']), 'distanceFrom', args);
    if (!isObj(r) || typeof r['km'] !== 'number' || !Number.isFinite(r['km'])) throw badReply('distanceFrom');
    return roundTo(r['km'], 1);
  }

  private async add(fence: unknown, opts: Obj, context: ActionContext): Promise<Json> {
    if (!isObj(fence)) throw new RpError('INVALID_ARGUMENT', 'geofence.add takes { id, center, radiusM, on, dwellMs?, expiresAt? }');
    const prefix = this.prefix(context);
    const id = this.wireId(fence['id'], context);
    const center = centerOf(fence['center']);
    const radiusM = finite(fence['radiusM'], 'radiusM');
    if (radiusM < GEOFENCE_MIN_RADIUS_M) throw new RpError('INVALID_ARGUMENT', `radiusM must be at least ${GEOFENCE_MIN_RADIUS_M} m: phones cannot watch smaller circles reliably`, { min: GEOFENCE_MIN_RADIUS_M });
    if (radiusM > GEOFENCE_MAX_RADIUS_M) throw new RpError('INVALID_ARGUMENT', `radiusM must be at most ${GEOFENCE_MAX_RADIUS_M} m`);
    const on = transitionsOf(fence['on']);
    let dwellMs: number | undefined;
    if (on.includes('dwell')) {
      const d = fence['dwellMs'] === undefined || fence['dwellMs'] === null ? GEOFENCE_DEFAULT_DWELL_MS : finite(fence['dwellMs'], 'dwellMs');
      if (!Number.isInteger(d) || d < 1000 || d > GEOFENCE_MAX_DWELL_MS) throw new RpError('INVALID_ARGUMENT', 'dwellMs must be whole milliseconds from 1000 to 24 hours');
      dwellMs = d;
    }
    let expiresAt: number | undefined;
    if (fence['expiresAt'] !== undefined && fence['expiresAt'] !== null) {
      const raw = fence['expiresAt'];
      const ms = typeof raw === 'number' ? raw : typeof raw === 'string' ? Date.parse(raw) : NaN;
      if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'expiresAt must be an ISO time or epoch milliseconds');
      if (ms <= this.now()) throw new RpError('INVALID_ARGUMENT', 'expiresAt is already past');
      expiresAt = Math.round(ms);
    }
    const r = await this.call(locationDevice(opts['device']), 'geofenceAdd', {
      id,
      characterRef: prefix.slice(0, -1),
      center,
      radiusM: Math.round(radiusM),
      on,
      ...(dwellMs !== undefined ? { dwellMs } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
    if (!isObj(r) || !isObj(r['fence'])) throw badReply('geofenceAdd');
    const evicted = Array.isArray(r['evicted']) ? r['evicted'] : [];
    return {
      fence: fenceView(r['fence'], prefix),
      // Other characters' fences may have been dropped too; their ids are not this character's business.
      evicted: evicted.filter((e): e is string => typeof e === 'string' && e.startsWith(prefix)).map((e) => e.slice(prefix.length)),
    };
  }
}

function centerOf(v: unknown): 'home' | 'here' | { lat: number; lon: number } {
  if (v === 'home' || v === 'here') return v;
  if (isObj(v)) {
    const lat = finite(v['lat'], 'center.lat');
    const lon = finite(v['lon'], 'center.lon');
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw new RpError('INVALID_ARGUMENT', 'center lat must be -90..90 and lon -180..180');
    return { lat, lon };
  }
  throw new RpError('INVALID_ARGUMENT', 'center must be "home", "here" or { lat, lon }');
}

function transitionsOf(v: unknown): Transition[] {
  if (!Array.isArray(v) || v.length === 0) throw new RpError('INVALID_ARGUMENT', 'on must list at least one of "enter", "exit", "dwell"');
  const out: Transition[] = [];
  for (const t of v) {
    if (!TRANSITIONS.includes(t as Transition)) throw new RpError('INVALID_ARGUMENT', `on: "${String(t)}" is not one of "enter", "exit", "dwell"`);
    if (!out.includes(t as Transition)) out.push(t as Transition);
  }
  return out;
}

/** A fence as the phone reports it, with the character prefix taken off and times as ISO. */
function fenceView(f: Obj, prefix: string): Json {
  const id = typeof f['id'] === 'string' && f['id'].startsWith(prefix) ? f['id'].slice(prefix.length) : String(f['id'] ?? '');
  const c = f['center'];
  const center: Json = c === 'home' || c === 'here' ? c : isObj(c) && typeof c['lat'] === 'number' && typeof c['lon'] === 'number' ? { lat: c['lat'], lon: c['lon'] } : 'here';
  return {
    id,
    center,
    radiusM: typeof f['radiusM'] === 'number' ? f['radiusM'] : 0,
    on: Array.isArray(f['on']) ? f['on'].filter((t): t is Transition => TRANSITIONS.includes(t as Transition)) : [],
    dwellMs: typeof f['dwellMs'] === 'number' ? f['dwellMs'] : null,
    expiresAt: iso(f['expiresAt']),
    addedAt: iso(f['addedAt']) ?? new Date(0).toISOString(),
  };
}

/** Splits a phone fence id (`<characterRef>:<id>`) into its parts; undefined when it is not one. */
export function parseWireFenceId(wire: string): { characterRef: string; id: string } | undefined {
  const i = wire.lastIndexOf(':');
  if (i <= 0 || i === wire.length - 1) return undefined;
  const ref = wire.slice(0, i);
  const id = wire.slice(i + 1);
  if (!WIRE_REF_PATTERN.test(ref) || !GEOFENCE_ID_PATTERN.test(id) || !ref.includes('/')) return undefined;
  return { characterRef: ref, id };
}
