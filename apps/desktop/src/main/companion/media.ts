/**
 * Media from the phone (docs/spec/companion.md §5.1, §6.2):
 *
 * - **Uploads** (`upload.*` frames) go into an `UploadStore`.
 * - **Trusted captures** (`sdk.phone.capture`): the phone answers `capture.take` with a finished
 *   upload and a signed `CaptureProof`. The desktop checks the hash, the signer (the Ed25519 key the
 *   phone sent in `hello`, pinned at first sight), the device id and the time, then saves the file
 *   under `companion/` in the character's home and remembers the proof in a ledger keyed by hash.
 *   `sdk.vision.meta()` looks a file up there (and checks the signature again).
 * - **Voice messages and photos** (`send.media`) become user messages, like Telegram ones: the
 *   file is saved under `companion/`, the text names it (`[voice: …]` with the transcript,
 *   `[photo: …]`), `via` carries it, and `message-received` is raised.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { assetKindFor, mimeFor } from '@rp/pack';
import { verifyCapture, validateCaptureProof } from '@rp/companion-protocol';
import type { CaptureLocation, CaptureProof, Frame, OutgoingFrame, SendMediaFrame } from '@rp/companion-protocol';
import { RpError } from '@rp/shared';
import type { AssetRef } from '@rp/core';
import type { HostEvent, Json, MessageVia, Session } from '@rp/shared';
import { readJsonFile, writeJsonFile, type PairedDevice } from './store.js';
import { UploadError, UploadStore, hashFile, uploadExtension, type FinishedUpload, type UploadStart } from './uploads.js';

/** The folder in a character's home that phone media is saved in. */
export const COMPANION_MEDIA_DIR = 'companion';
/** How far a capture's `takenAt` may be from the call (clocks drift a little). */
export const CAPTURE_CLOCK_SLACK_MS = 2 * 60_000;
export const CAPTURE_VIDEO_MAX_SECONDS = 60;
/** What a voice message says when it could not be transcribed. */
export const NOT_TRANSCRIBED = '(not transcribed)';

export interface MediaDeps {
  /** `userData/companion`. */
  dir: string;
  /** The character's home folder (`sdk.files`). */
  homeDir(characterRef: string): string;
  /** The user's `sttFile` command over a file; undefined or an error when there is none. */
  transcribe?(file: string): Promise<{ transcript?: string; error?: string }>;
  sessions: { get(id: string): Promise<Session | undefined> };
  send(sessionId: string, text: string, via: MessageVia): Promise<void>;
  emit(event: HostEvent): void;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  now(): number;
}

/** What `sdk.phone.capture` returns. */
export interface PhoneCapture {
  asset: AssetRef;
  kind: 'photo' | 'video';
  takenAt: string;
  location?: { lat: number; lon: number; accuracyM?: number };
  device: string;
  verified: true;
  durationMs?: number;
}

/** What `sdk.vision.meta()` adds for a trusted capture. */
export interface CaptureInfo {
  takenAt: string;
  location: { lat: number; lon: number; accuracyM?: number } | null;
  device: string;
  verified: boolean;
  sha256: string;
}

interface LedgerEntry {
  proof: CaptureProof;
  signingKey: string;
  device: string;
  deviceId: string;
  recordedAt: string;
}

/** Proofs of trusted captures, one file per SHA-256, in `userData/companion/captures/` (out of every pack's reach). */
export class CaptureLedger {
  constructor(private readonly dir: string) {}

  private file(sha256: string): string {
    return path.join(this.dir, `${sha256}.json`);
  }

  record(entry: LedgerEntry): void {
    writeJsonFile(this.file(entry.proof.sha256), entry);
  }

  /** The capture facts of a file, or null when it is not a trusted capture. The signature is checked again. */
  async forFile(file: string): Promise<CaptureInfo | null> {
    const sha256 = await hashFile(file).catch(() => undefined);
    if (!sha256) return null;
    const e = readJsonFile<LedgerEntry>(this.file(sha256));
    if (!e || !validateCaptureProof(e.proof).ok || e.proof.sha256 !== sha256) return null;
    return { takenAt: new Date(e.proof.takenAt).toISOString(), location: locationOut(e.proof.location) ?? null, device: e.device, verified: verifyCapture(e.proof, e.signingKey), sha256 };
  }
}

function locationOut(l: CaptureLocation | undefined): { lat: number; lon: number; accuracyM?: number } | undefined {
  return l ? { lat: l.lat, lon: l.lon, ...(l.accuracy !== undefined ? { accuracyM: l.accuracy } : {}) } : undefined;
}

/** `companion/2026-12-06T12-30-00-123Z-1a2b3c4d.jpg`: sorts by time and never collides. */
export function mediaName(extension: string, now: number, id: string = randomUUID()): string {
  return `${COMPANION_MEDIA_DIR}/${new Date(now).toISOString().replace(/[:.]/g, '-')}-${id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}.${extension}`;
}

/** Why a proof does not hold for this upload and device, or null when it does. */
export function proofProblem(proof: unknown, upload: { sha256: string }, device: { signingKey?: string; helloDeviceId: string }): string | null {
  const check = validateCaptureProof(proof);
  if (!check.ok) return `malformed proof (${check.errors.join('; ')})`;
  const p = check.value;
  if (!device.signingKey) return 'the phone sent no signing key';
  if (p.sha256 !== upload.sha256) return 'the proof is for other bytes';
  if (p.deviceId !== device.helloDeviceId) return 'the proof names another device';
  if (!verifyCapture(p, device.signingKey)) return 'the signature does not verify';
  return null;
}

type Reply = (body: OutgoingFrame) => void;

export class CompanionMedia {
  readonly uploads: UploadStore;
  readonly captures: CaptureLedger;

  constructor(private readonly deps: MediaDeps) {
    this.uploads = new UploadStore(path.join(deps.dir, 'uploads'), deps.now);
    this.captures = new CaptureLedger(path.join(deps.dir, 'captures'));
  }

  /** `upload.start` / `upload.chunk` / `upload.done`: answered with `upload.ack` or `upload.error`. */
  async onUploadFrame(device: PairedDevice, frame: Extract<Frame, { t: 'upload.start' | 'upload.chunk' | 'upload.done' }>, reply: Reply): Promise<void> {
    try {
      const p =
        frame.t === 'upload.start'
          ? await this.uploads.start(device.id, { id: frame.id, mime: frame.mime, size: frame.size, sha256: frame.sha256, purpose: frame.purpose })
          : frame.t === 'upload.chunk'
            ? await this.uploads.chunk(device.id, frame.id, frame.offset, new Uint8Array(Buffer.from(frame.data, 'base64')))
            : await this.uploads.done(device.id, frame.id);
      reply({ t: 'upload.ack', id: frame.id, offset: p.offset, complete: p.complete });
    } catch (err) {
      const e = err instanceof UploadError ? err : new UploadError('INTERNAL', 'the upload could not be stored', 'storage');
      if (!(err instanceof UploadError)) this.deps.logger.warn(`[companion] an upload from ${device.name} failed`, err);
      reply({ t: 'upload.error', id: frame.id, error: { code: e.code, message: e.message, details: { reason: e.reason } } });
    }
  }

  private take(device: PairedDevice, id: string, characterRef: string, purposes: UploadStart['purpose'][]): Promise<(FinishedUpload & { relative: string }) | undefined> {
    const peek = this.uploads.peek(device.id, id);
    if (!peek?.complete || !purposes.includes(peek.purpose)) return Promise.resolve(undefined);
    let relative = '';
    return this.uploads
      .take(device.id, id, (u) => {
        relative = mediaName(uploadExtension(u.purpose, u.mime) ?? 'bin', this.deps.now(), u.id);
        return path.join(this.deps.homeDir(characterRef), ...relative.split('/'));
      })
      .then((u) => (u ? { ...u, relative } : undefined));
  }

  /**
   * The value of a `capture.take` result: checks it, saves the file into the character's home,
   * records the proof. Throws `CAPABILITY_FAILED` (`reason: 'unverified'`) when anything is off.
   */
  async finishCapture(device: PairedDevice, helloDeviceId: string, value: unknown, opts: { characterRef: string; startedAt: number; kind: 'photo' | 'video' }): Promise<PhoneCapture> {
    const v = (value && typeof value === 'object' ? value : {}) as { upload?: unknown; proof?: unknown; durationMs?: unknown };
    const fail = (why: string): never => {
      this.deps.logger.warn(`[companion] refused a capture from ${device.name}: ${why}`);
      throw new RpError('CAPABILITY_FAILED', `The capture from ${device.name} could not be verified: ${why}`, { reason: 'unverified', device: device.id });
    };
    if (typeof v.upload !== 'string') return fail('no upload in the result');
    const peek = this.uploads.peek(device.id, v.upload);
    if (!peek?.complete || peek.purpose !== 'capture') return fail('the upload is missing or unfinished');
    const problem = proofProblem(v.proof, peek, { ...(device.signingKey ? { signingKey: device.signingKey } : {}), helloDeviceId });
    if (problem) {
      await this.uploads.discard(device.id, v.upload);
      return fail(problem);
    }
    const proof = v.proof as CaptureProof;
    const now = this.deps.now();
    if (proof.takenAt < opts.startedAt - CAPTURE_CLOCK_SLACK_MS || proof.takenAt > now + CAPTURE_CLOCK_SLACK_MS) return fail('it was not taken during this call');
    const isVideo = peek.mime.startsWith('video/');
    if (isVideo !== (opts.kind === 'video')) return fail(`asked for a ${opts.kind}, got ${peek.mime}`);
    const saved = await this.take(device, v.upload, opts.characterRef, ['capture']);
    if (!saved) return fail('the upload is gone');
    this.captures.record({ proof, signingKey: device.signingKey!, device: device.name, deviceId: device.id, recordedAt: new Date(now).toISOString() });
    const location = locationOut(proof.location);
    const durationMs = typeof v.durationMs === 'number' && Number.isFinite(v.durationMs) && v.durationMs >= 0 ? Math.round(v.durationMs) : undefined;
    return {
      asset: { source: 'home', path: saved.relative, kind: assetKindFor(saved.relative), mime: saved.mime || mimeFor(saved.relative), bytes: saved.size, tags: [COMPANION_MEDIA_DIR] },
      kind: opts.kind,
      takenAt: new Date(proof.takenAt).toISOString(),
      ...(location ? { location } : {}),
      device: device.name,
      verified: true,
      ...(durationMs !== undefined && isVideo ? { durationMs } : {}),
    };
  }

  /**
   * `send.media`: a voice message or a photo as the user's message. The file is moved at once;
   * transcription and the chat turn run on their own, so the connection keeps going.
   */
  async onSendMedia(device: PairedDevice, helloDeviceId: string, frame: SendMediaFrame): Promise<void> {
    const session = await this.deps.sessions.get(frame.sessionId);
    if (!session) {
      this.deps.logger.info(`[companion] ${device.name} sent media to a session that does not exist (${frame.sessionId})`);
      return;
    }
    const ref = session.characterRef;
    if (frame.kind === 'photo') {
      const peek = this.uploads.peek(device.id, frame.upload);
      if (!peek?.complete || peek.purpose !== 'photo') {
        this.deps.logger.warn(`[companion] ${device.name} sent a photo whose upload is missing (${frame.upload})`);
        return;
      }
      const problem = proofProblem(frame.capture, peek, { ...(device.signingKey ? { signingKey: device.signingKey } : {}), helloDeviceId });
      if (problem) {
        this.deps.logger.warn(`[companion] refused a photo from ${device.name}: ${problem}`);
        await this.uploads.discard(device.id, frame.upload);
        return;
      }
      const saved = await this.take(device, frame.upload, ref, ['photo']);
      if (!saved) return;
      const proof = frame.capture!;
      const now = this.deps.now();
      this.captures.record({ proof, signingKey: device.signingKey!, device: device.name, deviceId: device.id, recordedAt: new Date(now).toISOString() });
      const caption = frame.caption?.trim();
      const location = locationOut(proof.location);
      const text = [`[photo: ${saved.relative}]`, caption].filter(Boolean).join('\n');
      const via: MessageVia = { kind: 'companion', channel: device.name, ref: frame.clientMessageId, photos: [saved.relative] };
      const photo = {
        path: saved.relative,
        mime: saved.mime,
        bytes: saved.size,
        asFile: true,
        ...(caption ? { caption } : {}),
        capture: { takenAt: new Date(proof.takenAt).toISOString(), ...(location ? { location } : {}), device: device.name, verified: true },
      };
      this.deps.emit({ name: 'message-received', data: { characterRef: ref, channel: device.name, kind: 'companion', text, photos: [photo] } as unknown as Json, at: new Date(now).toISOString() });
      void this.deps.send(session.id, text, via).catch((err: unknown) => this.deps.logger.warn(`[companion] the reply to a photo from ${device.name} failed`, err));
      return;
    }
    const saved = await this.take(device, frame.upload, ref, ['voice']);
    if (!saved) {
      this.deps.logger.warn(`[companion] ${device.name} sent a voice message whose upload is missing (${frame.upload})`);
      return;
    }
    void this.deliverVoice(device, session, frame, saved).catch((err: unknown) => this.deps.logger.warn(`[companion] a voice message from ${device.name} failed`, err));
  }

  private async deliverVoice(device: PairedDevice, session: Session, frame: SendMediaFrame, saved: FinishedUpload & { relative: string }): Promise<void> {
    let transcript: string | undefined;
    if (this.deps.transcribe) {
      const r = await this.deps.transcribe(saved.file).catch((err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }) as { transcript?: string; error?: string });
      if (r.transcript?.trim()) transcript = r.transcript.trim();
      else if (r.error) this.deps.logger.info(`[companion] a voice message was not transcribed: ${r.error}`);
    }
    const text = `[voice: ${saved.relative}]\n${transcript ?? NOT_TRANSCRIBED}`;
    const via: MessageVia = { kind: 'companion', channel: device.name, ref: frame.clientMessageId, voice: saved.relative };
    const voice = { path: saved.relative, mime: saved.mime, bytes: saved.size, ...(frame.durationMs !== undefined ? { durationMs: frame.durationMs } : {}), ...(transcript ? { transcript } : {}) };
    this.deps.emit({
      name: 'message-received',
      data: { characterRef: session.characterRef, channel: device.name, kind: 'companion', text, photos: [], voice },
      at: new Date(this.deps.now()).toISOString(),
    });
    await this.deps.send(session.id, text, via);
  }
}
