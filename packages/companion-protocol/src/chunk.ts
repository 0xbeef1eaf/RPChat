/**
 * Transparent frame fragmentation and reassembly for frames exceeding Noise's 65,519-byte
 * single-message plaintext limit (e.g. large RPC responses, full transcripts, SDK typings,
 * or config.sync frames). Frames that already fit in one Noise message pass through untouched.
 */
import { randomUUID } from 'node:crypto';
import { FrameError, MAX_FRAME_BYTES, encodeFrame } from './codec.js';
import { validateFrame, type ChunkFrame, type Frame } from './generated/frames.js';

/** Raw bytes per chunk slice (base64 is <= 43,692 chars, matching blob.chunk). */
export const FRAME_CHUNK_SLICE_BYTES = 32_768;
/** Maximum reassembled JSON frame size (16 MiB). */
export const MAX_ASSEMBLED_FRAME_BYTES = 16 * 1024 * 1024;
/** Maximum concurrent partial chunk streams held per connection. */
const MAX_PENDING_STREAMS = 32;

/** Parses and schema-validates an arbitrarily sized frame (up to MAX_ASSEMBLED_FRAME_BYTES). */
export function decodeLargeFrame(input: Uint8Array | string): Frame {
  if (typeof input !== 'string' && input.length > MAX_ASSEMBLED_FRAME_BYTES) {
    throw new FrameError(`assembled frame over ${MAX_ASSEMBLED_FRAME_BYTES} bytes`);
  }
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

/**
 * Encodes `frame` as one Noise payload when it fits within `MAX_FRAME_BYTES`, or splits its UTF-8
 * JSON bytes into validated `chunk` frames when it does not.
 */
export function encodeFrameOrChunks(frame: Frame, nextSeq: () => number, ack?: number, chunkId?: string): Uint8Array[] {
  const text = JSON.stringify(frame);
  const r = validateFrame(JSON.parse(text));
  if (!r.ok) throw new FrameError('invalid frame', r.errors);
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= MAX_FRAME_BYTES) return [bytes];
  if (bytes.length > MAX_ASSEMBLED_FRAME_BYTES) {
    throw new FrameError(`frame over ${MAX_ASSEMBLED_FRAME_BYTES} bytes (${bytes.length})`);
  }
  const total = Math.ceil(bytes.length / FRAME_CHUNK_SLICE_BYTES);
  if (total > 4096) throw new FrameError(`frame requires ${total} chunks (max 4096)`);
  const id = chunkId ?? randomUUID();
  const out: Uint8Array[] = [];
  for (let index = 0; index < total; index++) {
    const start = index * FRAME_CHUNK_SLICE_BYTES;
    const end = Math.min(start + FRAME_CHUNK_SLICE_BYTES, bytes.length);
    const data = Buffer.from(bytes.buffer, bytes.byteOffset + start, end - start).toString('base64');
    const chunk: ChunkFrame = {
      t: 'chunk',
      seq: index === 0 ? frame.seq : nextSeq(),
      ...(ack !== undefined ? { ack } : {}),
      id,
      index,
      total,
      data,
    };
    out.push(encodeFrame(chunk));
  }
  return out;
}

interface PendingStream {
  total: number;
  parts: Array<Uint8Array | undefined>;
  received: number;
  bytes: number;
}

/** Reassembles `chunk` frames into their inner validated `Frame`. */
export class FrameAssembler {
  readonly #pending = new Map<string, PendingStream>();

  /** Adds a chunk. Returns the assembled Frame once complete, else null. Throws FrameError on bad input. */
  push(chunk: ChunkFrame): Frame | null {
    if (chunk.index < 0 || chunk.index >= chunk.total) {
      throw new FrameError(`chunk ${chunk.id}: index ${chunk.index} out of range 0..${chunk.total - 1}`);
    }
    let stream = this.#pending.get(chunk.id);
    if (!stream) {
      if (this.#pending.size >= MAX_PENDING_STREAMS) {
        const oldest = this.#pending.keys().next().value;
        if (oldest !== undefined) this.#pending.delete(oldest);
      }
      stream = { total: chunk.total, parts: new Array<Uint8Array | undefined>(chunk.total), received: 0, bytes: 0 };
      this.#pending.set(chunk.id, stream);
    } else if (stream.total !== chunk.total) {
      this.#pending.delete(chunk.id);
      throw new FrameError(`chunk ${chunk.id}: total changed from ${stream.total} to ${chunk.total}`);
    }
    const bytes = new Uint8Array(Buffer.from(chunk.data, 'base64'));
    if (stream.parts[chunk.index] === undefined) {
      stream.parts[chunk.index] = bytes;
      stream.received += 1;
      stream.bytes += bytes.length;
      if (stream.bytes > MAX_ASSEMBLED_FRAME_BYTES) {
        this.#pending.delete(chunk.id);
        throw new FrameError(`chunk ${chunk.id}: assembled size over ${MAX_ASSEMBLED_FRAME_BYTES} bytes`);
      }
    }
    if (stream.received < stream.total) return null;
    this.#pending.delete(chunk.id);
    const full = new Uint8Array(stream.bytes);
    let offset = 0;
    for (const part of stream.parts) {
      if (!part) throw new FrameError(`chunk ${chunk.id}: missing slice`);
      full.set(part, offset);
      offset += part.length;
    }
    const inner = decodeLargeFrame(full);
    if (inner.t === 'chunk') throw new FrameError(`chunk ${chunk.id}: nested chunk frame is not allowed`);
    return inner;
  }

  clear(): void {
    this.#pending.clear();
  }
}
