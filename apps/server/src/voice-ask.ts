/**
 * Voice recordings the user makes for a character (`sdk.voice.ask`), the sound sibling of
 * `sdk.camera.ask` (camera.ts), sharing its bookkeeping (asks.ts) but not its requests: each has
 * its own file (`voice-asks.json`), limits, `pending()` and events.
 *
 * - **Phone** (`voice-ask` from the companion's `record` ability): `record.take` opens the app's
 *   recording screen (a notification first when the app is in the background). The m4a comes back
 *   as an upload signed like a photo, is checked against that proof and moved into the
 *   character's home under `companion/`. A cancel declines; offline or no answer keeps it open
 *   for when the phone is back, until it expires.
 * - **Desktop** (`voice-ask` from the desktop's `recorder` module, only while the user is at it):
 *   a notification with "Record" / "Not now". "Record" opens the desktop's recording window
 *   (`recorder.record`); the desktop saves the wav in the character's home and answers its path.
 *
 * Once saved, the clip is transcribed by the server's speech engine and `voice-recorded` goes to
 * the asking character only, with the text (empty plus `transcribeError` when nothing could
 * transcribe it). `voice-declined` and `voice-expired` likewise.
 *
 * `sdk.voice.record` is the same ask, waited on: it resolves with the recording (as in
 * `voice-recorded`), or `{ declined }` / `{ expired }` (after `timeoutMs`); the event goes out as well.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { assetKindFor } from '@rp/pack';
import type { ActionContext, HostEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { ASK_REASON_MAX, AskBook, AskWaiters, awaitedAskOpts, checkPhoneUpload, deviceOf, expiryOf, moveFile, optsOf, str, type OpenAsk } from './asks.js';
import type { ClientGateway } from './gateway.js';
import { COMPANION_MEDIA_DIR, mediaName } from './phone-media.js';
import type { ServerPresenceProvider } from './presence.js';
import type { SpeechService } from './speech.js';

export const VOICE_ASK_ABILITY = 'voice-ask';
export const VOICE_ASK_DEFAULT_SECONDS = 30;
export const VOICE_ASK_MAX_SECONDS = 120;
/** Action ids of the desktop notification an ask shows. */
const RECORD = 'voice-record:';
const DECLINE = 'voice-decline:';
/** The shortest a desktop's recording window is waited on. */
const DESKTOP_RECORD_MIN_WAIT_MS = 10 * 60_000;

/** What a recording may be, by mime type. */
const RECORDING_EXTENSIONS: Record<string, string> = {
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

export interface VoiceAsk extends OpenAsk {
  maxSeconds: number;
}

/** What `sdk.voice.record` resolves to. */
export type VoiceRecordResult =
  | { asset: Json; text: string; durationMs: number; device: string; language?: string; transcribeError?: string; capture?: Record<string, unknown>; recordedAt: string }
  | { declined: true }
  | { expired: true };

export interface VoiceAskDeps {
  dir: string;
  gateway(): ClientGateway | undefined;
  presence: ServerPresenceProvider;
  homeDir(characterRef: string): string;
  emit(event: HostEvent): void;
  /** The speech engine, for the transcript; absent or unavailable: `text: ''` and `transcribeError`. */
  speech?: Pick<SpeechService, 'available' | 'transcribe'>;
  /** The character's display name, for the desktop's recording window. */
  characterName?(characterRef: string): string;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  now?: () => number;
}

/** A saved recording, before it is transcribed. */
interface Recording {
  asset: Json;
  file: string;
  durationMs?: number;
  device: string;
  capture?: Record<string, unknown>;
  recordedAt: string;
}

function cancelledReason(err: unknown): boolean {
  return (err as { details?: { reason?: unknown } } | null)?.details?.reason === 'cancelled';
}

export class VoiceAskService {
  private readonly asks: AskBook<VoiceAsk>;
  /** Requests with a `record.take` or a desktop notification in flight. */
  private readonly delivering = new Set<string>();
  /** Desktop requests whose recording window is open. */
  private readonly recording = new Set<string>();
  /** `sdk.voice.record` calls waiting on their ask. */
  private readonly waiters = new AskWaiters<VoiceRecordResult>();
  private readonly now: () => number;

  constructor(private readonly deps: VoiceAskDeps) {
    this.now = deps.now ?? Date.now;
    this.asks = new AskBook<VoiceAsk>(deps.dir, 'voice-asks.json', this.now, (a) => this.emit('voice-expired', a, {}));
  }

  private emit(name: 'voice-recorded' | 'voice-declined' | 'voice-expired', a: VoiceAsk, data: Record<string, unknown>): void {
    this.deps.emit({ name, data: { characterRef: a.characterRef, id: a.id, requestId: a.requestId, ...data } as unknown as Json, at: new Date(this.now()).toISOString() });
    if (name === 'voice-declined') this.waiters.settle(a.requestId, { declined: true });
    else if (name === 'voice-expired') this.waiters.settle(a.requestId, { expired: true });
    else this.waiters.settle(a.requestId, data as unknown as VoiceRecordResult);
  }

  /** Open requests of a character, oldest first. */
  pending(characterRef: string): VoiceAsk[] {
    return this.asks.pending(characterRef);
  }

  /** `sdk.voice.ask`: keeps the request and returns at once; delivery runs on its own. */
  ask(characterRef: string, sessionId: string, raw: unknown): { requestId: string; device: string; online: boolean } {
    const o = optsOf(raw);
    const id = str(o.id, 'id', 100, true)!;
    const reason = str(o.reason, 'reason', ASK_REASON_MAX, true)!;
    let maxSeconds = VOICE_ASK_DEFAULT_SECONDS;
    if (o.maxSeconds !== undefined) {
      const n = o.maxSeconds;
      if (typeof n !== 'number' || !Number.isFinite(n) || Math.round(n) < 1 || Math.round(n) > VOICE_ASK_MAX_SECONDS) {
        throw new RpError('INVALID_ARGUMENT', `maxSeconds must be 1..${VOICE_ASK_MAX_SECONDS}`);
      }
      maxSeconds = Math.round(n);
    }
    const expiresInMs = expiryOf(o.expiresInMs);
    const device = deviceOf(o.device);
    this.asks.checkRoom(characterRef, id, 'voice');
    const target = this.deps.presence.pick(VOICE_ASK_ABILITY, device, { characterRef, sessionId });
    const now = this.now();
    const a: VoiceAsk = {
      requestId: randomUUID(),
      id,
      characterRef,
      sessionId,
      reason,
      maxSeconds,
      device,
      target: target.id,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + expiresInMs).toISOString(),
    };
    this.asks.add(a);
    void this.deliver(a.requestId);
    return { requestId: a.requestId, device: target.id, online: target.online };
  }

  /** `sdk.voice.cancel(id)`: withdraws an open request. False when there is none. */
  cancel(characterRef: string, id: string): boolean {
    const a = this.asks.all().find((x) => x.characterRef === characterRef && x.id === id);
    if (!a || !this.asks.cancel(characterRef, id)) return false;
    this.waiters.settle(a.requestId, { expired: true });
    return true;
  }

  /**
   * `sdk.voice.record`: an ask (see `ask`) whose answer is waited on. It expires after `timeoutMs`
   * (default 5 minutes, at most 9). The usual `voice-*` event still goes out as well, under an id
   * of its own (`record:…`).
   */
  record(characterRef: string, sessionId: string, raw: unknown, context: ActionContext): Promise<VoiceRecordResult> {
    const { requestId } = this.ask(characterRef, sessionId, awaitedAskOpts(raw, context, 'record'));
    return this.waiters.wait(requestId);
  }

  /** A device came online or the user came back to it: deliver what waits for it. */
  deviceReady(deviceId: string): void {
    for (const a of this.asks.all()) if (a.target === deviceId) void this.deliver(a.requestId);
  }

  private async deliver(requestId: string): Promise<void> {
    const a = this.asks.get(requestId);
    const gw = this.deps.gateway();
    if (!a || !gw || this.delivering.has(requestId)) return;
    const device = gw.deviceList().find((d) => d.id === a.target);
    if (!device?.online || (device.kind === 'desktop' && a.shown)) return;
    this.delivering.add(requestId);
    try {
      if (device.kind === 'phone') await this.deliverToPhone(gw, a);
      else await this.deliverToDesktop(gw, a);
    } finally {
      this.delivering.delete(requestId);
    }
  }

  private context(a: VoiceAsk): Record<string, unknown> {
    const [packId, characterId] = a.characterRef.split('/');
    return { packId, characterId, sessionId: a.sessionId, trigger: { kind: 'sandbox', runId: `voice-ask:${a.requestId}` } };
  }

  private async deliverToPhone(gw: ClientGateway, a: VoiceAsk): Promise<void> {
    const remaining = Date.parse(a.expiresAt) - this.now();
    if (remaining <= 0) return;
    let rec: Recording;
    try {
      rec = await this.phoneRecording(gw, a, remaining);
    } catch (err) {
      if (cancelledReason(err)) {
        if (this.asks.take(a.requestId)) this.emit('voice-declined', a, { device: a.target });
        return;
      }
      // Offline, unanswered, a timeout, a failed check: it stays open and goes out again when the phone is back.
      const reason = (err as { details?: { reason?: unknown } }).details?.reason;
      this.deps.logger.info(`[voice] ask ${a.requestId} to ${a.target} not answered yet (${String(reason ?? (err as Error).message)})`);
      return;
    }
    if (!this.asks.take(a.requestId)) {
      // Cancelled or expired meanwhile: the recording is not wanted.
      await fs.promises.rm(rec.file, { force: true }).catch(() => undefined);
      return;
    }
    await this.recorded(a, rec);
  }

  /** `record.take` on the phone, checked against its signed proof and saved under `companion/`. */
  private async phoneRecording(gw: ClientGateway, a: VoiceAsk, remaining: number): Promise<Recording> {
    const startedAt = this.now();
    const value = (await gw.call(
      a.target,
      'record',
      'take',
      { reason: a.reason, maxSeconds: a.maxSeconds, characterRef: a.characterRef, waitMs: remaining },
      remaining + 60_000,
    )) as { upload?: unknown; proof?: unknown; durationMs?: unknown } | null;
    const fail = (why: string): never => {
      this.deps.logger.warn(`[voice] refused a recording: ${why}`);
      throw new RpError('CAPABILITY_FAILED', `The recording could not be verified: ${why}`, { reason: 'unverified' });
    };
    const now = this.now();
    const { upload, proof, client, discard } = await checkPhoneUpload(gw, a.target, value, { purpose: 'voice', startedAt, now, fail });
    const ext = RECORDING_EXTENSIONS[upload.mime];
    if (!ext) {
      await discard();
      return fail(`unsupported type ${upload.mime}`);
    }
    const relative = mediaName(ext, now, upload.id);
    const file = path.join(this.deps.homeDir(a.characterRef), ...relative.split('/'));
    await moveFile(upload.filePath, file);
    const d = value?.durationMs;
    const durationMs = typeof d === 'number' && Number.isFinite(d) && d >= 0 ? Math.round(d) : undefined;
    const takenAt = new Date(proof.takenAt).toISOString();
    const location = proof.location;
    return {
      asset: { source: 'home', path: relative, kind: assetKindFor(relative), mime: upload.mime, bytes: upload.size, tags: ['companion'] } as unknown as Json,
      file,
      ...(durationMs !== undefined ? { durationMs } : {}),
      device: a.target,
      capture: {
        takenAt,
        ...(location ? { location: { lat: location.lat, lon: location.lon, ...(location.accuracy !== undefined ? { accuracyM: location.accuracy } : {}) } } : {}),
        device: client.name,
        verified: true,
      },
      recordedAt: takenAt,
    };
  }

  private async deliverToDesktop(gw: ClientGateway, a: VoiceAsk): Promise<void> {
    a.shown = true;
    this.asks.save();
    const characterId = a.characterRef.split('/')[1];
    await gw
      .call(a.target, 'ui', 'notify', {
        args: [characterId ?? 'rpchat', `Asks for a voice recording: ${a.reason}`, { actions: [{ id: `${RECORD}${a.requestId}`, label: 'Record' }, { id: `${DECLINE}${a.requestId}`, label: 'Not now' }] }],
        context: this.context(a),
      })
      .catch((err: unknown) => this.deps.logger.info(`[voice] could not show the ask on ${a.target}: ${(err as Error).message}`));
  }

  /**
   * A `notify-action` for one of the desktop asks: "Record" opens that desktop's recording window,
   * "Not now" declines. True when it was one of ours.
   */
  async onNotifyAction(actionId: string): Promise<boolean> {
    const record = actionId.startsWith(RECORD);
    if (!record && !actionId.startsWith(DECLINE)) return false;
    const requestId = actionId.slice(record ? RECORD.length : DECLINE.length);
    const a = this.asks.get(requestId);
    if (!a) return true;
    if (!record) {
      if (this.asks.take(requestId)) this.emit('voice-declined', a, { device: a.target });
      return true;
    }
    const gw = this.deps.gateway();
    if (!gw || this.recording.has(requestId)) return true;
    this.recording.add(requestId);
    try {
      const who = this.deps.characterName?.(a.characterRef);
      // The window stays open while the user records and listens back: wait until the ask expires (10 minutes at least).
      const waitMs = Math.max(Date.parse(a.expiresAt) - this.now(), DESKTOP_RECORD_MIN_WAIT_MS) + 60_000;
      const answer = (await gw.call(
        a.target,
        'recorder',
        'record',
        { args: [{ reason: a.reason, maxSeconds: a.maxSeconds, ...(who ? { who } : {}) }], context: this.context(a) },
        waitMs,
      )) as Record<string, unknown> | null;
      if (answer && answer.cancelled === true) {
        if (this.asks.take(requestId)) this.emit('voice-declined', a, { device: a.target });
        return true;
      }
      const rec = this.desktopRecording(a, answer);
      if (!this.asks.take(requestId)) return true;
      await this.recorded(a, rec);
    } catch (err) {
      if (cancelledReason(err)) {
        if (this.asks.take(requestId)) this.emit('voice-declined', a, { device: a.target });
      } else {
        this.deps.logger.warn(`[voice] the recording for ask ${requestId} failed: ${(err as Error).message}`);
      }
    } finally {
      this.recording.delete(requestId);
    }
    return true;
  }

  /** The desktop's answer: a wav it saved in the character's home, under `companion/`. */
  private desktopRecording(a: VoiceAsk, answer: Record<string, unknown> | null): Recording {
    const rel = answer && answer.source === 'home' && typeof answer.path === 'string' ? answer.path.replace(/\\/g, '/') : undefined;
    if (!rel || !rel.startsWith(`${COMPANION_MEDIA_DIR}/`) || rel.split('/').includes('..')) {
      throw new RpError('CAPABILITY_FAILED', 'the desktop answered no recording in the character home');
    }
    const home = this.deps.homeDir(a.characterRef);
    const file = path.join(home, ...rel.split('/'));
    if (!file.startsWith(path.resolve(home) + path.sep) || !fs.existsSync(file)) {
      throw new RpError('CAPABILITY_FAILED', `the desktop's recording ${rel} is not in the character home`);
    }
    const d = answer!.durationMs;
    const durationMs = typeof d === 'number' && Number.isFinite(d) && d >= 0 ? Math.round(d) : undefined;
    const mime = typeof answer!.mime === 'string' ? answer!.mime : 'audio/wav';
    return {
      asset: { source: 'home', path: rel, kind: assetKindFor(rel), mime, bytes: fs.statSync(file).size } as unknown as Json,
      file,
      ...(durationMs !== undefined ? { durationMs } : {}),
      device: a.target,
      recordedAt: new Date(this.now()).toISOString(),
    };
  }

  /** Transcribes a saved recording and tells the asking character. */
  private async recorded(a: VoiceAsk, rec: Recording): Promise<void> {
    let text = '';
    let language: string | undefined;
    let transcribeError: string | undefined;
    let durationMs = rec.durationMs;
    const speech = this.deps.speech;
    if (!speech?.available) {
      transcribeError = 'the server has no speech engine';
    } else {
      try {
        const t = await speech.transcribe(rec.file);
        text = t.text.trim();
        if (t.language) language = t.language;
        if (durationMs === undefined && t.durationMs > 0) durationMs = Math.round(t.durationMs);
      } catch (err) {
        transcribeError = (err as Error).message || 'the transcription failed';
        this.deps.logger.warn(`[voice] could not transcribe ${rec.file}`, err);
      }
    }
    this.emit('voice-recorded', a, {
      asset: rec.asset,
      durationMs: durationMs ?? 0,
      device: rec.device,
      text,
      ...(language ? { language } : {}),
      ...(transcribeError ? { transcribeError } : {}),
      ...(rec.capture ? { capture: rec.capture } : {}),
      recordedAt: rec.recordedAt,
    });
  }
}

/** `sdk.voice.ask` / `record` / `pending` / `cancel`, for `ServerVoiceHandler`. */
export async function invokeVoiceAsk(service: VoiceAskService, method: 'ask' | 'record' | 'pending' | 'cancel', args: Json[], context: ActionContext): Promise<Json> {
  const ref = `${context.packId}/${context.characterId}`;
  switch (method) {
    case 'ask':
      return service.ask(ref, context.sessionId, args[0]) as unknown as Json;
    case 'record':
      return (await service.record(ref, context.sessionId, args[0], context)) as unknown as Json;
    case 'pending':
      return service
        .pending(ref)
        .map(({ requestId, id, reason, maxSeconds, device, target, createdAt, expiresAt }) => ({ requestId, id, reason, maxSeconds, device: target, asked: device, createdAt, expiresAt })) as unknown as Json;
    case 'cancel': {
      const id = args[0];
      if (typeof id !== 'string' || !id.trim()) throw new RpError('INVALID_ARGUMENT', 'cancel expects the id given to ask');
      return service.cancel(ref, id.trim());
    }
  }
}
