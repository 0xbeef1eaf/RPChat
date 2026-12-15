/**
 * `sdk.lock`: the character as keyholder of a lock session on the paired phone
 * (docs/spec/companion.md "Lock sessions"). The phone's `lock` ability holds the session, the
 * combination and the wearer's hard limit, and checks everything again (keyholder, limits, its
 * switch); this side checks arguments, adds the calling character, links tasks to `sdk.todo`
 * items and asks for verification photos through the trusted capture.
 */
import { randomInt } from 'node:crypto';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import type { PhoneCapture } from './phone.js';
import { CAPTURE_TIMEOUT_MAX_MS, captureOptions, phoneDevice, type CaptureOptions } from './phone.js';

export interface LockHandlerDeps {
  /** `CompanionGateway.call`; rejects with `device-offline` when the phone is not connected. */
  call?: (device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
  /** `TodoStore.add` for the calling character (`task`). */
  addTodo?: (characterRef: string, item: Record<string, Json>) => Promise<{ id: string; created: boolean }>;
  /** `TodoStore.remove`, to take back a task the phone refused to link. */
  removeTodo?: (characterRef: string, id: string) => Promise<unknown>;
  /** `CompanionGateway.capture`: the trusted photo for `verify`. */
  capture?: (device: string, characterRef: string, opts: CaptureOptions) => Promise<PhoneCapture>;
  /** Verification codes; crypto-random by default. */
  code?: () => string;
  /** Clock for checking future unlockAt timestamps (tests). */
  now?: () => number;
}

/** 365 days, the most time one call may add, remove or set. */
export const LOCK_MAX_MS = 365 * 86_400_000;
export const LOCK_HYGIENE_MIN_MS = 60_000;
export const LOCK_HYGIENE_MAX_MS = 2 * 3_600_000;
export const LOCK_HYGIENE_WITHIN_MAX_MS = 86_400_000;
export const LOCK_MESSAGE_MAX = 300;
/** No 0/O, 1/I/L, 5/S, 2/Z: readable when written by hand. */
export const VERIFY_ALPHABET = 'ABCDEFGHJKMNPQRTUVWXY346789';
export const VERIFY_CODE_LENGTH = 5;

export function verifyCode(): string {
  let s = '';
  for (let i = 0; i < VERIFY_CODE_LENGTH; i++) s += VERIFY_ALPHABET[randomInt(VERIFY_ALPHABET.length)];
  return s;
}

export const verifyOverlay = (code: string): string => `Write ${code} on paper and show it next to the lock`;

function obj(v: Json | undefined, what: string): Record<string, Json> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be an object`);
  return v;
}

/** A whole number of ms in [min, max]. */
export function lockMs(v: Json | undefined, what: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpError('INVALID_ARGUMENT', `${what} must be a number of milliseconds`);
  const ms = Math.round(v);
  if (ms < min || ms > max) throw new RpError('INVALID_ARGUMENT', `${what} must be between ${min} and ${max} ms`);
  return ms;
}

function optMs(v: Json | undefined, what: string, min: number, max: number): number | undefined {
  return v === undefined || v === null ? undefined : lockMs(v, what, min, max);
}

function optBool(v: Json | undefined, what: string): boolean | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw new RpError('INVALID_ARGUMENT', `${what} must be true or false`);
  return v;
}

/** An unlock date & time (ISO string or epoch ms), required to be in the future and within LOCK_MAX_MS. */
export function parseUnlockAt(v: Json | undefined, nowMs: number): number | undefined {
  if (v === undefined || v === null) return undefined;
  let ms: number;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) throw new RpError('INVALID_ARGUMENT', 'unlockAt must be an ISO date-time string or epoch milliseconds');
    ms = Date.parse(trimmed);
  } else if (typeof v === 'number' && Number.isFinite(v)) {
    ms = Math.round(v);
  } else {
    throw new RpError('INVALID_ARGUMENT', 'unlockAt must be an ISO date-time string or epoch milliseconds');
  }
  if (!Number.isFinite(ms)) throw new RpError('INVALID_ARGUMENT', 'unlockAt must be a valid ISO date-time string or epoch milliseconds');
  if (ms <= nowMs) throw new RpError('INVALID_ARGUMENT', 'unlockAt must be in the future');
  if (ms - nowMs > LOCK_MAX_MS) throw new RpError('INVALID_ARGUMENT', 'unlockAt must be within 365 days');
  return ms;
}

/** `propose(opts)`'s arguments for the phone: an initial length, a target unlockAt, a range, or initialMs with bounds. */
export function proposeArgs(o: Record<string, Json>, nowMs: number = Date.now()): Record<string, unknown> {
  const initialMs = optMs(o['initialMs'], 'initialMs', 60_000, LOCK_MAX_MS);
  const durationMs = optMs(o['durationMs'], 'durationMs', 60_000, LOCK_MAX_MS);
  const unlockAt = parseUnlockAt(o['unlockAt'], nowMs);
  const minMs = optMs(o['minMs'], 'minMs', 60_000, LOCK_MAX_MS);
  const maxMs = optMs(o['maxMs'], 'maxMs', 60_000, LOCK_MAX_MS);
  const explicitCount = Number(initialMs !== undefined) + Number(durationMs !== undefined) + Number(unlockAt !== undefined);
  if (explicitCount > 1) {
    throw new RpError('INVALID_ARGUMENT', 'give only one of initialMs, durationMs, or unlockAt');
  }
  const out: Record<string, unknown> = {};
  if (unlockAt !== undefined) {
    if (minMs !== undefined || maxMs !== undefined) throw new RpError('INVALID_ARGUMENT', 'give unlockAt, or minMs and maxMs, not both');
    out['unlockAt'] = unlockAt;
  } else if (durationMs !== undefined) {
    if (minMs !== undefined || maxMs !== undefined) throw new RpError('INVALID_ARGUMENT', 'give durationMs, or minMs and maxMs, not both');
    out['durationMs'] = durationMs;
  } else if (initialMs !== undefined) {
    if (minMs !== undefined && maxMs !== undefined && minMs > maxMs) throw new RpError('INVALID_ARGUMENT', 'minMs must not be more than maxMs');
    if (minMs !== undefined && initialMs < minMs) throw new RpError('INVALID_ARGUMENT', 'initialMs must not be less than minMs');
    if (maxMs !== undefined && initialMs > maxMs) throw new RpError('INVALID_ARGUMENT', 'initialMs must not be more than maxMs');
    out['initialMs'] = initialMs;
    if (minMs !== undefined) out['minMs'] = minMs;
    if (maxMs !== undefined) out['maxMs'] = maxMs;
  } else {
    if (minMs === undefined || maxMs === undefined) throw new RpError('INVALID_ARGUMENT', 'give initialMs, durationMs, unlockAt, or both minMs and maxMs');
    if (minMs > maxMs) throw new RpError('INVALID_ARGUMENT', 'minMs must not be more than maxMs');
    out['minMs'] = minMs;
    out['maxMs'] = maxMs;
  }
  const hidden = optBool(o['hidden'], 'hidden');
  if (hidden !== undefined) out['hidden'] = hidden;
  const requireKeyholder = optBool(o['requireKeyholder'], 'requireKeyholder');
  if (requireKeyholder !== undefined) out['requireKeyholder'] = requireKeyholder;
  const message = o['message'];
  if (message !== undefined && message !== null) {
    if (typeof message !== 'string') throw new RpError('INVALID_ARGUMENT', 'message must be a string');
    const t = message.trim();
    if (t.length > LOCK_MESSAGE_MAX) throw new RpError('INVALID_ARGUMENT', `message must be at most ${LOCK_MESSAGE_MAX} characters`);
    if (t) out['message'] = t;
  }
  return out;
}

/** `setSettings(opts)`'s arguments for the phone: any subset of initialMs/durationMs/unlockAt, minMs, maxMs, hidden, requireKeyholder. */
export function setSettingsArgs(o: Record<string, Json>, nowMs: number = Date.now()): Record<string, unknown> {
  const initialMs = optMs(o['initialMs'], 'initialMs', 60_000, LOCK_MAX_MS);
  const durationMs = optMs(o['durationMs'], 'durationMs', 60_000, LOCK_MAX_MS);
  const unlockAt = parseUnlockAt(o['unlockAt'], nowMs);
  const minMs = optMs(o['minMs'], 'minMs', 60_000, LOCK_MAX_MS);
  const maxMs = optMs(o['maxMs'], 'maxMs', 60_000, LOCK_MAX_MS);
  const hidden = optBool(o['hidden'], 'hidden');
  const requireKeyholder = optBool(o['requireKeyholder'], 'requireKeyholder');
  const explicitCount = Number(initialMs !== undefined) + Number(durationMs !== undefined) + Number(unlockAt !== undefined);
  if (explicitCount > 1) {
    throw new RpError('INVALID_ARGUMENT', 'give only one of initialMs, durationMs, or unlockAt');
  }
  const out: Record<string, unknown> = {};
  if (unlockAt !== undefined) {
    if (minMs !== undefined || maxMs !== undefined) throw new RpError('INVALID_ARGUMENT', 'give unlockAt, or minMs and maxMs, not both');
    out['unlockAt'] = unlockAt;
  } else if (durationMs !== undefined) {
    if (minMs !== undefined || maxMs !== undefined) throw new RpError('INVALID_ARGUMENT', 'give durationMs, or minMs and maxMs, not both');
    out['initialMs'] = durationMs;
    out['minMs'] = durationMs;
    out['maxMs'] = durationMs;
  } else {
    if (minMs !== undefined && maxMs !== undefined && minMs > maxMs) throw new RpError('INVALID_ARGUMENT', 'minMs must not be more than maxMs');
    if (initialMs !== undefined && minMs !== undefined && initialMs < minMs) throw new RpError('INVALID_ARGUMENT', 'initialMs must not be less than minMs');
    if (initialMs !== undefined && maxMs !== undefined && initialMs > maxMs) throw new RpError('INVALID_ARGUMENT', 'initialMs must not be more than maxMs');
    if (initialMs !== undefined) out['initialMs'] = initialMs;
    if (minMs !== undefined) out['minMs'] = minMs;
    if (maxMs !== undefined) out['maxMs'] = maxMs;
  }
  if (hidden !== undefined) out['hidden'] = hidden;
  if (requireKeyholder !== undefined) out['requireKeyholder'] = requireKeyholder;
  if (Object.keys(out).length === 0) {
    throw new RpError('INVALID_ARGUMENT', 'setSettings needs at least one of initialMs, durationMs, unlockAt, minMs, maxMs, hidden, or requireKeyholder');
  }
  return out;
}

/** A plain object argument, or undefined. */
function plain(v: Json | undefined): Record<string, Json> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Json>) : undefined;
}

function withDevice(v: unknown, device: string): Json {
  return (v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, Json>), device } : { value: (v ?? null) as Json, device }) as Json;
}

export class LockHandler implements CapabilityHandler {
  readonly moduleId = 'lock';

  constructor(private readonly deps: LockHandlerDeps) {}

  private async phone(device: string, method: string, args: Record<string, unknown>): Promise<Json> {
    if (!this.deps.call) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
    return withDevice(await this.deps.call(device, 'lock', method, args), device);
  }

  async invoke(method: string, args: Json[], context?: ActionContext): Promise<Json | void> {
    if (!context) throw new RpError('INVALID_ARGUMENT', `lock.${method} needs a character`);
    const ref = characterRef(context.packId, context.characterId);
    switch (method) {
      case 'status':
      case 'freeze':
      case 'unfreeze':
      case 'release':
        return this.phone(phoneDevice(obj(args[0], 'opts')['device']), method, { characterRef: ref });
      case 'propose': {
        const o = obj(args[0], 'opts');
        if (args[0] === undefined || args[0] === null) throw new RpError('INVALID_ARGUMENT', 'propose needs { initialMs }, { durationMs }, { unlockAt }, or { minMs, maxMs }');
        const call = proposeArgs(o, this.deps.now?.() ?? Date.now());
        return this.phone(phoneDevice(o['device']), 'propose', { characterRef: ref, ...call });
      }
      case 'setInitialTime': {
        const nowMs = this.deps.now?.() ?? Date.now();
        const first = args[0];
        if (typeof first === 'string') {
          const unlockAt = parseUnlockAt(first, nowMs)!;
          return this.phone(phoneDevice(obj(args[1], 'opts')['device']), 'setInitialTime', { characterRef: ref, unlockAt });
        }
        if (first && typeof first === 'object' && !Array.isArray(first)) {
          const o = first as Record<string, Json>;
          const device = phoneDevice(o['device'] ?? obj(args[1], 'opts')['device']);
          if (o['ms'] !== undefined && o['unlockAt'] === undefined) {
            return this.phone(device, 'setInitialTime', { characterRef: ref, ms: lockMs(o['ms'], 'ms', 60_000, LOCK_MAX_MS) });
          }
          const unlockAt = parseUnlockAt(o['unlockAt'], nowMs);
          if (unlockAt === undefined) throw new RpError('INVALID_ARGUMENT', 'setInitialTime object needs { unlockAt } or { ms }');
          return this.phone(device, 'setInitialTime', { characterRef: ref, unlockAt });
        }
        const ms = lockMs(first, 'ms', 60_000, LOCK_MAX_MS);
        return this.phone(phoneDevice(obj(args[1], 'opts')['device']), 'setInitialTime', { characterRef: ref, ms });
      }
      case 'addTime':
      case 'removeTime': {
        // `addTime(ms, opts?)`, or the phone's own shape `addTime({ ms, device? })`.
        const named = plain(args[0]);
        const ms = lockMs(named ? named['ms'] : args[0], 'ms', 1, LOCK_MAX_MS);
        return this.phone(phoneDevice((named ?? obj(args[1], 'opts'))['device']), method, { characterRef: ref, ms });
      }
      case 'setHidden': {
        // `setHidden(hidden, opts?)`, or `setHidden({ hidden, device? })`.
        const named = plain(args[0]);
        const hidden = named ? named['hidden'] : args[0];
        if (typeof hidden !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'hidden must be true or false');
        return this.phone(phoneDevice((named ?? obj(args[1], 'opts'))['device']), 'setHidden', { characterRef: ref, hidden });
      }
      case 'setSettings': {
        const o = obj(args[0], 'opts');
        const call = setSettingsArgs(o, this.deps.now?.() ?? Date.now());
        return this.phone(phoneDevice(o['device']), 'setSettings', { characterRef: ref, ...call });
      }
      case 'allowHygiene': {
        const o = obj(args[0], 'opts');
        const durationMs = lockMs(o['durationMs'], 'durationMs', LOCK_HYGIENE_MIN_MS, LOCK_HYGIENE_MAX_MS);
        const withinMs = optMs(o['withinMs'], 'withinMs', 60_000, LOCK_HYGIENE_WITHIN_MAX_MS);
        return this.phone(phoneDevice(o['device']), 'allowHygiene', { characterRef: ref, durationMs, ...(withinMs !== undefined ? { withinMs } : {}) });
      }
      case 'task': {
        const o = obj(args[0], 'opts');
        const device = phoneDevice(o['device']);
        const penaltyMs = optMs(o['penaltyMs'], 'penaltyMs', 0, LOCK_MAX_MS) ?? 0;
        const rewardMs = optMs(o['rewardMs'], 'rewardMs', 0, LOCK_MAX_MS) ?? 0;
        if (!this.deps.addTodo) throw new RpError('CAPABILITY_FAILED', 'No to-do list in this app');
        // Only the to-do fields: the rest is the lock's.
        const item: Record<string, Json> = {};
        for (const k of ['title', 'notes', 'due', 'proof'] as const) if (o[k] !== undefined) item[k] = o[k]!;
        const added = await this.deps.addTodo(ref, item);
        try {
          const session = await this.phone(device, 'linkTask', { characterRef: ref, todoId: added.id, penaltyMs, rewardMs });
          return { todoId: added.id, session };
        } catch (err) {
          // A task the phone cannot link (no session, not the keyholder, offline) is no task.
          if (added.created) await this.deps.removeTodo?.(ref, added.id).catch(() => undefined);
          throw err;
        }
      }
      case 'verify': {
        const o = obj(args[0], 'opts');
        const device = phoneDevice(o['device']);
        const opts = captureOptions({
          kind: 'photo',
          ...(o['facing'] !== undefined ? { facing: o['facing'] } : {}),
          timeoutMs: o['timeoutMs'] ?? CAPTURE_TIMEOUT_MAX_MS,
        });
        if (!this.deps.capture) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
        const code = (this.deps.code ?? verifyCode)();
        const capture = await this.deps.capture(device, ref, { ...opts, overlay: verifyOverlay(code) });
        return { code, capture: capture as unknown as Json };
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `lock.${method} does not exist`);
    }
  }
}
