/**
 * What `sdk.camera.ask` and `sdk.voice.ask` share: the open requests of every character, kept in a
 * file of their own (they survive a restart), each with its expiry timer; the argument checks; and
 * the check of a phone's signed upload before it is moved into the character's home.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateCaptureProof } from '@rp/companion-protocol';
import type { CaptureProof } from '@rp/companion-protocol';
import type { ActionContext } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import { proofProblem } from './phone-media.js';
import type { PairedClient } from './store.js';
import { readJsonFile, writeJsonFile } from './store.js';
import type { CompletedUpload } from './uploads.js';

/** How far a capture's `takenAt` may be from the call (clocks drift a little). */
export const CAPTURE_CLOCK_SLACK_MS = 2 * 60_000;
export const ASK_DEFAULT_EXPIRY_MS = 30 * 60_000;
export const ASK_MAX_EXPIRY_MS = 6 * 60 * 60_000;
export const ASK_MIN_EXPIRY_MS = 60_000;
/** Longest `reason` an ask takes. */
export const ASK_REASON_MAX = 200;
/** Open asks per character, per kind of ask. */
export const ASKS_PER_CHARACTER = 10;

/** The fields every ask has. */
export interface OpenAsk {
  requestId: string;
  /** The pack's own id for the request (unique per character among open ones). */
  id: string;
  characterRef: string;
  sessionId: string;
  reason: string;
  /** What the pack asked for: "auto", "phone", "desktop", or a device id or name. */
  device: string;
  /** The device it went (or goes) to. */
  target: string;
  createdAt: string;
  expiresAt: string;
  /** A desktop ask was shown (it is not shown again on every reconnect). */
  shown?: boolean;
}

export function optsOf(v: unknown): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new RpError('INVALID_ARGUMENT', 'options must be an object');
  return v as Record<string, unknown>;
}

export function str(v: unknown, name: string, max: number, required = false): string | undefined {
  if (v === undefined || v === null) {
    if (required) throw new RpError('INVALID_ARGUMENT', `${name} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${name} must be a string`);
  const t = v.trim();
  if (required && !t) throw new RpError('INVALID_ARGUMENT', `${name} is required`);
  if (t.length > max) throw new RpError('INVALID_ARGUMENT', `${name} must be at most ${max} characters`);
  return t || undefined;
}

/** `expiresInMs`, clamped to 1 minute..6 hours (default 30 minutes). */
export function expiryOf(v: unknown): number {
  if (v === undefined) return ASK_DEFAULT_EXPIRY_MS;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpError('INVALID_ARGUMENT', 'expiresInMs must be a number');
  return Math.min(ASK_MAX_EXPIRY_MS, Math.max(ASK_MIN_EXPIRY_MS, Math.round(v)));
}

/** Longest countdown before a shot a pack may suggest. */
export const ASK_COUNTDOWN_MAX_SECONDS = 30;

/** `countdownSeconds`: a whole number 0..30 (0: none), or undefined when not given. */
export function countdownOf(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > ASK_COUNTDOWN_MAX_SECONDS) {
    throw new RpError('INVALID_ARGUMENT', `countdownSeconds must be a whole number from 0 to ${ASK_COUNTDOWN_MAX_SECONDS}`);
  }
  return v;
}

/** `device`: "auto" when not given. */
export function deviceOf(v: unknown): string {
  return v === undefined || v === null ? 'auto' : str(v, 'device', 128, true)!;
}

/**
 * The open asks of one kind, in their own file, each with a timer that calls `onExpire` once its
 * time is up (also for asks loaded from the file).
 */
export class AskBook<T extends OpenAsk> {
  private readonly file: string;
  private asks: T[];
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    dir: string,
    fileName: string,
    private readonly now: () => number,
    private readonly onExpire: (a: T) => void,
  ) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, fileName);
    const raw = readJsonFile<{ asks?: T[] }>(this.file);
    this.asks = Array.isArray(raw?.asks) ? raw!.asks.filter((a) => a && typeof a.requestId === 'string') : [];
    for (const a of this.asks) this.arm(a);
  }

  save(): void {
    writeJsonFile(this.file, { asks: this.asks });
  }

  private arm(a: T): void {
    const delay = Math.max(0, Date.parse(a.expiresAt) - this.now());
    const t = setTimeout(() => {
      const gone = this.take(a.requestId);
      if (gone) this.onExpire(gone);
    }, Math.min(delay, 2 ** 31 - 1));
    t.unref?.();
    this.timers.set(a.requestId, t);
  }

  all(): readonly T[] {
    return this.asks;
  }

  get(requestId: string): T | undefined {
    return this.asks.find((a) => a.requestId === requestId);
  }

  /** Open asks of a character, oldest first (copies). */
  pending(characterRef: string): T[] {
    return this.asks.filter((a) => a.characterRef === characterRef).map((a) => ({ ...a }));
  }

  /** Throws INVALID_ARGUMENT when `id` is already open for the character, or it has the most open. */
  checkRoom(characterRef: string, id: string, what: string): void {
    if (this.asks.some((a) => a.characterRef === characterRef && a.id === id)) {
      throw new RpError('INVALID_ARGUMENT', `a ${what} request "${id}" is already open; cancel it first`);
    }
    if (this.asks.filter((a) => a.characterRef === characterRef).length >= ASKS_PER_CHARACTER) {
      throw new RpError('INVALID_ARGUMENT', `at most ${ASKS_PER_CHARACTER} ${what} requests may be open`);
    }
  }

  add(a: T): void {
    this.asks.push(a);
    this.save();
    this.arm(a);
  }

  /** Removes an open ask (answered, cancelled, expired). Undefined when it is not open any more. */
  take(requestId: string): T | undefined {
    const i = this.asks.findIndex((a) => a.requestId === requestId);
    if (i < 0) return undefined;
    const [a] = this.asks.splice(i, 1);
    const t = this.timers.get(requestId);
    if (t) clearTimeout(t);
    this.timers.delete(requestId);
    this.save();
    return a;
  }

  /** Withdraws a character's open ask by its own id. False when there is none. */
  cancel(characterRef: string, id: string): boolean {
    const a = this.asks.find((x) => x.characterRef === characterRef && x.id === id);
    if (!a) return false;
    this.take(a.requestId);
    return true;
  }
}

/** A phone's upload whose signed proof checks out; `discard` deletes it. */
export interface CheckedUpload {
  upload: CompletedUpload;
  proof: CaptureProof;
  client: PairedClient;
  discard(): Promise<void>;
}

/**
 * The upload a phone answered a request with, checked against the capture proof it signed: the
 * upload is this phone's, finished and of `purpose`; the proof is for these bytes, this device,
 * signed with its key, and taken since `startedAt`. Calls `fail` (which throws) when anything is off.
 */
export async function checkPhoneUpload(
  gw: ClientGateway,
  deviceId: string,
  value: { upload?: unknown; proof?: unknown } | null,
  opts: { purpose: CompletedUpload['purpose']; startedAt: number; now: number; fail: (why: string) => never },
): Promise<CheckedUpload> {
  const { fail } = opts;
  const client = gw.registry.get(deviceId);
  if (!client) return fail('the phone is gone');
  if (!value || typeof value.upload !== 'string') return fail('no upload in the result');
  const upload = gw.uploads.take(value.upload, client.id);
  if (!upload || upload.purpose !== opts.purpose) return fail('the upload is missing or unfinished');
  const discard = () => fs.promises.rm(upload.filePath, { force: true }).then(() => undefined, () => undefined);
  const problem = proofProblem(value.proof, upload, client);
  if (problem) {
    await discard();
    return fail(problem);
  }
  const proof = validateCaptureProof(value.proof);
  if (!proof.ok) return fail('malformed proof');
  if (proof.value.takenAt < opts.startedAt - CAPTURE_CLOCK_SLACK_MS || proof.value.takenAt > opts.now + CAPTURE_CLOCK_SLACK_MS) {
    await discard();
    return fail('it was not taken during this request');
  }
  return { upload, proof: proof.value, client, discard };
}

/** Moves a file into place (copying across filesystems). */
export async function moveFile(from: string, dest: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.promises.rename(from, dest);
  } catch {
    await fs.promises.copyFile(from, dest);
    await fs.promises.rm(from, { force: true }).catch(() => undefined);
  }
}

/** `timeoutMs` of `sdk.camera.capture` / `sdk.voice.record`: default 5 minutes, at most 9 (the sandbox waits 10 for a host call). */
export const AWAIT_DEFAULT_TIMEOUT_MS = 5 * 60_000;
export const AWAIT_MAX_TIMEOUT_MS = 9 * 60_000;

/** `timeoutMs`, clamped to 1..9 minutes (default 5). It becomes the ask's expiry. */
export function awaitTimeoutOf(v: unknown): number {
  if (v === undefined || v === null) return AWAIT_DEFAULT_TIMEOUT_MS;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpError('INVALID_ARGUMENT', 'timeoutMs must be a number');
  return Math.min(AWAIT_MAX_TIMEOUT_MS, Math.max(ASK_MIN_EXPIRY_MS, Math.round(v)));
}

/**
 * The options of an awaited ask (`capture` / `record`) as the ask itself takes them: an id of its
 * own, the expiry from `timeoutMs`, and, when no `device` is given, the device whose event started
 * this run (a to-do ticked on a phone verifies on that phone).
 */
export function awaitedAskOpts(raw: unknown, context: ActionContext, prefix: string): Record<string, unknown> {
  const { timeoutMs, ...o } = optsOf(raw);
  const trigger = context.trigger;
  const device = o.device ?? (trigger.kind === 'event' && trigger.device ? trigger.device : undefined);
  return { ...o, id: `${prefix}:${randomUUID().slice(0, 8)}`, expiresInMs: awaitTimeoutOf(timeoutMs), ...(device !== undefined ? { device } : {}) };
}

/** Settles the promise of an awaited ask once it is answered, declined, expired or cancelled. */
export class AskWaiters<R> {
  private readonly waiters = new Map<string, (r: R) => void>();
  wait(requestId: string): Promise<R> {
    return new Promise<R>((resolve) => this.waiters.set(requestId, resolve));
  }
  settle(requestId: string, r: R): void {
    const w = this.waiters.get(requestId);
    this.waiters.delete(requestId);
    w?.(r);
  }
}
