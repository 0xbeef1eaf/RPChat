/** Frames to bytes and back, with the schema check and the size limit. */
import { MAX_PLAINTEXT } from './noise.js';
import { validateFrame, type BlobChunkFrame, type Frame, type UploadChunkFrame } from './generated/frames.js';

/** The largest frame: one Noise transport message's plaintext. */
export const MAX_FRAME_BYTES = MAX_PLAINTEXT;
/** Raw bytes per blob.chunk. Base64 makes it 43692 characters, well inside one frame. */
export const BLOB_CHUNK_BYTES = 32768;
/** The largest blob served. */
export const MAX_BLOB_BYTES = 64 * 1024 * 1024;
/** Raw bytes per upload.chunk (phone to desktop): the same as a blob chunk. */
export const UPLOAD_CHUNK_BYTES = BLOB_CHUNK_BYTES;
/** The largest upload. */
export const MAX_UPLOAD_BYTES = MAX_BLOB_BYTES;
/** upload.chunk frames the phone may send ahead of the last upload.ack. */
export const UPLOAD_WINDOW = 8;

/** WebSocket close codes the gateway and the phone use (see the README). */
export const CLOSE_CODES = {
  normal: 1000,
  unknownDevice: 4001,
  badPairing: 4002,
  unsupportedVersion: 4003,
  revoked: 4004,
  protocolError: 4005,
} as const;

/** The protocol's own reliable-delivery timing: send an ack frame this long after an unacked frame. */
export const ACK_DELAY_MS = 250;

export class FrameError extends Error {
  override name = 'FrameError';
  readonly errors: string[];
  constructor(message: string, errors: string[] = []) {
    super(errors.length ? `${message}: ${errors.join('; ')}` : message);
    this.errors = errors;
  }
}

/** UTF-8 JSON, checked against the schema and the size limit. */
export function encodeFrame(frame: Frame): Uint8Array {
  const text = JSON.stringify(frame);
  const r = validateFrame(JSON.parse(text));
  if (!r.ok) throw new FrameError('invalid frame', r.errors);
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_FRAME_BYTES) throw new FrameError(`frame over ${MAX_FRAME_BYTES} bytes (${bytes.length})`);
  return bytes;
}

/** Parses and checks one frame. Throws FrameError. */
export function decodeFrame(input: Uint8Array | string): Frame {
  if (typeof input !== 'string' && input.length > MAX_FRAME_BYTES) throw new FrameError(`frame over ${MAX_FRAME_BYTES} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(typeof input === 'string' ? input : new TextDecoder('utf-8', { fatal: true }).decode(input));
  } catch {
    throw new FrameError('frame is not UTF-8 JSON');
  }
  const r = validateFrame(json);
  if (!r.ok) throw new FrameError('invalid frame', r.errors);
  return r.value;
}

export type BlobChunkBody = Omit<BlobChunkFrame, 'seq' | 'ack'>;

/** Splits a blob into blob.chunk bodies from `offset` on (seq is added by the outbox). */
export function blobChunks(id: string, data: Uint8Array, mime?: string, offset = 0): BlobChunkBody[] {
  if (data.length > MAX_BLOB_BYTES) throw new FrameError('blob too large');
  const out: BlobChunkBody[] = [];
  let at = Math.min(Math.max(0, offset), data.length);
  do {
    const end = Math.min(at + BLOB_CHUNK_BYTES, data.length);
    const chunk = Buffer.from(data.buffer, data.byteOffset + at, end - at).toString('base64');
    out.push({ t: 'blob.chunk', id, offset: at, total: data.length, ...(mime ? { mime } : {}), data: chunk, last: end === data.length });
    at = end;
  } while (at < data.length);
  return out;
}

/** Collects blob.chunk frames for one blob, in order. */
export class BlobAssembler {
  #parts: Uint8Array[] = [];
  #received = 0;
  #total: number | undefined;

  /** Next offset to ask for (after a reconnect, send blob.request with it). */
  get offset(): number {
    return this.#received;
  }

  /** Adds a chunk. Returns the whole blob after the last one, else null. Throws on an error chunk or a gap. */
  add(chunk: BlobChunkBody): Uint8Array | null {
    if (chunk.error) throw new FrameError(`blob ${chunk.id}: ${chunk.error.code}: ${chunk.error.message}`);
    if (chunk.offset !== this.#received) throw new FrameError(`blob ${chunk.id}: expected offset ${this.#received}, got ${chunk.offset}`);
    if (this.#total !== undefined && chunk.total !== this.#total) throw new FrameError(`blob ${chunk.id}: total changed`);
    this.#total = chunk.total;
    const bytes = new Uint8Array(Buffer.from(chunk.data, 'base64'));
    this.#parts.push(bytes);
    this.#received += bytes.length;
    if (this.#received > chunk.total) throw new FrameError(`blob ${chunk.id}: more bytes than total`);
    if (!chunk.last) return null;
    if (this.#received !== chunk.total) throw new FrameError(`blob ${chunk.id}: last chunk before total`);
    const out = new Uint8Array(this.#received);
    let off = 0;
    for (const p of this.#parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  }
}

export type UploadChunkBody = Omit<UploadChunkFrame, 'seq' | 'ack'>;

/** Splits a file into upload.chunk bodies from `offset` on (seq is added by the outbox). */
export function uploadChunks(id: string, data: Uint8Array, offset = 0): UploadChunkBody[] {
  if (data.length > MAX_UPLOAD_BYTES) throw new FrameError('upload too large');
  const out: UploadChunkBody[] = [];
  for (let at = Math.min(Math.max(0, offset), data.length); at < data.length; at += UPLOAD_CHUNK_BYTES) {
    const end = Math.min(at + UPLOAD_CHUNK_BYTES, data.length);
    out.push({ t: 'upload.chunk', id, offset: at, data: Buffer.from(data.buffer, data.byteOffset + at, end - at).toString('base64') });
  }
  return out;
}
