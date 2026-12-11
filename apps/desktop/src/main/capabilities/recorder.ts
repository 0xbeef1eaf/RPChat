/**
 * `recorder`: a character asks the user for a voice recording. The server shows the request
 * (Record / Not now) and, on Record, calls `recorder.record` here. A small window records the
 * microphone natively (recorder-window.ts, renderer/recorder.ts) and hands back a 16-bit mono WAV,
 * which is saved into the character's home (`companion/<name>.wav`) locally and on the server,
 * and answered as an `AssetRef`. Cancelling or closing the window answers `{ cancelled: true }`.
 * Registering this handler is what advertises `recorder` in the desktop's hello abilities.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';

export const RECORDER_DIR = 'companion';
export const RECORDER_MIN_SECONDS = 1;
export const RECORDER_MAX_SECONDS = 120;
export const RECORDER_DEFAULT_SECONDS = 30;
const REASON_MAX_CHARS = 500;
const WHO_MAX_CHARS = 80;

export interface RecordRequest {
  who: string;
  reason: string;
  maxSeconds: number;
}

export interface Recording {
  wav: Uint8Array;
  durationMs: number;
}

export interface RecorderHandlerDeps {
  /** Opens the recorder window; null when the user cancelled or closed it. May throw `RpError`. */
  openWindow(request: RecordRequest): Promise<Recording | null>;
  /** Local home cache directory of a character (`homes.dirFor(charRef)`). */
  homeDir(charRef: string): string;
  /** Upload a file into the server's character home (`files:saveHome`). */
  upload(charRef: string, relPath: string, bytes: Uint8Array): Promise<void>;
  /** Ask the OS for microphone access (macOS); false = refused. Defaults to granted. */
  micAccess?: () => Promise<boolean>;
  now?: () => Date;
  randomId?: () => string;
}

/** 8 random lowercase alphanumerics. */
export function randomAlnum(length = 8): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

/** `companion/2026-12-11T12-30-00-123Z-1a2b3c4d.wav` — sorts chronologically and never collides. */
export function recordingName(now: Date, id: string): string {
  return `${RECORDER_DIR}/${now.toISOString().replace(/[:.]/g, '-')}-${id}.wav`;
}

/**
 * `{ reason, maxSeconds, who? }`. `reason` must be a string; `maxSeconds` is rounded and clamped
 * into 1..120 (missing → 30, not a number → INVALID_ARGUMENT); `who` falls back to the character id.
 */
export function parseRecordArgs(arg: Json | undefined, context: ActionContext): RecordRequest {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) throw new RpError('INVALID_ARGUMENT', 'recorder.record expects { reason, maxSeconds, who? }');
  const rec = arg as Record<string, Json>;
  if (typeof rec.reason !== 'string') throw new RpError('INVALID_ARGUMENT', 'reason must be a string');
  let maxSeconds = RECORDER_DEFAULT_SECONDS;
  if (rec.maxSeconds !== undefined && rec.maxSeconds !== null) {
    if (typeof rec.maxSeconds !== 'number' || !Number.isFinite(rec.maxSeconds)) throw new RpError('INVALID_ARGUMENT', 'maxSeconds must be a number');
    maxSeconds = Math.min(RECORDER_MAX_SECONDS, Math.max(RECORDER_MIN_SECONDS, Math.round(rec.maxSeconds)));
  }
  const who = typeof rec.who === 'string' && rec.who.trim() ? rec.who.trim().slice(0, WHO_MAX_CHARS) : context.characterId;
  return { who, reason: rec.reason.trim().slice(0, REASON_MAX_CHARS), maxSeconds };
}

export class RecorderHandler implements CapabilityHandler {
  readonly moduleId = 'recorder';
  private busy = false;

  constructor(private readonly deps: RecorderHandlerDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    if (method !== 'record') throw new RpError('CAPABILITY_UNKNOWN', `Unknown method recorder.${method}`);
    const request = parseRecordArgs(args[0], context);
    if (this.busy) throw new RpError('CAPABILITY_FAILED', 'A voice recording is already in progress', { reason: 'busy' });
    this.busy = true;
    try {
      return (await this.record(request, context)) as unknown as Json;
    } finally {
      this.busy = false;
    }
  }

  private async record(request: RecordRequest, context: ActionContext): Promise<Record<string, Json>> {
    const allowed = await (this.deps.micAccess ?? (async () => true))().catch(() => false);
    if (!allowed) throw new RpError('CAPABILITY_FAILED', 'Microphone access was refused', { reason: 'microphone' });

    const recording = await this.deps.openWindow(request);
    if (!recording) return { cancelled: true };

    const charRef = characterRef(context.packId, context.characterId);
    const relPath = recordingName((this.deps.now ?? (() => new Date()))(), (this.deps.randomId ?? randomAlnum)());
    const local = path.join(this.deps.homeDir(charRef), relPath);
    await fs.mkdir(path.dirname(local), { recursive: true });
    await fs.writeFile(local, recording.wav);
    try {
      await this.deps.upload(charRef, relPath, recording.wav);
    } catch (err) {
      throw new RpError('CAPABILITY_FAILED', `Could not upload the recording: ${(err as Error).message}`, { reason: 'upload' });
    }
    return { source: 'home', path: relPath, kind: 'audio', mime: 'audio/wav', durationMs: recording.durationMs };
  }
}
