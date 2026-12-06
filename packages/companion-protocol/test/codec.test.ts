import { describe, expect, it } from 'vitest';
import { BLOB_CHUNK_BYTES, BlobAssembler, blobChunks, decodeFrame, encodeFrame, FrameError, MAX_FRAME_BYTES } from '../src/codec.js';
import { validateEventData, validateFrame, type Frame } from '../src/generated/frames.js';

describe('codec', () => {
  it('refuses frames over the limit', () => {
    const big: Frame = { t: 'send', seq: 1, sessionId: 's', clientMessageId: 'c', text: 'x'.repeat(32000) };
    expect(encodeFrame(big).length).toBeLessThan(MAX_FRAME_BYTES);
    const huge: Frame = { t: 'sync.batch', seq: 1, requestId: null, sessions: [], messages: [{ id: 'm', sessionId: 's', role: 'assistant', content: 'x'.repeat(70000), createdAt: '2026-12-06T00:00:00Z' }], cursor: 'c', more: false };
    expect(() => encodeFrame(huge)).toThrow(/over/);
  });

  it('refuses invalid frames and non-JSON', () => {
    expect(() => encodeFrame({ t: 'ping', seq: 0, time: 1 })).toThrow(FrameError);
    expect(() => decodeFrame('{')).toThrow(/JSON/);
    expect(() => decodeFrame(Uint8Array.of(0xff))).toThrow(/UTF-8/);
    expect(() => decodeFrame('[]')).toThrow(FrameError);
  });

  it('rejects a __proto__ key as an unknown property', () => {
    expect(validateFrame(JSON.parse('{"t":"ping","seq":1,"time":1,"__proto__":{}}')).ok).toBe(false);
  });

  it('validates event data by name', () => {
    expect(validateEventData('button', { messageId: 'm', buttonId: 'b' }).ok).toBe(true);
    expect(validateEventData('button', { messageId: 'm' }).ok).toBe(false);
    // Sensor fields are optional booleans: absent means unknown, null is not allowed.
    expect(validateEventData('presence', { foreground: false, chatVisible: null, screenOn: true, driving: true, onCall: false, headphones: true }).ok).toBe(true);
    expect(validateEventData('presence', { foreground: false, chatVisible: null, screenOn: true, driving: null }).ok).toBe(false);
  });

  it('chunks and reassembles a blob, every chunk fitting a frame', () => {
    const data = new Uint8Array(BLOB_CHUNK_BYTES * 2 + 100).map((_, i) => i & 0xff);
    const chunks = blobChunks('avatar:x', data, 'image/png');
    expect(chunks).toHaveLength(3);
    const asm = new BlobAssembler();
    let out: Uint8Array | null = null;
    chunks.forEach((c, i) => {
      const bytes = encodeFrame({ ...c, seq: i + 1 } as Frame);
      expect(bytes.length).toBeLessThan(MAX_FRAME_BYTES);
      out = asm.add(c);
    });
    expect(out).toEqual(data);
  });

  it('resumes a blob from an offset and handles an empty one', () => {
    const data = new Uint8Array(BLOB_CHUNK_BYTES + 1);
    const asm = new BlobAssembler();
    expect(asm.add(blobChunks('b', data)[0]!)).toBeNull();
    const rest = blobChunks('b', data, undefined, asm.offset);
    expect(rest).toHaveLength(1);
    expect(asm.add(rest[0]!)).toHaveLength(data.length);
    expect(new BlobAssembler().add(blobChunks('e', new Uint8Array(0))[0]!)).toHaveLength(0);
  });

  it('throws on an error chunk or a gap', () => {
    expect(() => new BlobAssembler().add({ t: 'blob.chunk', id: 'b', offset: 0, total: 0, data: '', last: true, error: { code: 'NOT_FOUND', message: 'gone' } })).toThrow(/NOT_FOUND/);
    expect(() => new BlobAssembler().add({ t: 'blob.chunk', id: 'b', offset: 5, total: 9, data: 'AA==', last: false })).toThrow(/offset/);
  });
});
