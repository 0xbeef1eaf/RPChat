/**
 * `sdk.voice.call`: a live voice call from a character, answered by the user on their desktop or
 * phone.
 *
 * Voice stays the server's: the device only rings, records and plays. The call is explicit and
 * visible: the device shows an incoming call (name, picture, Answer, Decline) and, once answered,
 * a call screen with a hang-up button for as long as it lasts. Nothing listens before the user
 * answers or after the call ends.
 *
 * The device (the `voice-call` module on a desktop, the `voice-call` ability on a phone) answers:
 * - `ring { callId, characterRef, name, picture?, timeoutMs }` → `{ answered: boolean }`, once the
 *   user picks up or declines (or the ring times out on the device);
 * - `listen { callId, ms }` → `{ pcm, sampleRate, hungUp? }`: the microphone audio since the last
 *   `listen` (16-bit little-endian mono, base64), waiting until about `ms` of it is there.
 *   `hungUp: true` once the user hung up. The server keeps asking, back to back, for the whole call,
 *   so this is a pull stream with no gap;
 * - `play { callId, wav, durationMs }`: play one line of the character's (a WAV, base64);
 * - `stop { callId }`: stop what is playing (the user talked over it);
 * - `end { callId, reason }`: the call is over; close the call screen and the microphone.
 *
 * Here: an energy detector (`UtteranceDetector`) finds where the user starts and stops speaking;
 * each utterance is written to a temporary WAV, transcribed by the speech engine and deleted at
 * once. The text becomes a user message in the character's conversation and runs a turn of its
 * model (with the call's `note` as the turn note); the reply is spoken like `sdk.voice.speak` (the
 * voice director included) and sent to the device to play. When the user starts speaking while a
 * reply is being written or played, the reply is cancelled and the device stops playing.
 *
 * One call at a time across the host. The user's Stop (`safe-stop`) and shutdown end it. A call is
 * never placed while the user is driving.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HostEvent, Json, StatusDevice } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import type { ServerPresenceProvider } from './presence.js';
import type { SpeechService } from './speech.js';

/** The device ability a call needs: a desktop's `voice-call` module or a phone's `voice-call` ability. */
export const VOICE_CALL_ABILITY = 'voice-call';
/** How long a call rings before it counts as unanswered. */
export const CALL_RING_MS = 45_000;
export const CALL_DEFAULT_MINUTES = 10;
export const CALL_MAX_MINUTES = 30;
export const CALL_OPENING_MAX_CHARS = 2000;
export const CALL_NOTE_MAX_CHARS = 1000;
/** How much audio each `listen` asks for. */
export const CALL_LISTEN_MS = 300;
/** The longest a spoken reply may be; a longer one is cut at a sentence. */
const REPLY_MAX_CHARS = 2000;
/** Room over the ring time for the device's own answer to arrive. */
const RING_SLACK_MS = 15_000;
/** A `listen` that takes longer than this has lost the device. */
const LISTEN_TIMEOUT_MS = 10_000;
/** This many failed `listen`s in a row end the call. */
const LISTEN_FAILURES_END = 3;
/** The most audio one `listen` may carry: 10 s of 48 kHz 16-bit mono. */
const MAX_LISTEN_BYTES = 10 * 48_000 * 2;
/** Presence is checked for driving every this many `listen`s (about every 3 s). */
const DRIVING_CHECK_EVERY = 10;
/** The pause after a `listen` that brought no audio. */
const EMPTY_LISTEN_PAUSE_MS = 100;

export type CallEndReason = 'hung-up' | 'ended' | 'time-limit' | 'stopped' | 'driving' | 'lost' | 'shutdown';
export type CallDeclineReason = 'declined' | 'unanswered' | 'unreachable' | 'stopped';

export interface CallLine {
  who: 'user' | 'character';
  text: string;
  at: string;
}

export interface CallOptions {
  opening?: string;
  maxMinutes: number;
  /** "auto" (default: where the user is), "desktop", "phone", or a device id or name. */
  device?: string;
  note?: string;
}

/** Validates `call(opts)` and fills in the defaults. */
export function parseCallOptions(raw: unknown): CallOptions {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) throw new RpError('INVALID_ARGUMENT', 'call expects an options object');
  const o = (raw ?? {}) as Record<string, unknown>;
  const text = (key: string, max: number): string | undefined => {
    const v = o[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${key} must be a string`);
    const t = v.trim();
    if (t.length > max) throw new RpError('INVALID_ARGUMENT', `${key} may be at most ${max} characters`);
    return t || undefined;
  };
  let maxMinutes = CALL_DEFAULT_MINUTES;
  if (o.maxMinutes !== undefined && o.maxMinutes !== null) {
    const m = o.maxMinutes;
    if (typeof m !== 'number' || !Number.isFinite(m) || m <= 0) throw new RpError('INVALID_ARGUMENT', `maxMinutes must be a number of minutes, at most ${CALL_MAX_MINUTES}`);
    maxMinutes = Math.min(CALL_MAX_MINUTES, m);
  }
  const device = o.device;
  if (device !== undefined && device !== null && (typeof device !== 'string' || !device.trim())) throw new RpError('INVALID_ARGUMENT', 'device must be a non-empty string');
  const opening = text('opening', CALL_OPENING_MAX_CHARS);
  const note = text('note', CALL_NOTE_MAX_CHARS);
  return {
    maxMinutes,
    ...(opening ? { opening } : {}),
    ...(note ? { note } : {}),
    ...(typeof device === 'string' && device.trim() !== 'auto' ? { device: device.trim() } : {}),
  };
}

// ---- where the user starts and stops talking ---------------------------------------------------

const FRAME_MS = 20;
/** Quietest frame (RMS, full scale 1) that may count as speech, whatever the room. */
const MIN_SPEECH_RMS = 0.012;
/** Speech is this many times louder than the room's own noise. */
const NOISE_FACTOR = 3;
/** Voiced frames in a row that start an utterance (100 ms). */
const START_FRAMES = 5;
/** Audio kept from before the start, so the first syllable is not cut (300 ms). */
const PRE_ROLL_FRAMES = 15;
/** Silence that ends an utterance. */
export const END_SILENCE_MS = 700;
/** An utterance shorter than this (a cough, a click) is dropped. */
const MIN_UTTERANCE_MS = 250;
/** An utterance is cut here even without a pause. */
export const MAX_UTTERANCE_MS = 30_000;

export type DetectorEvent = { kind: 'start' } | { kind: 'end'; pcm: Int16Array };

/**
 * Finds utterances in a stream of 16-bit mono samples by loudness: a frame is voiced when it is
 * well above both a fixed floor and the room's noise (tracked while nobody speaks). Pure, so the
 * call loop can be tested with made-up audio.
 */
export class UtteranceDetector {
  private readonly frame: number;
  private carry: Int16Array = new Int16Array(0);
  private noise = MIN_SPEECH_RMS / NOISE_FACTOR;
  private run = 0;
  private silence = 0;
  private speaking = false;
  private recent: Int16Array[] = [];
  private utterance: Int16Array[] = [];
  private utteranceFrames = 0;

  constructor(readonly sampleRate: number) {
    this.frame = Math.max(1, Math.round((sampleRate * FRAME_MS) / 1000));
  }

  /** Whether the user is speaking now (between a `start` and its `end`). */
  get inSpeech(): boolean {
    return this.speaking;
  }

  push(samples: Int16Array): DetectorEvent[] {
    const out: DetectorEvent[] = [];
    let all = samples;
    if (this.carry.length > 0) {
      all = new Int16Array(this.carry.length + samples.length);
      all.set(this.carry, 0);
      all.set(samples, this.carry.length);
    }
    let at = 0;
    for (; at + this.frame <= all.length; at += this.frame) this.step(all.slice(at, at + this.frame), out);
    this.carry = all.slice(at);
    return out;
  }

  private step(frame: Int16Array, out: DetectorEvent[]): void {
    let sum = 0;
    for (const s of frame) sum += (s / 32768) ** 2;
    const rms = Math.sqrt(sum / frame.length);
    const voiced = rms >= Math.max(MIN_SPEECH_RMS, this.noise * NOISE_FACTOR);
    if (!this.speaking) {
      if (!voiced) this.noise = this.noise * 0.95 + rms * 0.05;
      this.recent.push(frame);
      if (this.recent.length > PRE_ROLL_FRAMES) this.recent.shift();
      this.run = voiced ? this.run + 1 : 0;
      if (this.run >= START_FRAMES) {
        this.speaking = true;
        this.silence = 0;
        this.utterance = this.recent;
        this.utteranceFrames = this.recent.length;
        this.recent = [];
        out.push({ kind: 'start' });
      }
      return;
    }
    this.utterance.push(frame);
    this.utteranceFrames++;
    this.silence = voiced ? 0 : this.silence + 1;
    const ended = this.silence * FRAME_MS >= END_SILENCE_MS;
    if (ended || this.utteranceFrames * FRAME_MS >= MAX_UTTERANCE_MS) {
      const frames = this.utterance;
      this.speaking = false;
      this.run = 0;
      this.utterance = [];
      this.utteranceFrames = 0;
      const voicedMs = (frames.length - this.silence) * FRAME_MS;
      if (voicedMs < MIN_UTTERANCE_MS) return;
      const pcm = new Int16Array(frames.reduce((n, f) => n + f.length, 0));
      let o = 0;
      for (const f of frames) {
        pcm.set(f, o);
        o += f.length;
      }
      out.push({ kind: 'end', pcm });
    }
  }
}

/** A 16-bit mono PCM WAV. */
export function pcmWav(pcm: Int16Array, sampleRate: number): Buffer {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVEfmt ', 8, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

// ---- the call ---------------------------------------------------------------------------------

export interface VoiceCallDeps {
  gateway(): Pick<ClientGateway, 'call'> | undefined;
  presence: Pick<ServerPresenceProvider, 'pick' | 'status'>;
  /** The speech engine; absent or unavailable: `call` fails with `no-speech`. */
  speech?: Pick<SpeechService, 'available' | 'transcribe'>;
  /** Throws CAPABILITY_FAILED, saying what is missing, when the character has no voice to call with. */
  checkVoice(characterRef: string, sessionId: string): void;
  /** One of the character's lines as audio, made like `sdk.voice.speak` (with the voice director). */
  synthesize(text: string, call: { characterRef: string; sessionId: string }): Promise<{ wav: Buffer; durationMs: number }>;
  /**
   * What the user said becomes a user message of the session and runs a turn of the character's
   * model with `note` as its turn note; resolves with what the character said (plain text, may be
   * empty). `signal` cancels the turn.
   */
  turn(sessionId: string, text: string, opts: { note?: string; signal: AbortSignal }): Promise<string>;
  /** Keeps a line the character said on the call (the opening) in the conversation. */
  said(sessionId: string, text: string): Promise<void>;
  /** The character's name and picture (a data: URL), for the incoming call. */
  character(characterRef: string): { name: string; picture?: string };
  /** Where utterances are written while they are transcribed (deleted right after). */
  tmpDir: string;
  emit(event: HostEvent): void;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
}

type Phase = 'ringing' | 'listening' | 'thinking' | 'speaking' | 'ended';

interface Call {
  id: string;
  characterRef: string;
  sessionId: string;
  device: StatusDevice;
  opts: CallOptions;
  phase: Phase;
  transcript: CallLine[];
  answeredAt?: number;
  /** Ends the ring early (Stop, endCall). */
  ring: AbortController;
  /** The reply being written or played, cancelled when the user talks over it. */
  reply?: AbortController;
  speakingTimer?: { cancel(): void };
  limitTimer?: { cancel(): void };
  /** Utterances are transcribed and answered one after the other. */
  queue: Promise<void>;
}

/** Runs the host's one voice call. */
export class VoiceCallService {
  private current: Call | undefined;

  constructor(private readonly deps: VoiceCallDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private timer(fn: () => void, ms: number): { cancel(): void } {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    t.unref?.();
    return { cancel: () => clearTimeout(t) };
  }

  /** The call in progress, if any (status, tests). */
  active(): { callId: string; characterRef: string; phase: Phase; device: string } | undefined {
    const c = this.current;
    return c ? { callId: c.id, characterRef: c.characterRef, phase: c.phase, device: c.device.id } : undefined;
  }

  /**
   * `sdk.voice.call(opts)`: checks that a call can be placed, then rings in the background and
   * returns at once. What happens next comes as `voice-call-answered`, `voice-call-declined` and `voice-call-ended`.
   */
  start(opts: CallOptions, characterRef: string, sessionId: string): { callId: string; device: string } {
    if (!this.deps.speech?.available) {
      throw new RpError('CAPABILITY_FAILED', "sdk.voice.call needs the server's speech engine, and it is not installed (pnpm build:speech, or set RP_SPEECH_BIN)", { reason: 'no-speech' });
    }
    if (this.current) {
      throw new RpError('CAPABILITY_FAILED', `There is a call in progress already${this.current.characterRef === characterRef ? ' (yours)' : ''}; one call at a time`, { reason: 'busy' });
    }
    this.deps.checkVoice(characterRef, sessionId);
    if (this.deps.presence.status({ characterRef, sessionId }).user.driving) {
      throw new RpError('CAPABILITY_FAILED', 'The user is driving; no calls while driving', { reason: 'driving' });
    }
    let device: StatusDevice;
    try {
      device = this.deps.presence.pick(VOICE_CALL_ABILITY, opts.device, { characterRef, sessionId });
    } catch (err) {
      const devices = (err as { details?: { devices?: Array<{ why?: string }> } }).details?.devices;
      if (devices?.some((d) => d.why === 'driving')) throw new RpError('CAPABILITY_FAILED', 'The user is driving; no calls while driving', { reason: 'driving' });
      throw err;
    }
    const call: Call = {
      id: randomUUID(),
      characterRef,
      sessionId,
      device,
      opts,
      phase: 'ringing',
      transcript: [],
      ring: new AbortController(),
      queue: Promise.resolve(),
    };
    this.current = call;
    void this.run(call).catch((err: unknown) => {
      this.deps.logger.warn(`[call] ${call.id} failed: ${(err as Error).message}`);
      this.finish(call, 'lost');
    });
    return { callId: call.id, device: device.id };
  }

  /** `sdk.voice.endCall(callId)`: the character hangs up. False when that call is not in progress or not theirs. */
  end(characterRef: string, callId: string): boolean {
    const c = this.current;
    if (!c || c.id !== callId || c.characterRef !== characterRef) return false;
    this.stopCall(c, 'ended');
    return true;
  }

  /** The user's Stop, or shutdown: ends the call, ringing or answered. */
  stopAll(reason: 'stopped' | 'shutdown' = 'stopped'): void {
    const c = this.current;
    if (c) this.stopCall(c, reason);
  }

  private stopCall(c: Call, reason: CallEndReason): void {
    if (c.phase === 'ringing') {
      c.ring.abort();
      return;
    }
    this.finish(c, reason);
  }

  private payload(c: Call, body: Record<string, Json>): Record<string, unknown> {
    if (c.device.kind === 'phone') return { ...body, characterRef: c.characterRef };
    const [packId, characterId] = c.characterRef.split('/');
    return { args: [body], context: { packId, characterId, sessionId: c.sessionId, trigger: { kind: 'sandbox', runId: `voice-call:${c.id}` } } };
  }

  private send(c: Call, method: string, body: Record<string, Json>, timeoutMs: number): Promise<unknown> {
    const gw = this.deps.gateway();
    if (!gw) return Promise.reject(new RpError('CAPABILITY_FAILED', 'The server gateway is not running', { reason: 'no-device' }));
    return gw.call(c.device.id, VOICE_CALL_ABILITY, method, this.payload(c, { callId: c.id, ...body }), timeoutMs);
  }

  private emit(name: 'voice-call-answered' | 'voice-call-declined' | 'voice-call-ended', c: Call, data: Record<string, unknown>): void {
    this.deps.emit({ name, data: { characterRef: c.characterRef, callId: c.id, device: c.device.id, ...data } as unknown as Json, at: new Date(this.now()).toISOString() });
  }

  private async run(c: Call): Promise<void> {
    const answered = await this.ring(c);
    if (answered !== true) {
      if (this.current === c) this.current = undefined;
      c.phase = 'ended';
      // Dismiss the incoming call on the device (it may still be ringing).
      void this.send(c, 'end', { reason: answered }, 10_000).catch(() => undefined);
      this.emit('voice-call-declined', c, { reason: answered });
      return;
    }
    c.answeredAt = this.now();
    c.phase = 'listening';
    this.emit('voice-call-answered', c, {});
    c.limitTimer = this.timer(() => this.finish(c, 'time-limit'), c.opts.maxMinutes * 60_000);
    if (c.opts.opening) {
      const opening = c.opts.opening;
      c.queue = c.queue.then(async () => {
        await this.deps.said(c.sessionId, opening).catch((err: unknown) => this.deps.logger.warn('[call] could not keep the opening in the conversation', err));
        await this.speak(c, opening, new AbortController());
      });
    }
    await this.listen(c);
  }

  /** Rings the device: true once answered, else why not. */
  private async ring(c: Call): Promise<true | CallDeclineReason> {
    const who = this.deps.character(c.characterRef);
    const ringing = this.send(
      c,
      'ring',
      { characterRef: c.characterRef, name: who.name, ...(who.picture ? { picture: who.picture } : {}), timeoutMs: CALL_RING_MS },
      CALL_RING_MS + RING_SLACK_MS,
    );
    let timer: { cancel(): void } | undefined;
    const outcome = await Promise.race<true | CallDeclineReason>([
      ringing.then(
        (v) => ((v as { answered?: unknown } | null)?.answered === true ? true : 'declined'),
        (err: unknown) => ((err as { details?: { reason?: unknown } }).details?.reason === 'timeout' ? 'unanswered' : 'unreachable'),
      ),
      new Promise<CallDeclineReason>((resolve) => {
        timer = this.timer(() => resolve('unanswered'), CALL_RING_MS);
        c.ring.signal.addEventListener('abort', () => resolve('stopped'), { once: true });
      }),
    ]);
    timer?.cancel();
    if (outcome === 'unreachable') this.deps.logger.info(`[call] ${c.id}: ${c.device.id} could not ring`);
    if (c.ring.signal.aborted) {
      // Stop or endCall while it rang: an answer that raced in does not count.
      return 'stopped';
    }
    return outcome;
  }

  /** Pulls the microphone, back to back, until the call ends. */
  private async listen(c: Call): Promise<void> {
    let detector: UtteranceDetector | undefined;
    let failures = 0;
    let pulls = 0;
    while (!over(c)) {
      let answer: { pcm?: unknown; sampleRate?: unknown; hungUp?: unknown } | null;
      try {
        answer = (await this.send(c, 'listen', { ms: CALL_LISTEN_MS }, LISTEN_TIMEOUT_MS)) as typeof answer;
        failures = 0;
      } catch (err) {
        if (over(c)) return;
        failures++;
        this.deps.logger.info(`[call] ${c.id}: listen failed (${(err as Error).message})`);
        if (failures >= LISTEN_FAILURES_END) {
          this.finish(c, 'lost');
          return;
        }
        continue;
      }
      if (over(c)) return;
      if (answer?.hungUp === true) {
        this.finish(c, (answer as { reason?: unknown }).reason === 'driving' ? 'driving' : 'hung-up');
        return;
      }
      // The user started driving: the call ends (the phone's own guard says so too).
      if (++pulls % DRIVING_CHECK_EVERY === 0 && this.driving(c)) {
        this.finish(c, 'driving');
        return;
      }
      const rate = typeof answer?.sampleRate === 'number' && Number.isInteger(answer.sampleRate) && answer.sampleRate >= 8000 && answer.sampleRate <= 48_000 ? answer.sampleRate : undefined;
      const bytes = typeof answer?.pcm === 'string' ? Buffer.from(answer.pcm, 'base64') : undefined;
      if (!rate || !bytes || bytes.length < 2) {
        // A device with nothing to send yet: do not spin.
        await new Promise<void>((resolve) => this.timer(resolve, EMPTY_LISTEN_PAUSE_MS));
        continue;
      }
      if (bytes.length > MAX_LISTEN_BYTES) {
        this.deps.logger.warn(`[call] ${c.id}: the device sent too much audio at once; dropped`);
        continue;
      }
      if (!detector || detector.sampleRate !== rate) detector = new UtteranceDetector(rate);
      const aligned = new Int16Array(Math.floor(bytes.length / 2));
      for (let i = 0; i < aligned.length; i++) aligned[i] = bytes.readInt16LE(i * 2);
      for (const ev of detector.push(aligned)) {
        if (ev.kind === 'start') this.bargeIn(c);
        else this.heard(c, ev.pcm, rate);
      }
    }
  }

  /** Whether presence says the user is driving now. */
  private driving(c: Call): boolean {
    try {
      return this.deps.presence.status({ characterRef: c.characterRef, sessionId: c.sessionId }).user.driving;
    } catch {
      return false;
    }
  }

  /** The user started talking: a reply in the making or playing is dropped. */
  private bargeIn(c: Call): void {
    if (c.phase !== 'thinking' && c.phase !== 'speaking') return;
    const wasSpeaking = c.phase === 'speaking';
    c.reply?.abort();
    c.reply = undefined;
    c.speakingTimer?.cancel();
    c.speakingTimer = undefined;
    c.phase = 'listening';
    if (wasSpeaking) void this.send(c, 'stop', {}, 10_000).catch(() => undefined);
  }

  /** An utterance ended: transcribe it (the audio is deleted at once), then answer it. */
  private heard(c: Call, pcm: Int16Array, sampleRate: number): void {
    c.queue = c.queue.then(async () => {
      if (over(c)) return;
      const text = await this.transcribe(c, pcm, sampleRate);
      if (!text || over(c)) return;
      c.transcript.push({ who: 'user', text, at: new Date(this.now()).toISOString() });
      const reply = new AbortController();
      c.reply?.abort();
      c.reply = reply;
      c.phase = 'thinking';
      let said: string;
      try {
        said = await this.deps.turn(c.sessionId, text, { ...(c.opts.note ? { note: c.opts.note } : {}), signal: reply.signal });
      } catch (err) {
        if (!reply.signal.aborted) this.deps.logger.warn(`[call] ${c.id}: the reply failed`, err);
        if (c.reply === reply) {
          c.reply = undefined;
          if (c.phase === 'thinking') c.phase = 'listening';
        }
        return;
      }
      if (reply.signal.aborted || over(c)) return;
      await this.speak(c, said, reply);
    });
  }

  private async transcribe(c: Call, pcm: Int16Array, sampleRate: number): Promise<string> {
    await fs.promises.mkdir(this.deps.tmpDir, { recursive: true });
    const file = path.join(this.deps.tmpDir, `call-${randomUUID()}.wav`);
    try {
      await fs.promises.writeFile(file, pcmWav(pcm, sampleRate));
      return (await this.deps.speech!.transcribe(file)).text.trim();
    } catch (err) {
      this.deps.logger.warn(`[call] ${c.id}: could not transcribe what was said`, err);
      return '';
    } finally {
      await fs.promises.rm(file, { force: true }).catch(() => undefined);
    }
  }

  /** Says one of the character's lines on the call, unless `reply` is cancelled first. */
  private async speak(c: Call, text: string, reply: AbortController): Promise<void> {
    const line = spokenText(text);
    if (!line) {
      if (c.reply === reply) c.reply = undefined;
      if (c.phase === 'thinking') c.phase = 'listening';
      return;
    }
    c.reply = reply;
    c.phase = 'thinking';
    let audio: { wav: Buffer; durationMs: number };
    try {
      audio = await this.deps.synthesize(line, { characterRef: c.characterRef, sessionId: c.sessionId });
    } catch (err) {
      this.deps.logger.warn(`[call] ${c.id}: could not speak the reply`, err);
      if (c.reply === reply) {
        c.reply = undefined;
        c.phase = 'listening';
      }
      return;
    }
    if (reply.signal.aborted || over(c)) return;
    c.transcript.push({ who: 'character', text: line, at: new Date(this.now()).toISOString() });
    c.phase = 'speaking';
    c.speakingTimer = this.timer(() => {
      if (c.reply !== reply || c.phase !== 'speaking') return;
      c.reply = undefined;
      c.speakingTimer = undefined;
      c.phase = 'listening';
    }, audio.durationMs + 300);
    await this.send(c, 'play', { wav: audio.wav.toString('base64'), durationMs: audio.durationMs }, 30_000).catch((err: unknown) =>
      this.deps.logger.info(`[call] ${c.id}: the device did not play the reply (${(err as Error).message})`),
    );
  }

  /** Ends an answered call: tells the device, then the character. */
  private finish(c: Call, reason: CallEndReason): void {
    if (over(c)) return;
    c.phase = 'ended';
    if (this.current === c) this.current = undefined;
    c.reply?.abort();
    c.speakingTimer?.cancel();
    c.limitTimer?.cancel();
    if (reason !== 'hung-up') void this.send(c, 'end', { reason }, 10_000).catch(() => undefined);
    const seconds = c.answeredAt !== undefined ? Math.max(0, Math.round((this.now() - c.answeredAt) / 1000)) : 0;
    this.emit('voice-call-ended', c, { seconds, transcript: c.transcript, reason });
  }
}

/** The reply as it is said: emotes and markup dropped, at most REPLY_MAX_CHARS (cut at a sentence). */
export function spokenText(reply: string): string {
  let s = reply
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[_~`#>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > REPLY_MAX_CHARS) {
    const cut = s.slice(0, REPLY_MAX_CHARS);
    const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    s = end > REPLY_MAX_CHARS / 2 ? cut.slice(0, end + 1) : cut;
  }
  return s;
}

/** Whether the call is over (a function, so TypeScript does not narrow the phase across awaits). */
function over(c: { phase: string }): boolean {
  return c.phase === 'ended';
}
