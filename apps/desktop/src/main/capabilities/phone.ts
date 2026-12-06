/**
 * `sdk.phone`: abilities of the paired phone (docs/spec/companion.md §6.1), each one a
 * `CompanionGateway.call(device, ability, method, args)`. One case per method, so methods added
 * in parallel merge cleanly.
 */
import type { CapabilityHandler, Json } from '@rp/shared';
import { RpError } from '@rp/shared';

export interface PhoneHandlerDeps {
  /** `CompanionGateway.call`; rejects with `device-offline` when the phone is not connected. */
  call?: (device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  now?: () => number;
}

export const HEALTH_MAX_DAYS = 30;
export const HEALTH_KINDS = ['steps', 'workouts'] as const;
const HEALTH_TIMEOUT_MS = 30_000;
const DAY_MS = 86_400_000;

function optsOf(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', 'opts must be an object');
  return v as Record<string, unknown>;
}

/** `opts.device`: "phone" (the default) or a device id or name. */
export function phoneDevice(v: unknown): string {
  if (v === undefined || v === null) return 'phone';
  if (typeof v !== 'string' || !v.trim() || v.length > 128) throw new RpError('INVALID_ARGUMENT', 'device must be "phone" or a paired device id or name');
  return v.trim();
}

/** `since`: an ISO time or epoch ms, not in the future, moved up to at most 30 days back. */
export function healthSince(v: unknown, now: number): number {
  const ms = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'since must be an ISO time or epoch milliseconds');
  if (ms > now) throw new RpError('INVALID_ARGUMENT', 'since must not be in the future');
  return Math.max(ms, now - HEALTH_MAX_DAYS * DAY_MS);
}

export function healthKinds(v: unknown): string[] {
  if (v === undefined || v === null) return [...HEALTH_KINDS];
  if (!Array.isArray(v) || v.length === 0 || v.some((k) => !(HEALTH_KINDS as readonly unknown[]).includes(k))) {
    throw new RpError('INVALID_ARGUMENT', `kinds must be a non-empty list of ${HEALTH_KINDS.map((k) => `"${k}"`).join(', ')}`);
  }
  return [...new Set(v as string[])];
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown, max = 64): string | undefined => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined);

/** Keeps only the documented fields of the phone's answer, bounded and rounded. */
export function cleanHealth(raw: unknown, since: number, kinds: string[]): Json {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const out: Record<string, Json> = { since: new Date(since).toISOString() };
  if (kinds.includes('steps')) {
    const s = (r['steps'] && typeof r['steps'] === 'object' ? r['steps'] : {}) as Record<string, unknown>;
    const days = (Array.isArray(s['days']) ? s['days'] : [])
      .slice(0, HEALTH_MAX_DAYS + 1)
      .map((d) => d as Record<string, unknown>)
      .filter((d) => d && typeof d === 'object' && str(d['date'], 10) && num(d['steps']) !== undefined)
      .map((d) => ({ date: str(d['date'], 10)!, steps: Math.max(0, Math.round(num(d['steps'])!)) }));
    const total = num(s['total']);
    out['steps'] = { total: Math.max(0, Math.round(total ?? days.reduce((a, d) => a + d.steps, 0))), days };
  }
  if (kinds.includes('workouts')) {
    out['workouts'] = (Array.isArray(r['workouts']) ? r['workouts'] : [])
      .slice(0, 100)
      .map((w) => w as Record<string, unknown>)
      .filter((w) => w && typeof w === 'object' && str(w['start']) && str(w['end']))
      .map((w) => {
        const energy = num(w['energyKcal']);
        const distance = num(w['distanceKm']);
        return {
          type: str(w['type']) ?? 'other',
          start: str(w['start'])!,
          end: str(w['end'])!,
          durationMin: Math.max(0, Math.round(num(w['durationMin']) ?? 0)),
          ...(energy !== undefined ? { energyKcal: Math.round(energy) } : {}),
          ...(distance !== undefined ? { distanceKm: Math.round(distance * 100) / 100 } : {}),
        };
      });
  }
  return out;
}

export class PhoneHandler implements CapabilityHandler {
  readonly moduleId = 'phone';

  constructor(private readonly deps: PhoneHandlerDeps) {}

  private get call(): NonNullable<PhoneHandlerDeps['call']> {
    if (!this.deps.call) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
    return this.deps.call;
  }

  async invoke(method: string, args: Json[]): Promise<Json | void> {
    switch (method) {
      case 'health': {
        const opts = optsOf(args[0]);
        const now = (this.deps.now ?? Date.now)();
        const since = healthSince(opts['since'], now);
        const kinds = healthKinds(opts['kinds']);
        const value = await this.call(phoneDevice(opts['device']), 'health', 'read', { since: new Date(since).toISOString(), kinds }, HEALTH_TIMEOUT_MS);
        return cleanHealth(value, since, kinds);
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `phone.${method} does not exist`);
    }
  }
}
