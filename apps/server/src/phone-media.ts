/**
 * Voice messages and photos the user sends from the phone (`send.media`). They become user
 * messages, as they did when the desktop hosted the companion: the uploaded file is moved into the
 * character's home under `companion/`, the text names it (`[photo: …]`, `[voice: …]`), `via`
 * carries it, and `message-received` is raised. A photo must carry a capture proof signed by the
 * phone that sent it.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { validateCaptureProof, verifyCapture } from '@rp/companion-protocol';
import type { CaptureLocation, UploadPurpose } from '@rp/companion-protocol';
import type { HostEvent, Json, MessageVia, Session } from '@rp/shared';
import type { PairedClient } from './store.js';
import type { CompletedUpload } from './uploads.js';

/** The folder in a character's home that phone media is saved in. */
export const COMPANION_MEDIA_DIR = 'companion';
/** What a voice message says when it could not be transcribed. */
export const NOT_TRANSCRIBED = '(not transcribed)';

const MIME_EXTENSIONS: Partial<Record<UploadPurpose, Record<string, string>>> = {
  photo: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/webp': 'webp' },
  voice: { 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/webm': 'webm' },
};

export interface PhoneMediaDeps {
  sessions: { get(id: string): Promise<Session | undefined> };
  /** Takes a finished upload of this device out of the store (undefined when unknown or expired). */
  takeUpload(uploadId: string, deviceId: string): CompletedUpload | undefined;
  homeDir(characterRef: string): string;
  send(sessionId: string, text: string, via: MessageVia): Promise<void>;
  emit(event: HostEvent): void;
  /** Speech to text of a saved voice message; undefined or empty when it cannot be transcribed. */
  transcribe?: (file: string) => Promise<string | undefined>;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  now(): number;
}

/** `companion/2026-12-06T12-30-00-123Z-1a2b3c4d.jpg`: sorts by time and never collides. */
export function mediaName(extension: string, now: number, id: string = randomUUID()): string {
  return `${COMPANION_MEDIA_DIR}/${new Date(now).toISOString().replace(/[:.]/g, '-')}-${id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}.${extension}`;
}

/** Why a proof does not hold for this upload and device, or null when it does. */
export function proofProblem(proof: unknown, upload: { sha256: string }, device: { signingKey?: string; id: string }): string | null {
  const check = validateCaptureProof(proof);
  if (!check.ok) return `malformed proof (${check.errors.join('; ')})`;
  const p = check.value;
  if (!device.signingKey) return 'the phone sent no signing key';
  if (p.sha256 !== upload.sha256) return 'the proof is for other bytes';
  if (p.deviceId !== device.id) return 'the proof names another device';
  if (!verifyCapture(p, device.signingKey)) return 'the signature does not verify';
  return null;
}

function locationOut(l: CaptureLocation | undefined): { lat: number; lon: number; accuracyM?: number } | undefined {
  return l ? { lat: l.lat, lon: l.lon, ...(l.accuracy !== undefined ? { accuracyM: l.accuracy } : {}) } : undefined;
}

async function moveInto(file: string, dest: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fs.promises.rename(file, dest);
  } catch {
    // Another filesystem: copy, then remove.
    await fs.promises.copyFile(file, dest);
    await fs.promises.rm(file, { force: true });
  }
}

/**
 * Handles one `send.media` frame. Resolves once the file is in place; the chat turn runs on its
 * own. Anything wrong is logged and the frame is dropped (it is acked either way: a replay could
 * not do better).
 */
export async function handleSendMedia(deps: PhoneMediaDeps, client: PairedClient, frame: Record<string, unknown>): Promise<void> {
  const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : '';
  const uploadId = typeof frame.upload === 'string' ? frame.upload : '';
  const kind = frame.kind === 'photo' ? 'photo' : frame.kind === 'voice' ? 'voice' : undefined;
  const clientMessageId = typeof frame.clientMessageId === 'string' ? frame.clientMessageId : undefined;
  if (!sessionId || !uploadId || !kind) {
    deps.logger.warn(`[phone-media] ${client.name} sent a malformed send.media`);
    return;
  }
  const session = await deps.sessions.get(sessionId);
  if (!session) {
    deps.logger.info(`[phone-media] ${client.name} sent media to a session that does not exist (${sessionId})`);
    return;
  }
  const upload = deps.takeUpload(uploadId, client.id);
  if (!upload) {
    deps.logger.warn(`[phone-media] ${client.name} sent a ${kind} whose upload is missing or expired (${uploadId})`);
    return;
  }
  const discard = () => fs.promises.rm(upload.filePath, { force: true }).catch(() => undefined);
  if (upload.purpose !== kind) {
    deps.logger.warn(`[phone-media] ${client.name} sent a ${kind} with a ${upload.purpose} upload`);
    await discard();
    return;
  }
  const ext = MIME_EXTENSIONS[kind]?.[upload.mime];
  if (!ext) {
    deps.logger.warn(`[phone-media] ${client.name} sent a ${kind} of an unsupported type (${upload.mime})`);
    await discard();
    return;
  }
  const ref = session.characterRef;
  const now = deps.now();
  const at = new Date(now).toISOString();

  if (kind === 'photo') {
    const problem = proofProblem(frame.capture, upload, client);
    if (problem) {
      deps.logger.warn(`[phone-media] refused a photo from ${client.name}: ${problem}`);
      await discard();
      return;
    }
  }

  const relative = mediaName(ext, now, upload.id);
  await moveInto(upload.filePath, path.join(deps.homeDir(ref), ...relative.split('/')));

  if (kind === 'photo') {
    const proof = validateCaptureProof(frame.capture);
    const location = proof.ok ? locationOut(proof.value.location) : undefined;
    const caption = typeof frame.caption === 'string' ? frame.caption.trim() : '';
    const text = [`[photo: ${relative}]`, caption].filter(Boolean).join('\n');
    const via: MessageVia = { kind: 'companion', channel: client.name, ...(clientMessageId ? { ref: clientMessageId } : {}), photos: [relative] };
    const photo = {
      path: relative,
      mime: upload.mime,
      bytes: upload.size,
      asFile: true,
      ...(caption ? { caption } : {}),
      capture: { takenAt: proof.ok ? new Date(proof.value.takenAt).toISOString() : at, ...(location ? { location } : {}), device: client.name, verified: true },
    };
    deps.emit({ name: 'message-received', data: { characterRef: ref, channel: client.name, kind: 'companion', text, photos: [photo] } as unknown as Json, at });
    void deps.send(session.id, text, via).catch((err: unknown) => deps.logger.warn(`[phone-media] the reply to a photo from ${client.name} failed`, err));
    return;
  }

  // The voice message is kept and named, with what it says when the server can transcribe it.
  const durationMs = typeof frame.durationMs === 'number' && Number.isFinite(frame.durationMs) && frame.durationMs >= 0 ? Math.round(frame.durationMs) : undefined;
  const via: MessageVia = { kind: 'companion', channel: client.name, ...(clientMessageId ? { ref: clientMessageId } : {}), voice: relative };
  const voice = { path: relative, mime: upload.mime, bytes: upload.size, ...(durationMs !== undefined ? { durationMs } : {}) };
  const file = path.join(deps.homeDir(ref), ...relative.split('/'));
  void (async () => {
    const said = deps.transcribe
      ? await deps.transcribe(file).then(
          (t) => t?.trim(),
          (err: unknown) => {
            deps.logger.warn(`[phone-media] a voice message from ${client.name} could not be transcribed`, err);
            return undefined;
          },
        )
      : undefined;
    const text = `[voice: ${relative}]\n${said || NOT_TRANSCRIBED}`;
    deps.emit({ name: 'message-received', data: { characterRef: ref, channel: client.name, kind: 'companion', text, photos: [], voice } as unknown as Json, at });
    await deps.send(session.id, text, via);
  })().catch((err: unknown) => deps.logger.warn(`[phone-media] a voice message from ${client.name} failed`, err));
}
