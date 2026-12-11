import { describe, expect, it } from 'vitest';
import { WAV_HEADER_BYTES, durationMsOf, encodeWav } from './wav.js';

const text = (bytes: Uint8Array, at: number, n: number): string => String.fromCharCode(...bytes.subarray(at, at + n));

describe('encodeWav', () => {
  it('writes a 16-bit mono PCM header', () => {
    const wav = encodeWav(new Float32Array(100), 16_000);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(wav.length).toBe(WAV_HEADER_BYTES + 200);
    expect(text(wav, 0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 200);
    expect(text(wav, 8, 4)).toBe('WAVE');
    expect(text(wav, 12, 4)).toBe('fmt ');
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(32_000); // byte rate
    expect(view.getUint16(32, true)).toBe(2); // block align
    expect(view.getUint16(34, true)).toBe(16);
    expect(text(wav, 36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(200);
  });

  it('scales samples and clips anything beyond [-1, 1]', () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 2.5, -3, 0.5, Number.NaN]), 8000);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const s = (i: number): number => view.getInt16(WAV_HEADER_BYTES + i * 2, true);
    expect([s(0), s(1), s(2), s(3), s(4), s(5), s(6)]).toEqual([0, 32767, -32768, 32767, -32768, 16384, 0]);
  });

  it('refuses a bad sample rate', () => {
    expect(() => encodeWav(new Float32Array(1), 0)).toThrow(RangeError);
    expect(() => encodeWav(new Float32Array(1), 44_100.5)).toThrow(RangeError);
  });
});

describe('durationMsOf', () => {
  it('is samples over rate in milliseconds', () => {
    expect(durationMsOf(16_000, 16_000)).toBe(1000);
    expect(durationMsOf(24_000, 48_000)).toBe(500);
    expect(durationMsOf(1, 3)).toBe(333);
    expect(durationMsOf(10, 0)).toBe(0);
  });
});
