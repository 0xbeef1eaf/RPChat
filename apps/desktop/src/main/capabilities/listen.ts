/**
 * `listen`: the desktop lends its microphone to the server's `sdk.voice.listenFor`. The server
 * asks for one chunk at a time (`listen.chunk { seconds, from? }`) and transcribes it itself;
 * this side only records. The microphone opens on the first chunk asked for (a hidden page,
 * listen-window.ts) and stays open while chunks keep coming, so every chunk can start exactly
 * where the previous one ended (`from`, the cursor the last answer carried): no gap for a word
 * to fall into. It closes on `listen.stop` or after a short idle time. Nothing is written to disk.
 * Registering this handler is what advertises `listen` in the desktop's hello abilities.
 */
import type { CapabilityHandler, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { encodeWav } from './wav.js';

export const LISTEN_CHUNK_MIN_SECONDS = 1;
export const LISTEN_CHUNK_MAX_SECONDS = 15;
/** Audio kept behind the newest sample, so a chunk asked for a little late still starts at its cursor. */
export const LISTEN_KEEP_SECONDS = 30;
/** The microphone closes when no chunk has been asked for this long. */
export const LISTEN_IDLE_CLOSE_MS = 15_000;
/** How long past its length a chunk may take to arrive before the microphone counts as stuck. */
const CHUNK_SLACK_MS = 8_000;

/** Where a chunk ends: the stream it came from (a new one each time the microphone opens) and a sample index. */
export interface ListenCursor {
  epoch: number;
  end: number;
}

/**
 * Mono samples from one open microphone, numbered from 0 since it opened, keeping only the last
 * `keepSeconds`. Pure, so the chunking is testable without a microphone.
 */
export class SampleBuffer {
  private parts: Float32Array[] = [];
  /** Absolute index of the first kept sample. */
  private start = 0;
  /** Absolute index one past the newest sample. */
  end = 0;

  constructor(
    readonly epoch: number,
    readonly sampleRate: number,
    private readonly keepSeconds = LISTEN_KEEP_SECONDS,
  ) {}

  push(samples: Float32Array): void {
    if (samples.length === 0) return;
    this.parts.push(samples);
    this.end += samples.length;
    const keep = Math.ceil(this.keepSeconds * this.sampleRate);
    while (this.parts.length > 1 && this.end - this.start - this.parts[0]!.length >= keep) {
      this.start += this.parts[0]!.length;
      this.parts.shift();
    }
  }

  /** Where a chunk should start: at `from` when it is this stream's and still kept, else now. */
  startFor(from: ListenCursor | undefined): number {
    if (from && from.epoch === this.epoch && from.end >= this.start && from.end <= this.end) return from.end;
    return this.end;
  }

  /** The samples from `from` (absolute) to `to`, both within what is kept. */
  slice(from: number, to: number): Float32Array {
    const out = new Float32Array(Math.max(0, to - from));
    let at = this.start;
    let written = 0;
    for (const part of this.parts) {
      const partEnd = at + part.length;
      if (partEnd > from && at < to) {
        const a = Math.max(from, at) - at;
        const b = Math.min(to, partEnd) - at;
        out.set(part.subarray(a, b), written);
        written += b - a;
      }
      at = partEnd;
      if (at >= to) break;
    }
    return out;
  }
}

/** The microphone: opens a stream and hands its samples over until closed. */
export interface MicSource {
  /** Opens the microphone; resolves with its sample rate once it is recording. May throw `RpError`. */
  open(onSamples: (samples: Float32Array) => void, onFail: (message: string) => void): Promise<{ sampleRate: number }>;
  close(): void;
}

export interface ListenHandlerDeps {
  mic: MicSource;
  /** Ask the OS for microphone access (macOS); false = refused. Defaults to granted. */
  micAccess?: () => Promise<boolean>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

interface Waiter {
  until: number;
  wake(): void;
}

export function parseChunkArgs(arg: Json | undefined): { seconds: number; from?: ListenCursor } {
  const rec = arg && typeof arg === 'object' && !Array.isArray(arg) ? (arg as Record<string, Json>) : {};
  const s = rec.seconds;
  if (typeof s !== 'number' || !Number.isFinite(s)) throw new RpError('INVALID_ARGUMENT', 'listen.chunk expects { seconds }');
  const seconds = Math.min(LISTEN_CHUNK_MAX_SECONDS, Math.max(LISTEN_CHUNK_MIN_SECONDS, Math.round(s)));
  const f = rec.from;
  const from =
    f && typeof f === 'object' && !Array.isArray(f) && typeof (f as Record<string, Json>).epoch === 'number' && typeof (f as Record<string, Json>).end === 'number'
      ? { epoch: (f as Record<string, number>).epoch!, end: (f as Record<string, number>).end! }
      : undefined;
  return { seconds, ...(from ? { from } : {}) };
}

export class ListenHandler implements CapabilityHandler {
  readonly moduleId = 'listen';
  private buffer: SampleBuffer | undefined;
  private opening: Promise<SampleBuffer> | undefined;
  private epoch = 0;
  private failure: string | undefined;
  private waiters = new Set<Waiter>();
  private idle: { cancel(): void } | undefined;

  constructor(private readonly deps: ListenHandlerDeps) {}

  async invoke(method: string, args: Json[]): Promise<Json | void> {
    switch (method) {
      case 'chunk':
        return (await this.chunk(parseChunkArgs(args[0]))) as unknown as Json;
      case 'stop':
        this.close();
        return true;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method listen.${method}`);
    }
  }

  /** Whether the microphone is open now (for tests and status). */
  get listening(): boolean {
    return this.buffer !== undefined;
  }

  private async chunk(req: { seconds: number; from?: ListenCursor }): Promise<{ wav: string; cursor: ListenCursor; durationMs: number; sampleRate: number }> {
    this.idle?.cancel();
    this.idle = undefined;
    try {
      const buffer = await this.ensureOpen();
      const from = buffer.startFor(req.from);
      const to = from + req.seconds * buffer.sampleRate;
      await this.waitFor(buffer, to, req.seconds * 1000 + CHUNK_SLACK_MS);
      const pcm = buffer.slice(from, to);
      return {
        wav: Buffer.from(encodeWav(pcm, buffer.sampleRate)).toString('base64'),
        cursor: { epoch: buffer.epoch, end: to },
        durationMs: Math.round((pcm.length / buffer.sampleRate) * 1000),
        sampleRate: buffer.sampleRate,
      };
    } finally {
      this.armIdle();
    }
  }

  private async ensureOpen(): Promise<SampleBuffer> {
    if (this.buffer) return this.buffer;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const allowed = await (this.deps.micAccess ?? (async () => true))().catch(() => false);
      if (!allowed) throw new RpError('CAPABILITY_FAILED', 'Microphone access was refused', { reason: 'microphone' });
      const epoch = ++this.epoch;
      this.failure = undefined;
      let buffer: SampleBuffer | undefined;
      const { sampleRate } = await this.deps.mic.open(
        (samples) => {
          if (!buffer || this.buffer !== buffer) return;
          buffer.push(samples);
          for (const w of [...this.waiters]) if (buffer.end >= w.until) w.wake();
        },
        (message) => {
          this.failure = message;
          this.close();
        },
      );
      if (!Number.isInteger(sampleRate) || sampleRate < 3000 || sampleRate > 384_000) {
        this.deps.mic.close();
        throw new RpError('CAPABILITY_FAILED', 'The microphone reported a bad sample rate', { reason: 'microphone' });
      }
      buffer = new SampleBuffer(epoch, sampleRate);
      this.buffer = buffer;
      return buffer;
    })().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  private waitFor(buffer: SampleBuffer, until: number, timeoutMs: number): Promise<void> {
    if (buffer.end >= until) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        until,
        wake: () => {
          this.waiters.delete(waiter);
          timer.cancel();
          if (this.buffer !== buffer) {
            reject(new RpError('CAPABILITY_FAILED', `The microphone stopped${this.failure ? `: ${this.failure}` : ''}`, { reason: 'microphone' }));
          } else resolve();
        },
      };
      const timer = this.timer(() => {
        this.waiters.delete(waiter);
        reject(new RpError('CAPABILITY_FAILED', 'The microphone sent no sound in time', { reason: 'microphone' }));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  private armIdle(): void {
    this.idle?.cancel();
    this.idle = this.timer(() => this.close(), LISTEN_IDLE_CLOSE_MS);
  }

  private timer(fn: () => void, ms: number): { cancel(): void } {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(t) };
  }

  /** Closes the microphone; chunks still waiting fail. */
  close(): void {
    this.idle?.cancel();
    this.idle = undefined;
    if (!this.buffer) return;
    this.buffer = undefined;
    this.deps.mic.close();
    for (const w of [...this.waiters]) w.wake();
  }
}

