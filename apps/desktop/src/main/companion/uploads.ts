/**
 * Files a phone uploads (`upload.start` / `upload.chunk` / `upload.done`, README "Uploads").
 *
 * - Each upload is kept under `<dir>/<device hash>/<id>.part`, with its `upload.start` facts in
 *   `<id>.json`, so it resumes across reconnects and restarts: `upload.start` again answers with the
 *   bytes already held.
 * - A chunk at any offset but the next one is ignored, and the answer says where to go on from.
 * - `upload.done` checks the size and the SHA-256. A finished upload waits for whoever uses it
 *   (`send.media`, a capture result) to `take` it.
 * - Unfinished and unused uploads are deleted after a day; a device holds at most 8 at a time.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { MAX_UPLOAD_BYTES, UPLOAD_CHUNK_BYTES, type UploadPurpose } from '@rp/companion-protocol';

export const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_OPEN_UPLOADS = 8;

/** What each purpose may upload, and the file extension it is saved with. */
const MIME_EXTENSIONS: Partial<Record<UploadPurpose, Record<string, string>>> = {
  capture: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm' },
  photo: { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/webp': 'webp' },
  voice: { 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/webm': 'webm' },
};

/** The extension a finished upload is saved with, or undefined when the purpose does not take that type. */
export function uploadExtension(purpose: UploadPurpose, mime: string): string | undefined {
  return MIME_EXTENSIONS[purpose]?.[mime];
}

export interface UploadStart {
  id: string;
  mime: string;
  size: number;
  sha256: string;
  purpose: UploadPurpose;
}

interface UploadMeta extends UploadStart {
  device: string;
  startedAt: number;
  complete: boolean;
}

/** A failed upload step: sent to the phone as `upload.error`, and the upload is gone. */
export class UploadError extends Error {
  constructor(
    readonly code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'CAPABILITY_FAILED' | 'INTERNAL',
    message: string,
    readonly reason: string,
  ) {
    super(message);
  }
}

/** The answer to a step: `upload.ack { offset, complete }`. */
export interface UploadProgress {
  offset: number;
  complete: boolean;
}

/** A finished upload handed to whoever uses it. */
export interface FinishedUpload extends UploadStart {
  /** The file, already moved to where `take` was asked to put it. */
  file: string;
}

export class UploadStore {
  private readonly metas = new Map<string, UploadMeta>();
  private loaded = false;

  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private folder(device: string): string {
    return path.join(this.dir, createHash('sha256').update(device).digest('hex').slice(0, 16));
  }

  private key(device: string, id: string): string {
    return `${device}\n${id}`;
  }

  private part(m: { device: string; id: string }): string {
    return path.join(this.folder(m.device), `${m.id}.part`);
  }

  private metaFile(m: { device: string; id: string }): string {
    return path.join(this.folder(m.device), `${m.id}.json`);
  }

  /** Reads what a previous run left (once). */
  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    let folders: string[] = [];
    try {
      folders = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    for (const folder of folders) {
      let files: string[] = [];
      try {
        files = fs.readdirSync(path.join(this.dir, folder)).filter((f) => f.endsWith('.json'));
      } catch {
        continue;
      }
      for (const f of files) {
        try {
          const m = JSON.parse(fs.readFileSync(path.join(this.dir, folder, f), 'utf8')) as UploadMeta;
          if (typeof m.device === 'string' && typeof m.id === 'string' && this.folder(m.device) === path.join(this.dir, folder)) this.metas.set(this.key(m.device, m.id), m);
        } catch {
          /* a broken leftover: swept below */
        }
      }
    }
  }

  private async held(m: UploadMeta): Promise<number> {
    const st = await fsp.stat(this.part(m)).catch(() => undefined);
    return st?.size ?? 0;
  }

  private async drop(m: { device: string; id: string }): Promise<void> {
    this.metas.delete(this.key(m.device, m.id));
    await fsp.rm(this.part(m), { force: true }).catch(() => undefined);
    await fsp.rm(this.metaFile(m), { force: true }).catch(() => undefined);
  }

  /** Deletes uploads older than the TTL. */
  async sweep(): Promise<void> {
    this.load();
    const cutoff = this.now() - UPLOAD_TTL_MS;
    for (const m of [...this.metas.values()]) if (m.startedAt < cutoff) await this.drop(m);
  }

  /** `upload.start`: a new upload, or the same one again (resume). */
  async start(device: string, s: UploadStart): Promise<UploadProgress> {
    await this.sweep();
    if (s.size > MAX_UPLOAD_BYTES) throw new UploadError('INVALID_ARGUMENT', 'the file is over 64 MiB', 'too-large');
    if (!uploadExtension(s.purpose, s.mime)) throw new UploadError('INVALID_ARGUMENT', `a ${s.purpose} upload cannot be ${s.mime}`, 'bad-type');
    const old = this.metas.get(this.key(device, s.id));
    if (old && old.size === s.size && old.sha256 === s.sha256 && old.mime === s.mime && old.purpose === s.purpose) {
      return old.complete ? { offset: old.size, complete: true } : { offset: Math.min(await this.held(old), old.size), complete: false };
    }
    if (old) await this.drop(old);
    const open = [...this.metas.values()].filter((m) => m.device === device);
    if (open.length >= MAX_OPEN_UPLOADS) {
      // The oldest goes: a phone that starts a ninth upload has given up on it.
      const oldest = open.sort((a, b) => a.startedAt - b.startedAt)[0]!;
      await this.drop(oldest);
    }
    const m: UploadMeta = { id: s.id, mime: s.mime, size: s.size, sha256: s.sha256, purpose: s.purpose, device, startedAt: this.now(), complete: false };
    await fsp.mkdir(this.folder(device), { recursive: true, mode: 0o700 });
    await fsp.writeFile(this.part(m), new Uint8Array(0), { mode: 0o600 });
    await fsp.writeFile(this.metaFile(m), JSON.stringify(m), { mode: 0o600 });
    this.metas.set(this.key(device, s.id), m);
    return { offset: 0, complete: false };
  }

  private need(device: string, id: string): UploadMeta {
    this.load();
    const m = this.metas.get(this.key(device, id));
    if (!m) throw new UploadError('NOT_FOUND', 'no such upload: start it again', 'unknown-upload');
    return m;
  }

  /** `upload.chunk`: appended when it starts at the next byte; otherwise ignored. */
  async chunk(device: string, id: string, offset: number, data: Uint8Array): Promise<UploadProgress> {
    const m = this.need(device, id);
    if (m.complete) return { offset: m.size, complete: true };
    const held = await this.held(m);
    if (offset !== held || data.length === 0) return { offset: held, complete: false };
    if (data.length > UPLOAD_CHUNK_BYTES || held + data.length > m.size) {
      await this.drop(m);
      throw new UploadError('INVALID_ARGUMENT', 'more bytes than upload.start said', 'too-many-bytes');
    }
    await fsp.appendFile(this.part(m), data);
    return { offset: held + data.length, complete: false };
  }

  /** `upload.done`: checks size and hash. Not all bytes yet: says how many it has. */
  async done(device: string, id: string): Promise<UploadProgress> {
    const m = this.need(device, id);
    if (m.complete) return { offset: m.size, complete: true };
    const held = await this.held(m);
    if (held < m.size) return { offset: held, complete: false };
    const digest = await hashFile(this.part(m));
    if (digest !== m.sha256) {
      await this.drop(m);
      throw new UploadError('INVALID_ARGUMENT', 'the bytes do not match upload.start.sha256', 'hash-mismatch');
    }
    m.complete = true;
    await fsp.writeFile(this.metaFile(m), JSON.stringify(m), { mode: 0o600 });
    return { offset: m.size, complete: true };
  }

  /** A finished upload of this device, moved to `dest`; undefined when there is none. */
  async take(device: string, id: string, dest: (u: UploadStart) => string): Promise<FinishedUpload | undefined> {
    this.load();
    const m = this.metas.get(this.key(device, id));
    if (!m?.complete) return undefined;
    const file = dest(m);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    try {
      await fsp.rename(this.part(m), file);
    } catch {
      // Another file system: copy, then remove.
      await fsp.copyFile(this.part(m), file);
    }
    await this.drop(m);
    return { id: m.id, mime: m.mime, size: m.size, sha256: m.sha256, purpose: m.purpose, file };
  }

  /** What a finished upload is, without taking it. */
  peek(device: string, id: string): (UploadStart & { complete: boolean }) | undefined {
    this.load();
    const m = this.metas.get(this.key(device, id));
    return m ? { id: m.id, mime: m.mime, size: m.size, sha256: m.sha256, purpose: m.purpose, complete: m.complete } : undefined;
  }

  /** Deletes one upload (it was refused). */
  async discard(device: string, id: string): Promise<void> {
    this.load();
    await this.drop({ device, id });
  }

  /** Forgets every upload of a device (it was revoked). */
  async forget(device: string): Promise<void> {
    this.load();
    for (const m of [...this.metas.values()]) if (m.device === device) this.metas.delete(this.key(m.device, m.id));
    await fsp.rm(this.folder(device), { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function hashFile(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk as Buffer);
  return h.digest('hex');
}
