import { describe, expect, it } from 'vitest';
import { FrameAssembler, decodeFrame, encodeFrameOrChunks, type Frame } from '../src/index.js';

describe('chunked frames', () => {
  it('leaves small frames unchunked', () => {
    let seq = 1;
    const frame: Frame = { t: 'rpc.request', seq: seq++, id: 'r-1', method: 'sessions:list', args: [] };
    const packets = encodeFrameOrChunks(frame, () => seq++);
    expect(packets).toHaveLength(1);
    expect(decodeFrame(packets[0]!)).toEqual(frame);
  });

  it('fragments and reassembles frames larger than MAX_FRAME_BYTES', () => {
    let seq = 10;
    const bigPayload = 'x'.repeat(120_000);
    const frame: Frame = { t: 'rpc.response', seq: seq++, id: 'r-big', ok: true, value: { text: bigPayload } };
    const packets = encodeFrameOrChunks(frame, () => seq++, 5);
    expect(packets.length).toBeGreaterThan(2);

    const assembler = new FrameAssembler();
    let assembled: Frame | null = null;
    for (const pkt of packets) {
      const decoded = decodeFrame(pkt);
      expect(decoded.t).toBe('chunk');
      if (decoded.t === 'chunk') assembled = assembler.push(decoded);
    }
    expect(assembled).toEqual(frame);
  });
});
