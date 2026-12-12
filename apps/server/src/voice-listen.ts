/**
 * `sdk.voice.listenFor`: listen to the user's microphone until they say one of a few phrases.
 *
 * Voice is the server's: a desktop only hears. The server picks a desktop that can `listen`
 * (`presence.pick('listen')`: online, and no other app holding the microphone for a call), then
 * asks it for the microphone one chunk at a time (`listen.chunk`). The desktop keeps the
 * microphone open for as long as chunks keep being asked for and answers each with its audio as a
 * 16-bit mono WAV and a cursor; the next request starts at that cursor, so consecutive chunks
 * follow each other with no gap. The server writes it to
 * a temporary file, transcribes it with its own speech engine and looks for the phrases
 * (`newPhraseHits` also catches a phrase cut in half between two chunks). No audio is kept.
 *
 * In the foreground the call resolves on the first hit or at the timeout. With `background: true`
 * it returns an id at once and raises a `voice-heard` event for every chunk with a hit, until the
 * timeout, `once`'s first hit, `stopListening` or another background listen by the same character.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HostEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import type { ServerPresenceProvider } from './presence.js';
import type { SpeechService } from './speech.js';
import type { PhraseHit } from './transcript-match.js';
import { newPhraseHits, normaliseWords } from './transcript-match.js';

/** The device ability `listenFor` needs: a desktop that registered the `listen` module. */
export const LISTEN_ABILITY = 'listen';

export const LISTEN_FOR_DEFAULT_MS = 10_000;
export const LISTEN_FOR_MIN_MS = 1_000;
/** A foreground call stays well under the sandbox's 10-minute cut-off for one host call. */
export const LISTEN_FOR_MAX_MS = 300_000;
/** A background listen keeps the microphone busy; half an hour is the most one may ask for. */
export const LISTEN_FOR_BACKGROUND_MAX_MS = 30 * 60_000;
export const LISTEN_FOR_DEFAULT_CHUNK = 3;
export const LISTEN_FOR_MIN_CHUNK = 1;
export const LISTEN_FOR_MAX_CHUNK = 15;
export const LISTEN_FOR_MAX_PHRASES = 20;
export const LISTEN_FOR_MAX_PHRASE_CHARS = 200;
/** Room for the desktop to open the microphone and send the chunk over the chunk length. */
const CHUNK_OVERHEAD_MS = 20_000;
/** A chunk that comes back faster than this is followed by a short pause, so the loop never spins. */
const MIN_CHUNK_MS = 250;
/** How much of what was heard a foreground call that heard nothing hands back. */
const TEXT_MAX_CHARS = 2_000;
/** The most a chunk's WAV may be: 15 s of 48 kHz 16-bit mono, with room to spare. */
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

export interface ListenForOptions {
  phrases: string[];
  timeoutMs: number;
  chunkSeconds: number;
  background: boolean;
  once: boolean;
  /** Where to listen: "auto" (default), "desktop", or a desktop's id or name. */
  device?: string;
}

/** Validates `listenFor(phrases, opts)` and fills in the defaults. */
export function parseListenFor(phrasesArg: unknown, optsArg: unknown): ListenForOptions {
  const list = typeof phrasesArg === 'string' ? [phrasesArg] : phrasesArg;
  if (!Array.isArray(list) || list.length === 0) throw new RpError('INVALID_ARGUMENT', 'phrases must be a non-empty array of strings');
  if (list.length > LISTEN_FOR_MAX_PHRASES) throw new RpError('INVALID_ARGUMENT', `at most ${LISTEN_FOR_MAX_PHRASES} phrases`);
  const phrases: string[] = [];
  for (const p of list) {
    if (typeof p !== 'string') throw new RpError('INVALID_ARGUMENT', 'every phrase must be a string');
    const trimmed = p.trim();
    if (trimmed.length > LISTEN_FOR_MAX_PHRASE_CHARS) throw new RpError('INVALID_ARGUMENT', `a phrase may be at most ${LISTEN_FOR_MAX_PHRASE_CHARS} characters`);
    if (normaliseWords(trimmed).length === 0) throw new RpError('INVALID_ARGUMENT', `phrase "${p}" has no words in it`);
    if (!phrases.includes(trimmed)) phrases.push(trimmed);
  }
  if (optsArg !== undefined && optsArg !== null && (typeof optsArg !== 'object' || Array.isArray(optsArg))) throw new RpError('INVALID_ARGUMENT', 'opts must be an object');
  const o = (optsArg ?? {}) as Record<string, Json>;
  const bool = (key: string): boolean => {
    const v = o[key];
    if (v !== undefined && v !== null && typeof v !== 'boolean') throw new RpError('INVALID_ARGUMENT', `opts.${key} must be a boolean`);
    return v === true;
  };
  const background = bool('background');
  const once = bool('once');
  const num = (key: string, fallback: number, min: number, max: number): number => {
    const v = o[key];
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpError('INVALID_ARGUMENT', `opts.${key} must be a number`);
    if (v < min || v > max) throw new RpError('INVALID_ARGUMENT', `opts.${key} must be between ${min} and ${max}${key === 'timeoutMs' && !background ? ' (use background: true for longer)' : ''}`);
    return Math.round(v);
  };
  const device = o.device;
  if (device !== undefined && device !== null && (typeof device !== 'string' || device.trim() === '')) throw new RpError('INVALID_ARGUMENT', 'opts.device must be a non-empty string');
  if (device === 'phone') throw new RpError('INVALID_ARGUMENT', 'listenFor listens on a desktop; a phone cannot listen yet');
  return {
    phrases,
    timeoutMs: num('timeoutMs', LISTEN_FOR_DEFAULT_MS, LISTEN_FOR_MIN_MS, background ? LISTEN_FOR_BACKGROUND_MAX_MS : LISTEN_FOR_MAX_MS),
    chunkSeconds: num('chunkSeconds', LISTEN_FOR_DEFAULT_CHUNK, LISTEN_FOR_MIN_CHUNK, LISTEN_FOR_MAX_CHUNK),
    background,
    once,
    ...(typeof device === 'string' && device !== 'auto' ? { device: device.trim() } : {}),
  };
}

export interface ListenForResult {
  /** The first phrase heard (as the caller wrote it), or null when none was heard before the timeout. */
  heard: string | null;
  /** The transcript of the chunk the phrase was heard in, or everything heard when nothing matched. */
  text: string;
  /** How many times each heard phrase was said in that chunk. */
  hits: PhraseHit[];
  elapsedMs: number;
  /** The desktop that listened. */
  device: string;
}

export interface VoiceListenDeps {
  gateway(): ClientGateway | undefined;
  presence: Pick<ServerPresenceProvider, 'pick'>;
  /** The speech engine; absent or unavailable: `listenFor` fails with CAPABILITY_FAILED. */
  speech?: Pick<SpeechService, 'available' | 'transcribe'>;
  /** Where chunks are written while they are transcribed (deleted right after). */
  tmpDir: string;
  emit(event: HostEvent): void;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface BackgroundListen {
  id: string;
  abort: AbortController;
}

/** Runs foreground and background listens; one background listen per character at a time. */
export class VoiceListenService {
  private readonly background = new Map<string, BackgroundListen>();
  /** Foreground listens in progress, so `stopAll` (the user's Stop, shutdown) ends them too. */
  private readonly foreground = new Set<AbortController>();

  constructor(private readonly deps: VoiceListenDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** `sdk.voice.listenFor(phrases, opts)` for a character. */
  async start(opts: ListenForOptions, characterRef: string): Promise<ListenForResult | { id: string; timeoutMs: number; device: string }> {
    if (!this.deps.speech?.available) {
      throw new RpError('CAPABILITY_FAILED', 'sdk.voice.listenFor needs the server\'s speech engine to understand what is said, and it is not installed (pnpm build:speech, or set RP_SPEECH_BIN)', { reason: 'no-speech' });
    }
    // Throws CAPABILITY_FAILED { reason: 'no-device', ability: 'listen' } when no desktop can.
    const device = this.deps.presence.pick(LISTEN_ABILITY, opts.device ?? 'desktop').id;
    if (!opts.background) {
      const abort = new AbortController();
      this.foreground.add(abort);
      try {
        return await this.loop(opts, device, characterRef, abort.signal, () => false);
      } finally {
        this.foreground.delete(abort);
      }
    }
    this.stop(characterRef);
    const job: BackgroundListen = { id: randomUUID(), abort: new AbortController() };
    this.background.set(characterRef, job);
    void this.loop(opts, device, characterRef, job.abort.signal, (hits, text) => {
      this.deps.emit({
        name: 'voice-heard',
        data: { characterRef, id: job.id, heard: hits[0]!.phrase, hits: hits as unknown as Json, text, device },
        at: new Date(this.now()).toISOString(),
      });
      return opts.once;
    })
      .catch((err: unknown) => this.deps.logger.warn(`[voice] background listenFor stopped: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        if (this.background.get(characterRef) === job) this.background.delete(characterRef);
        void this.release(device);
      });
    return { id: job.id, timeoutMs: opts.timeoutMs, device };
  }

  /** Stops the character's background listen (only the one with `id`, when given). Returns whether one was stopped. */
  stop(characterRef: string, id?: string): boolean {
    const job = this.background.get(characterRef);
    if (!job || (id !== undefined && job.id !== id)) return false;
    this.background.delete(characterRef);
    job.abort.abort();
    return true;
  }

  /** Ends every listen, foreground and background (the user's Stop, shutdown). */
  stopAll(): void {
    for (const job of this.background.values()) job.abort.abort();
    this.background.clear();
    for (const abort of this.foreground) abort.abort();
    this.foreground.clear();
  }

  /**
   * Ask for chunk after chunk, transcribe each, until the time is up or `onHit` says to stop. A
   * foreground listen (`onHit` never called) returns at the first hit.
   */
  private async loop(
    opts: ListenForOptions,
    device: string,
    characterRef: string,
    signal: AbortSignal,
    onHit: (hits: PhraseHit[], text: string) => boolean,
  ): Promise<ListenForResult> {
    const started = this.now();
    const deadline = started + opts.timeoutMs;
    const heardSoFar: string[] = [];
    let previous = '';
    let cursor: Json | undefined;
    try {
      while (!signal.aborted) {
        const left = deadline - this.now();
        if (left < 500) break;
        const seconds = Math.max(1, Math.min(opts.chunkSeconds, Math.ceil(left / 1000)));
        const chunkStarted = this.now();
        let text: string;
        try {
          const got = await this.chunk(device, characterRef, seconds, cursor);
          text = got.text;
          cursor = got.cursor;
        } catch (err) {
          if (signal.aborted) break;
          throw err;
        }
        if (signal.aborted) break;
        if (text.length > 0) heardSoFar.push(text);
        const hits = newPhraseHits(previous, text, opts.phrases);
        previous = text;
        if (hits.length > 0) {
          if (!opts.background) return { heard: hits[0]!.phrase, text, hits, elapsedMs: this.now() - started, device };
          if (onHit(hits, text)) break;
        }
        const took = this.now() - chunkStarted;
        if (took < MIN_CHUNK_MS) await (this.deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(MIN_CHUNK_MS - took);
      }
      return { heard: null, text: heardSoFar.join(' ').slice(-TEXT_MAX_CHARS), hits: [], elapsedMs: this.now() - started, device };
    } finally {
      if (!opts.background) await this.release(device);
    }
  }

  /** One chunk from the desktop's microphone, transcribed. The audio is deleted at once. */
  private async chunk(device: string, characterRef: string, seconds: number, from: Json | undefined): Promise<{ text: string; cursor: Json | undefined }> {
    const gw = this.deps.gateway();
    if (!gw) throw new RpError('CAPABILITY_FAILED', 'No desktop is connected to listen with', { reason: 'no-device', ability: LISTEN_ABILITY });
    const answer = (await gw.call(device, 'listen', 'chunk', { args: [{ seconds, ...(from !== undefined ? { from } : {}) }], context: contextOf(characterRef) }, seconds * 1000 + CHUNK_OVERHEAD_MS)) as {
      wav?: unknown;
      cursor?: Json;
    } | null;
    const wav = typeof answer?.wav === 'string' ? Buffer.from(answer.wav, 'base64') : undefined;
    if (!wav || wav.length < 44) throw new RpError('CAPABILITY_FAILED', 'The desktop sent no audio from the microphone', { reason: 'microphone' });
    if (wav.length > MAX_CHUNK_BYTES) throw new RpError('CAPABILITY_FAILED', 'The desktop sent too much audio for one chunk', { reason: 'microphone' });
    await fs.promises.mkdir(this.deps.tmpDir, { recursive: true });
    const file = path.join(this.deps.tmpDir, `listen-${randomUUID()}.wav`);
    try {
      await fs.promises.writeFile(file, wav);
      return { text: (await this.deps.speech!.transcribe(file)).text.trim(), cursor: answer?.cursor ?? undefined };
    } finally {
      await fs.promises.rm(file, { force: true }).catch(() => undefined);
    }
  }

  /** Let the desktop close the microphone now instead of waiting for its idle timer. */
  private async release(device: string): Promise<void> {
    const gw = this.deps.gateway();
    if (!gw) return;
    await gw.call(device, 'listen', 'stop', { args: [] }, 10_000).catch(() => undefined);
  }
}

function contextOf(characterRef: string): Record<string, string> {
  const [packId, characterId] = characterRef.split('/');
  return { packId: packId ?? 'server', characterId: characterId ?? 'default' };
}
