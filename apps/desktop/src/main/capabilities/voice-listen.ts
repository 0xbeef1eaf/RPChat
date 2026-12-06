/**
 * `sdk.voice.listenFor`: listen to the microphone until one of a few phrases is said.
 *
 * There is no speech recogniser inside the app; speech to text is the user's own "Listen" command
 * (`stt`: record up to `{seconds}` and print the transcript). So this runs that command again and
 * again in short chunks and looks for the phrases in each transcript (`newPhraseHits` also catches
 * a phrase cut in half between two chunks). Each run is the same microphone recording the user
 * already allowed for `sdk.voice.listen`; nothing else touches the microphone.
 *
 * In the foreground the call resolves on the first hit or at the timeout. With `background: true`
 * it returns an id at once and raises a `voice-heard` event for every chunk with a hit, until the
 * timeout, `once`'s first hit, `stopListening` or another background listen by the same character.
 */
import { randomUUID } from 'node:crypto';
import type { HostEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { templateLocation } from '../commands.js';
import type { CommandRunner } from './commands-runner.js';
import type { PhraseHit } from './transcript-match.js';
import { newPhraseHits, normaliseWords } from './transcript-match.js';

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
/** Room for the recorder and transcriber over the chunk length. */
const CHUNK_OVERHEAD_MS = 30_000;
/** A chunk that comes back faster than this (a recorder that exits at once) is followed by a short pause, so the loop never spins. */
const MIN_CHUNK_MS = 250;
/** How much of what was heard a foreground call that heard nothing hands back. */
const TEXT_MAX_CHARS = 2_000;

export interface ListenForOptions {
  phrases: string[];
  timeoutMs: number;
  chunkSeconds: number;
  background: boolean;
  once: boolean;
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
  return {
    phrases,
    timeoutMs: num('timeoutMs', LISTEN_FOR_DEFAULT_MS, LISTEN_FOR_MIN_MS, background ? LISTEN_FOR_BACKGROUND_MAX_MS : LISTEN_FOR_MAX_MS),
    chunkSeconds: num('chunkSeconds', LISTEN_FOR_DEFAULT_CHUNK, LISTEN_FOR_MIN_CHUNK, LISTEN_FOR_MAX_CHUNK),
    background,
    once,
  };
}

/** The error when no "Listen" command is set: what it must do and what to install. */
export function noListenCommand(): RpError {
  return new RpError(
    'CAPABILITY_FAILED',
    `sdk.voice.listenFor needs speech to text, and no Listen command is configured. Ask the user to install a local recogniser (whisper.cpp's whisper-cli, or vosk) and set a command in ${templateLocation('stt')} that records up to {seconds} seconds from the microphone and prints what was said`,
    { template: 'stt', usedBy: 'sdk.voice.listenFor' },
  );
}

export interface ListenForResult {
  /** The first phrase heard (as you wrote it), or null when none was heard before the timeout. */
  heard: string | null;
  /** The transcript of the chunk the phrase was heard in, or everything heard when nothing matched. */
  text: string;
  /** How many times each heard phrase was said in that chunk. */
  hits: PhraseHit[];
  elapsedMs: number;
}

export interface ListenForDeps {
  commands: CommandRunner;
  emit?: (event: HostEvent) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: Pick<Console, 'warn'>;
}

interface BackgroundListen {
  id: string;
  abort: AbortController;
}

/** Runs foreground and background listens; one background listen per character at a time. */
export class PhraseListener {
  private readonly background = new Map<string, BackgroundListen>();

  constructor(private readonly deps: ListenForDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  async start(opts: ListenForOptions, characterRef: string): Promise<ListenForResult | { id: string; timeoutMs: number }> {
    if (!(await this.deps.commands.isConfigured('stt'))) throw noListenCommand();
    if (!opts.background) return this.loop(opts, new AbortController().signal, () => false);
    if (!this.deps.emit) throw new RpError('CAPABILITY_FAILED', 'Background listening is not available in this app');
    this.stop(characterRef);
    const job: BackgroundListen = { id: randomUUID(), abort: new AbortController() };
    this.background.set(characterRef, job);
    const emit = this.deps.emit;
    void this.loop(opts, job.abort.signal, (hits, text) => {
      emit({
        name: 'voice-heard',
        data: { id: job.id, heard: hits[0]!.phrase, hits: hits as unknown as Json, text, characterRef },
        at: new Date(this.now()).toISOString(),
      });
      return opts.once;
    })
      .catch((err: unknown) => this.deps.logger?.warn(`[voice] background listenFor stopped: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        if (this.background.get(characterRef) === job) this.background.delete(characterRef);
      });
    return { id: job.id, timeoutMs: opts.timeoutMs };
  }

  /** Stops the character's background listen (only the one with `id`, when given). Returns whether one was stopped. */
  stop(characterRef: string, id?: string): boolean {
    const job = this.background.get(characterRef);
    if (!job || (id !== undefined && job.id !== id)) return false;
    this.background.delete(characterRef);
    job.abort.abort();
    return true;
  }

  stopAll(): void {
    for (const job of this.background.values()) job.abort.abort();
    this.background.clear();
  }

  /**
   * Record and transcribe chunk after chunk until the time is up or `onHit` says to stop. A
   * foreground listen (`onHit` never called) returns at the first hit.
   */
  private async loop(opts: ListenForOptions, signal: AbortSignal, onHit: (hits: PhraseHit[], text: string) => boolean): Promise<ListenForResult> {
    const started = this.now();
    const deadline = started + opts.timeoutMs;
    const heardSoFar: string[] = [];
    let previous = '';
    while (!signal.aborted) {
      const left = deadline - this.now();
      if (left < 500) break;
      const seconds = Math.max(1, Math.min(opts.chunkSeconds, Math.ceil(left / 1000)));
      const chunkStarted = this.now();
      let text: string;
      try {
        text = (await this.deps.commands.runChecked('stt', { seconds: String(seconds) }, { signal, timeoutMs: seconds * 1000 + CHUNK_OVERHEAD_MS })).stdout.trim();
      } catch (err) {
        if (signal.aborted) break;
        throw err;
      }
      if (signal.aborted) break;
      if (text.length > 0) heardSoFar.push(text);
      const hits = newPhraseHits(previous, text, opts.phrases);
      previous = text;
      if (hits.length > 0) {
        if (!opts.background) return { heard: hits[0]!.phrase, text, hits, elapsedMs: this.now() - started };
        if (onHit(hits, text)) break;
      }
      const took = this.now() - chunkStarted;
      if (took < MIN_CHUNK_MS) await (this.deps.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(MIN_CHUNK_MS - took);
    }
    return { heard: null, text: heardSoFar.join(' ').slice(-TEXT_MAX_CHARS), hits: [], elapsedMs: this.now() - started };
  }
}
