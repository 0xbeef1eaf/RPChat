/**
 * Server-side chunked file upload receiver (`upload.start` / `upload.chunk` / `upload.done`).
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { UploadChunkFrame, UploadDoneFrame, UploadPurpose, UploadStartFrame } from '@rp/companion-protocol';

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB
const MAX_ACTIVE_PER_CLIENT = 8;
const COMPLETED_TTL_MS = 10 * 60_000;

interface ActiveUpload {
  deviceId: string;
  id: string;
  purpose: UploadPurpose;
  mime: string;
  expectedSize: number;
  sha256: string;
  filePath: string;
  fd: number;
  received: number;
  hash: ReturnType<typeof createHash>;
}

export interface CompletedUpload {
  id: string;
  deviceId: string;
  purpose: UploadPurpose;
  mime: string;
  size: number;
  sha256: string;
  filePath: string;
  completedAt: number;
}

export type UploadAckResult = { ok: true; offset: number; complete: boolean } | { ok: false; code: string; error: string };

export class ServerUploadStore {
  private readonly active = new Map<string, ActiveUpload>();
  private readonly completed = new Map<string, CompletedUpload>();

  constructor(private readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private key(deviceId: string, uploadId: string): string {
    return `${deviceId}:${uploadId}`;
  }

  start(deviceId: string, frame: UploadStartFrame): UploadAckResult {
    this.prune();
    if (frame.size > MAX_UPLOAD_BYTES) return { ok: false, code: 'TOO_LARGE', error: `upload exceeds ${MAX_UPLOAD_BYTES} bytes` };
    let count = 0;
    for (const u of this.active.values()) if (u.deviceId === deviceId) count++;
    if (count >= MAX_ACTIVE_PER_CLIENT) return { ok: false, code: 'LIMIT_EXCEEDED', error: 'too many concurrent uploads' };

    const k = this.key(deviceId, frame.id);
    if (this.active.has(k)) this.abort(deviceId, frame.id);

    const ext = extForMime(frame.mime, frame.purpose);
    const filePath = path.join(this.dir, `${encodeURIComponent(deviceId)}-${encodeURIComponent(frame.id)}${ext}`);
    const fd = fs.openSync(filePath, 'w', 0o600);
    this.active.set(k, {
      deviceId,
      id: frame.id,
      purpose: frame.purpose,
      mime: frame.mime,
      expectedSize: frame.size,
      sha256: frame.sha256.toLowerCase(),
      filePath,
      fd,
      received: 0,
      hash: createHash('sha256'),
    });
    return { ok: true, offset: 0, complete: false };
  }

  chunk(deviceId: string, frame: UploadChunkFrame): UploadAckResult {
    const k = this.key(deviceId, frame.id);
    const u = this.active.get(k);
    if (!u) return { ok: false, code: 'NOT_FOUND', error: 'unknown upload id' };
    if (frame.offset !== u.received) return { ok: false, code: 'INVALID_ARGUMENT', error: `offset mismatch: expected ${u.received}, got ${frame.offset}` };
    const bytes = Buffer.from(frame.data, 'base64');
    if (u.received + bytes.length > u.expectedSize) {
      this.abort(deviceId, frame.id);
      return { ok: false, code: 'INVALID_ARGUMENT', error: 'upload exceeded declared size' };
    }
    fs.writeSync(u.fd, bytes);
    u.hash.update(bytes);
    u.received += bytes.length;
    return { ok: true, offset: u.received, complete: false };
  }

  finish(deviceId: string, frame: UploadDoneFrame): { ok: true; upload: CompletedUpload } | { ok: false; code: string; error: string } {
    const k = this.key(deviceId, frame.id);
    const u = this.active.get(k);
    if (!u) return { ok: false, code: 'NOT_FOUND', error: 'unknown upload id' };
    this.active.delete(k);
    try {
      fs.closeSync(u.fd);
    } catch {
      /* ignore */
    }
    if (u.received !== u.expectedSize) {
      safeUnlink(u.filePath);
      return { ok: false, code: 'INVALID_ARGUMENT', error: `incomplete upload: received ${u.received} of ${u.expectedSize} bytes` };
    }
    const digest = u.hash.digest('hex');
    if (digest !== u.sha256) {
      safeUnlink(u.filePath);
      return { ok: false, code: 'CHECKSUM_MISMATCH', error: 'sha256 mismatch' };
    }
    const done: CompletedUpload = {
      id: u.id,
      deviceId: u.deviceId,
      purpose: u.purpose,
      mime: u.mime,
      size: u.received,
      sha256: digest,
      filePath: u.filePath,
      completedAt: Date.now(),
    };
    this.completed.set(u.id, done);
    return { ok: true, upload: done };
  }

  take(uploadId: string, deviceId?: string): CompletedUpload | undefined {
    const item = this.completed.get(uploadId);
    if (!item) return undefined;
    if (deviceId && item.deviceId !== deviceId) return undefined;
    this.completed.delete(uploadId);
    return item;
  }

  abort(deviceId: string, uploadId: string): void {
    const k = this.key(deviceId, uploadId);
    const u = this.active.get(k);
    if (!u) return;
    this.active.delete(k);
    try {
      fs.closeSync(u.fd);
    } catch {
      /* ignore */
    }
    safeUnlink(u.filePath);
  }

  abortAllForDevice(deviceId: string): void {
    for (const u of [...this.active.values()]) {
      if (u.deviceId === deviceId) this.abort(deviceId, u.id);
    }
  }

  close(): void {
    for (const u of [...this.active.values()]) this.abort(u.deviceId, u.id);
    for (const c of this.completed.values()) safeUnlink(c.filePath);
    this.completed.clear();
  }

  private prune(): void {
    const cutoff = Date.now() - COMPLETED_TTL_MS;
    for (const [id, item] of this.completed) {
      if (item.completedAt < cutoff) {
        this.completed.delete(id);
        safeUnlink(item.filePath);
      }
    }
  }
}

function safeUnlink(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    /* ignore */
  }
}

function extForMime(mime: string, purpose: UploadPurpose): string {
  if (purpose === 'pack') return '.rppack';
  const m = mime.toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('jpeg') || m.includes('jpg')) return '.jpg';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  if (m.includes('mp4')) return '.mp4';
  if (m.includes('ogg')) return '.ogg';
  if (m.includes('mp3') || m.includes('mpeg')) return '.mp3';
  if (m.includes('wav')) return '.wav';
  if (m.includes('zip')) return '.zip';
  return '.bin';
}
