/**
 * `voice-call`: the desktop's side of `sdk.voice.call`. The server rings (`ring`), and a small
 * visible call window (call-window.ts, renderer/call.ts) shows who is calling with Answer and
 * Decline. Only once the user answers does the window open the microphone; the server then pulls
 * what it heard a little at a time (`listen`) and sends the character's lines to play (`play`,
 * `stop` when the user talks over one). The window has a Hang up button for as long as the call
 * lasts; hanging up (or closing the window) answers the next `listen` with `hungUp`. `end` closes
 * it from the server's side (the character hung up, Stop, the time limit). Nothing is written to
 * disk, and the microphone is never open outside an answered call.
 * Registering this handler is what advertises `voice-call` in the desktop's hello abilities.
 */
import type { CapabilityHandler, Json } from '@rp/shared';
import { RpError } from '@rp/shared';

/** Audio kept for the server between two `listen`s; older audio is dropped. */
export const CALL_BUFFER_SECONDS = 10;
/** How long past its `ms` a `listen` waits for audio before answering what it has. */
const LISTEN_SLACK_MS = 1500;
const MAX_RING_MS = 120_000;
const NAME_MAX_CHARS = 80;
/** The biggest picture shown (a data: URL). */
const PICTURE_MAX_CHARS = 1024 * 1024;

export interface CallScreenInfo {
  callId: string;
  name: string;
  /** A data: URL, or absent. */
  picture?: string;
}

export interface CallScreenEvents {
  answer(): void;
  decline(): void;
  hangUp(): void;
  /** Microphone samples, mono floats in [-1, 1]. */
  samples(pcm: Float32Array, sampleRate: number): void;
  /** The microphone could not be opened, or stopped. */
  fail(message: string): void;
}

/** The visible call window. */
export interface CallScreen {
  /** Shows the incoming call. May throw `RpError`. */
  open(info: CallScreenInfo, events: CallScreenEvents): void;
  play(wav: Uint8Array): void;
  stopPlayback(): void;
  /** The call is over: says so briefly, then closes. */
  ended(reason: string): void;
}

export interface CallHandlerDeps {
  screen: CallScreen;
  /** Ask the OS for microphone access (macOS); false = refused. Defaults to granted. */
  micAccess?: () => Promise<boolean>;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

interface Active {
  callId: string;
  phase: 'ringing' | 'connected';
  ring?: (answer: { answered: boolean; reason?: string }) => void;
  ringTimer?: { cancel(): void };
  parts: Int16Array[];
  samples: number;
  sampleRate?: number;
  hungUp?: string;
  waiters: Set<() => void>;
}

function argsOf(args: Json[]): Record<string, Json> {
  const a = args[0];
  return a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, Json>) : {};
}

function callIdOf(o: Record<string, Json>): string {
  const id = o.callId;
  if (typeof id !== 'string' || !id) throw new RpError('INVALID_ARGUMENT', 'voice-call expects a callId');
  return id;
}

/** Floats in [-1, 1] as 16-bit samples. */
export function toInt16(pcm: Float32Array): Int16Array {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i] ?? 0));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out;
}

export class CallHandler implements CapabilityHandler {
  readonly moduleId = 'voice-call';
  private active: Active | undefined;

  constructor(private readonly deps: CallHandlerDeps) {}

  async invoke(method: string, args: Json[] = []): Promise<Json | void> {
    const o = argsOf(args);
    switch (method) {
      case 'ring':
        return this.ring(o);
      case 'listen':
        return this.listen(callIdOf(o), typeof o.ms === 'number' && Number.isFinite(o.ms) ? Math.max(50, Math.min(5000, o.ms)) : 300);
      case 'play': {
        const a = this.mine(callIdOf(o));
        if (!a || a.phase !== 'connected') return false;
        const wav = typeof o.wav === 'string' ? Buffer.from(o.wav, 'base64') : undefined;
        if (!wav || wav.length < 44) throw new RpError('INVALID_ARGUMENT', 'voice-call.play expects a wav');
        this.deps.screen.play(new Uint8Array(wav));
        return true;
      }
      case 'stop':
        if (this.mine(callIdOf(o))) this.deps.screen.stopPlayback();
        return true;
      case 'end': {
        const a = this.mine(callIdOf(o));
        if (!a) return false;
        this.finish(a, typeof o.reason === 'string' ? o.reason : 'ended');
        return true;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method voice-call.${method}`);
    }
  }

  /** Whether a call is ringing or in progress (status, tests). */
  get inCall(): boolean {
    return this.active !== undefined;
  }

  private mine(callId: string): Active | undefined {
    return this.active?.callId === callId ? this.active : undefined;
  }

  private timer(fn: () => void, ms: number): { cancel(): void } {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    return { cancel: () => clearTimeout(t) };
  }

  private ring(o: Record<string, Json>): Promise<Json> {
    const callId = callIdOf(o);
    if (this.active) throw new RpError('CAPABILITY_FAILED', 'A call is already in progress on this desktop', { reason: 'busy' });
    const name = typeof o.name === 'string' && o.name.trim() ? o.name.trim().slice(0, NAME_MAX_CHARS) : 'Your character';
    const picture = typeof o.picture === 'string' && o.picture.startsWith('data:image/') && o.picture.length <= PICTURE_MAX_CHARS ? o.picture : undefined;
    const timeoutMs = typeof o.timeoutMs === 'number' && Number.isFinite(o.timeoutMs) ? Math.max(1000, Math.min(MAX_RING_MS, o.timeoutMs)) : 45_000;
    const a: Active = { callId, phase: 'ringing', parts: [], samples: 0, waiters: new Set() };
    this.active = a;
    return new Promise<Json>((resolve, reject) => {
      a.ring = (answer) => {
        a.ring = undefined;
        a.ringTimer?.cancel();
        resolve(answer as unknown as Json);
      };
      a.ringTimer = this.timer(() => {
        a.ring?.({ answered: false, reason: 'timeout' });
        this.finish(a, 'unanswered');
      }, timeoutMs);
      try {
        this.deps.screen.open({ callId, name, ...(picture ? { picture } : {}) }, this.events(a));
      } catch (err) {
        a.ringTimer.cancel();
        if (this.active === a) this.active = undefined;
        reject(err);
      }
    });
  }

  private events(a: Active): CallScreenEvents {
    return {
      answer: () => {
        if (this.active !== a || a.phase !== 'ringing') return;
        void (this.deps.micAccess ?? (async () => true))()
          .catch(() => false)
          .then((ok) => {
            if (this.active !== a) return;
            if (!ok) {
              a.ring?.({ answered: false, reason: 'microphone' });
              this.finish(a, 'microphone');
              return;
            }
            a.phase = 'connected';
            a.ring?.({ answered: true });
          });
      },
      decline: () => {
        if (this.active !== a) return;
        a.ring?.({ answered: false, reason: 'declined' });
        this.finish(a, 'declined');
      },
      hangUp: () => {
        if (this.active !== a) return;
        if (a.phase === 'ringing') {
          a.ring?.({ answered: false, reason: 'declined' });
          this.finish(a, 'declined');
          return;
        }
        a.hungUp = 'hung-up';
        this.wake(a);
      },
      samples: (pcm, sampleRate) => this.push(a, pcm, sampleRate),
      fail: (message) => {
        if (this.active !== a) return;
        if (a.phase === 'ringing') {
          a.ring?.({ answered: false, reason: 'microphone' });
          this.finish(a, 'microphone');
          return;
        }
        a.hungUp = `microphone: ${message}`;
        this.wake(a);
      },
    };
  }

  private push(a: Active, pcm: Float32Array, sampleRate: number): void {
    if (this.active !== a || a.phase !== 'connected' || pcm.length === 0) return;
    const rate = Math.round(sampleRate);
    if (a.sampleRate !== undefined && a.sampleRate !== rate) {
      a.parts = [];
      a.samples = 0;
    }
    a.sampleRate = rate;
    const part = toInt16(pcm);
    a.parts.push(part);
    a.samples += part.length;
    const keep = CALL_BUFFER_SECONDS * rate;
    while (a.parts.length > 1 && a.samples - a.parts[0]!.length >= keep) a.samples -= a.parts.shift()!.length;
    this.wake(a);
  }

  private wake(a: Active): void {
    for (const w of [...a.waiters]) w();
  }

  private async listen(callId: string, ms: number): Promise<Json> {
    const a = this.mine(callId);
    if (!a) return { hungUp: true };
    if (a.phase === 'connected' && !a.hungUp) {
      const enough = () => a.sampleRate !== undefined && a.samples >= (a.sampleRate * ms) / 1000;
      if (!enough()) {
        await new Promise<void>((resolve) => {
          const done = () => {
            a.waiters.delete(check);
            timer.cancel();
            resolve();
          };
          const check = () => {
            if (enough() || a.hungUp || this.active !== a) done();
          };
          const timer = this.timer(done, ms + LISTEN_SLACK_MS);
          a.waiters.add(check);
        });
      }
    }
    if (a.hungUp || this.active !== a) {
      const why = a.hungUp ?? 'ended';
      if (this.active === a) this.finish(a, why);
      return { hungUp: true, reason: why };
    }
    const pcm = new Int16Array(a.samples);
    let at = 0;
    for (const p of a.parts) {
      pcm.set(p, at);
      at += p.length;
    }
    a.parts = [];
    a.samples = 0;
    return { pcm: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64'), sampleRate: a.sampleRate ?? 16_000 };
  }

  private finish(a: Active, reason: string): void {
    if (this.active !== a) return;
    this.active = undefined;
    a.ringTimer?.cancel();
    this.wake(a);
    this.deps.screen.ended(reason);
  }
}
