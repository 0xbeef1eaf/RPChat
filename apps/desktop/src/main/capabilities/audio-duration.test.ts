import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { audioDurationMs, bufferSource, fileDurationMs, mp3FrameAt } from './audio-duration.js';

function wav(seconds: number, rate = 8000): Buffer {
  const data = Buffer.alloc(seconds * rate * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'latin1');
  h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); // byte rate
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function flac(totalSamples: number, rate: number): Buffer {
  const b = Buffer.alloc(42);
  b.write('fLaC', 0, 'latin1');
  b[4] = 0x80; // last block, STREAMINFO
  b.writeUIntBE(34, 5, 3);
  b[18] = (rate >> 12) & 0xff;
  b[19] = (rate >> 4) & 0xff;
  b[20] = ((rate & 0x0f) << 4) | (1 << 1); // stereo, bps high bit 0
  b[21] = 0xf0 | Math.floor(totalSamples / 2 ** 32);
  b.writeUInt32BE(totalSamples % 2 ** 32, 22);
  return b;
}

function oggPage(granule: bigint, body: Buffer): Buffer {
  const h = Buffer.alloc(27 + 1);
  h.write('OggS', 0, 'latin1');
  h.writeBigInt64LE(granule, 6);
  h[26] = 1;
  h[27] = body.length;
  return Buffer.concat([h, body]);
}

function opus(seconds: number, preSkip = 312): Buffer {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1;
  head[9] = 2;
  head.writeUInt16LE(preSkip, 10);
  head.writeUInt32LE(44100, 12);
  return Buffer.concat([oggPage(0n, head), Buffer.alloc(1000), oggPage(BigInt(seconds * 48000 + preSkip), Buffer.alloc(10))]);
}

function vorbis(seconds: number, rate = 44100): Buffer {
  const head = Buffer.alloc(30);
  head.write('\u0001vorbis', 0, 'latin1');
  head.writeUInt32LE(0, 7);
  head[11] = 2;
  head.writeUInt32LE(rate, 12);
  return Buffer.concat([oggPage(0n, head), Buffer.alloc(500), oggPage(BigInt(seconds * rate), Buffer.alloc(10))]);
}

/** MPEG-1 layer III, 128 kbps, 44.1 kHz, stereo frame header. */
const MP3_HEADER = Buffer.from([0xff, 0xfb, 0x90, 0x00]);

function mp3Cbr(audioBytes: number, id3 = true): Buffer {
  const tag = Buffer.alloc(20);
  tag.write('ID3', 0, 'latin1');
  tag[3] = 4;
  tag[9] = 10; // 10 bytes of tag body
  const audio = Buffer.alloc(audioBytes);
  MP3_HEADER.copy(audio, 0);
  return Buffer.concat([id3 ? tag : Buffer.alloc(0), audio]);
}

function mp3Xing(frames: number): Buffer {
  const frame = Buffer.alloc(417);
  MP3_HEADER.copy(frame, 0);
  frame.write('Xing', 4 + 32, 'latin1');
  frame.writeUInt32BE(1, 4 + 32 + 4);
  frame.writeUInt32BE(frames, 4 + 32 + 8);
  return Buffer.concat([frame, Buffer.alloc(5000)]);
}

function box(type: string, ...children: Buffer[]): Buffer {
  const body = Buffer.concat(children);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, body]);
}

function m4a(seconds: number, moovLast = false): Buffer {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(seconds * 1000, 16);
  const ftyp = box('ftyp', Buffer.from('M4A \0\0\0\0', 'latin1'));
  const moov = box('moov', box('mvhd', mvhd));
  const mdat = box('mdat', Buffer.alloc(2000));
  return Buffer.concat(moovLast ? [ftyp, mdat, moov] : [ftyp, moov, mdat]);
}

describe('audioDurationMs', () => {
  it('reads WAV, FLAC, Ogg Vorbis and Opus', async () => {
    expect(await audioDurationMs(bufferSource(wav(3)), 'wav')).toBe(3000);
    expect(await audioDurationMs(bufferSource(flac(44100 * 125, 44100)), 'flac')).toBe(125_000);
    expect(await audioDurationMs(bufferSource(opus(42)), 'opus')).toBe(42_000);
    expect(await audioDurationMs(bufferSource(vorbis(7)), 'ogg')).toBe(7000);
  });

  it('reads MP3 from a Xing header, or estimates a constant bitrate', async () => {
    expect(mp3FrameAt(MP3_HEADER, 0)).toMatchObject({ version: 1, layer: 3, bitrateKbps: 128, sampleRate: 44100, samplesPerFrame: 1152 });
    expect(await audioDurationMs(bufferSource(mp3Xing(1000)), 'mp3')).toBe(Math.round((1000 * 1152 * 1000) / 44100));
    // 128 kbps = 16000 bytes a second
    expect(await audioDurationMs(bufferSource(mp3Cbr(16000 * 4)), 'mp3')).toBe(4000);
  });

  it('reads MP4/M4A wherever the moov box is', async () => {
    expect(await audioDurationMs(bufferSource(m4a(95)), 'm4a')).toBe(95_000);
    expect(await audioDurationMs(bufferSource(m4a(95, true)), 'm4a')).toBe(95_000);
  });

  it('gives null for formats it does not read and for garbage', async () => {
    expect(await audioDurationMs(bufferSource(Buffer.alloc(100)), 'aac')).toBeNull();
    expect(await audioDurationMs(bufferSource(Buffer.alloc(100)), 'webm')).toBeNull();
    for (const ext of ['wav', 'flac', 'ogg', 'mp3', 'm4a']) expect(await audioDurationMs(bufferSource(Buffer.from('not audio at all')), ext)).toBeNull();
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('fileDurationMs on files ffmpeg made', () => {
  it('agrees with the real length within 100 ms', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-dur-'));
    try {
      for (const ext of ['mp3', 'ogg', 'opus', 'wav', 'flac', 'm4a']) {
        const file = path.join(dir, `tone.${ext}`);
        const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3.5', file]);
        if (r.status !== 0) continue; // an encoder this ffmpeg lacks
        const ms = await fileDurationMs(file);
        expect(ms, ext).not.toBeNull();
        expect(Math.abs((ms as number) - 3500), ext).toBeLessThan(100);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
