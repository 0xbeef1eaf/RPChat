import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bufferSource, readFileMediaMeta, readMediaMeta } from './media-meta.js';
import { LUNA_DIR } from './test/helpers.js';

// --- binary fixture builders ---------------------------------------------------------------------

function tiffOrientationBlock(orientation: number): Buffer {
  const buf = Buffer.alloc(26);
  buf.write('II', 0, 'latin1');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  buf.writeUInt16LE(1, 8); // 1 IFD0 entry
  buf.writeUInt16LE(0x0112, 10); // Orientation
  buf.writeUInt16LE(3, 12); // SHORT
  buf.writeUInt32LE(1, 14); // count
  buf.writeUInt16LE(orientation, 18);
  return buf;
}

function pngBuf(width: number, height: number, orientation?: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  const parts = [sig, ihdr];
  if (orientation !== undefined) {
    const tiff = tiffOrientationBlock(orientation);
    const chunk = Buffer.alloc(12 + tiff.length);
    chunk.writeUInt32BE(tiff.length, 0);
    chunk.write('eXIf', 4, 'latin1');
    tiff.copy(chunk, 8);
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function jpegBuf(width: number, height: number, orientation?: number, padBeforeSof = 0): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])];
  if (orientation !== undefined) {
    const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiffOrientationBlock(orientation)]);
    const seg = Buffer.alloc(4);
    seg.writeUInt16BE(0xffe1, 0);
    seg.writeUInt16BE(body.length + 2, 2);
    parts.push(seg, body);
  }
  if (padBeforeSof > 0) {
    // Large APP2 segment (e.g., ICC profile) to ensure incremental ByteSource scanning reaches SOF.
    const seg = Buffer.alloc(4 + padBeforeSof);
    seg.writeUInt16BE(0xffe2, 0);
    seg.writeUInt16BE(padBeforeSof + 2, 2);
    parts.push(seg);
  }
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  parts.push(sof, Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}

function bmpBuf(width: number, height: number, dibSize = 40): Buffer {
  const buf = Buffer.alloc(Math.max(26, 14 + dibSize));
  buf.write('BM', 0, 'latin1');
  buf.writeUInt32LE(dibSize, 14);
  if (dibSize === 12) {
    buf.writeUInt16LE(width, 18);
    buf.writeUInt16LE(height, 20);
  } else {
    buf.writeInt32LE(width, 18);
    buf.writeInt32LE(height, 22);
  }
  return buf;
}

function isoBox(type: string, ...children: Buffer[]): Buffer {
  const body = Buffer.concat(children);
  const h = Buffer.alloc(8);
  h.writeUInt32BE(8 + body.length, 0);
  h.write(type, 4, 'latin1');
  return Buffer.concat([h, body]);
}

function avifBuf(width: number, height: number, irotVal?: number): Buffer {
  const ftyp = isoBox('ftyp', Buffer.from('avif\0\0\0\0mif1', 'latin1'));
  const pitm = isoBox('pitm', Buffer.from([0, 0, 0, 0, 0, 1]));
  const ispeBody = Buffer.alloc(12);
  ispeBody.writeUInt32BE(width, 4);
  ispeBody.writeUInt32BE(height, 8);
  const props: Buffer[] = [isoBox('ispe', ispeBody)];
  if (irotVal !== undefined) props.push(isoBox('irot', Buffer.from([irotVal & 3])));
  const ipco = isoBox('ipco', ...props);
  // ipma v0, flags 0, 1 item (id 1), prop indices 1 (and 2 if irot)
  const ipmaBody = Buffer.from([0, 0, 0, 0, 0, 0, 0, 1, 0, 1, props.length, 1, ...(props.length > 1 ? [2] : [])]);
  const ipma = isoBox('ipma', ipmaBody);
  const iprp = isoBox('iprp', ipco, ipma);
  const meta = isoBox('meta', Buffer.alloc(4), pitm, iprp);
  return Buffer.concat([ftyp, meta]);
}

function mp4VideoBuf(opts: { width: number; height: number; seconds: number; rotated90?: boolean; moovLast?: boolean; stsdOnly?: boolean }): Buffer {
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12); // timescale
  mvhd.writeUInt32BE(Math.round(opts.seconds * 1000), 16);

  const tkhd = Buffer.alloc(84);
  // Identity matrix (0x00010000 on a, d) or 90-degree rotation (0x00010000 on b, -0x00010000 on c).
  if (opts.rotated90) {
    tkhd.writeInt32BE(0x00010000, 44); // b
    tkhd.writeInt32BE(-0x00010000, 52); // c
  } else {
    tkhd.writeInt32BE(0x00010000, 40); // a
    tkhd.writeInt32BE(0x00010000, 56); // d
  }
  tkhd.writeInt32BE(0x40000000, 72); // w
  if (!opts.stsdOnly) {
    tkhd.writeUInt32BE(opts.width * 65536, 76);
    tkhd.writeUInt32BE(opts.height * 65536, 80);
  }

  const hdlr = Buffer.alloc(24);
  hdlr.write('vide', 8, 'latin1');

  const stsd = Buffer.alloc(44);
  stsd.writeUInt32BE(1, 4); // entry_count
  stsd.writeUInt32BE(36, 8); // entry size
  stsd.write('avc1', 12, 'latin1');
  stsd.writeUInt16BE(opts.width, 40);
  stsd.writeUInt16BE(opts.height, 42);

  const mdia = isoBox('mdia', isoBox('hdlr', hdlr), isoBox('minf', isoBox('stbl', isoBox('stsd', stsd))));
  const trak = isoBox('trak', isoBox('tkhd', tkhd), mdia);
  const moov = isoBox('moov', isoBox('mvhd', mvhd), trak);
  const ftyp = isoBox('ftyp', Buffer.from('isom\0\0\0\0', 'latin1'));
  const mdat = isoBox('mdat', Buffer.alloc(512));
  return Buffer.concat(opts.moovLast ? [ftyp, mdat, moov] : [ftyp, moov, mdat]);
}

function ebmlVintSize(n: number): Buffer {
  if (n < 0x7f) return Buffer.from([0x80 | n]);
  if (n < 0x3fff) return Buffer.from([0x40 | (n >> 8), n & 0xff]);
  return Buffer.from([0x20 | (n >> 16), (n >> 8) & 0xff, n & 0xff]);
}

function ebmlEl(idBytes: number[], body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(idBytes), ebmlVintSize(body.length), body]);
}

function ebmlUint(n: number): Buffer {
  if (n <= 0xff) return Buffer.from([n]);
  if (n <= 0xffff) return Buffer.from([(n >> 8) & 0xff, n & 0xff]);
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n, 0);
  return b;
}

function webmBuf(width: number, height: number, durationMs: number, lateViaSeekHead = false): Buffer {
  const header = ebmlEl([0x1a, 0x45, 0xdf, 0xa3], ebmlEl([0x42, 0x82], Buffer.from('webm', 'latin1')));
  const dur = Buffer.alloc(8);
  dur.writeDoubleBE(durationMs, 0);
  const info = ebmlEl([0x15, 0x49, 0xa9, 0x66], Buffer.concat([ebmlEl([0x2a, 0xd7, 0xb1], ebmlUint(1_000_000)), ebmlEl([0x44, 0x89], dur)]));
  const video = ebmlEl([0xe0], Buffer.concat([ebmlEl([0xb0], ebmlUint(width)), ebmlEl([0xba], ebmlUint(height))]));
  const track = ebmlEl([0xae], Buffer.concat([ebmlEl([0x83], Buffer.from([1])), video]));
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], track);

  if (!lateViaSeekHead) {
    const seg = ebmlEl([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, tracks]));
    return Buffer.concat([header, seg]);
  }
  const cluster = ebmlEl([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(32));
  // Build SeekHead with exact positions relative to Segment body start.
  const makeSeekHead = (infoPos: number, tracksPos: number): Buffer =>
    ebmlEl(
      [0x11, 0x4d, 0x9b, 0x74],
      Buffer.concat([
        ebmlEl([0x4d, 0xbb], Buffer.concat([ebmlEl([0x53, 0xab], Buffer.from([0x15, 0x49, 0xa9, 0x66])), ebmlEl([0x53, 0xac], ebmlUint(infoPos))])),
        ebmlEl([0x4d, 0xbb], Buffer.concat([ebmlEl([0x53, 0xab], Buffer.from([0x16, 0x54, 0xae, 0x6b])), ebmlEl([0x53, 0xac], ebmlUint(tracksPos))])),
      ]),
    );
  const dummyLen = makeSeekHead(100, 200).length;
  const infoPos = dummyLen + cluster.length;
  const tracksPos = infoPos + info.length;
  const seekHead = makeSeekHead(infoPos, tracksPos);
  const seg = ebmlEl([0x18, 0x53, 0x80, 0x67], Buffer.concat([seekHead, cluster, info, tracks]));
  return Buffer.concat([header, seg]);
}

function adtsAacBuf(frameCount: number, sampleRateIdx = 4 /* 44100 Hz */): Buffer {
  const frameLen = 32;
  const frame = Buffer.alloc(frameLen);
  frame[0] = 0xff;
  frame[1] = 0xf1; // MPEG-4, no CRC
  frame[2] = (1 << 6) | (sampleRateIdx << 2);
  frame[3] = (2 << 6) | ((frameLen >> 11) & 3);
  frame[4] = (frameLen >> 3) & 0xff;
  frame[5] = ((frameLen & 7) << 5) | 0x1f;
  frame[6] = 0xfc; // 1 raw data block (1024 samples)
  return Buffer.concat(Array.from({ length: frameCount }, () => frame));
}

// --- tests ---------------------------------------------------------------------------------------

describe('readMediaMeta — images', () => {
  it('reads PNG, JPEG, GIF, WebP, BMP, AVIF and SVG dimensions and applies rotation', async () => {
    expect(await readMediaMeta(bufferSource(pngBuf(800, 600)), 'image', 'png')).toEqual({ width: 800, height: 600 });
    expect(await readMediaMeta(bufferSource(pngBuf(800, 600, 6)), 'image', 'png')).toEqual({ width: 600, height: 800 });

    expect(await readMediaMeta(bufferSource(jpegBuf(1920, 1080)), 'image', 'jpg')).toEqual({ width: 1920, height: 1080 });
    expect(await readMediaMeta(bufferSource(jpegBuf(4032, 3024, 6)), 'image', 'jpeg')).toEqual({ width: 3024, height: 4032 });
    // Large APP2 segment before SOF still resolves cleanly via ByteSource.
    expect(await readMediaMeta(bufferSource(jpegBuf(1024, 768, undefined, 40_000)), 'image', 'jpg')).toEqual({ width: 1024, height: 768 });

    expect(await readMediaMeta(bufferSource(Buffer.from('GIF89a\x40\x01\xf0\x00', 'latin1')), 'image', 'gif')).toEqual({ width: 320, height: 240 });

    const webpX = Buffer.alloc(30);
    webpX.write('RIFF', 0, 'latin1');
    webpX.writeUInt32LE(22, 4);
    webpX.write('WEBPVP8X', 8, 'latin1');
    webpX.writeUInt32LE(10, 16);
    webpX.writeUIntLE(1919, 24, 3);
    webpX.writeUIntLE(1079, 27, 3);
    expect(await readMediaMeta(bufferSource(webpX), 'image', 'webp')).toEqual({ width: 1920, height: 1080 });

    const webpL = Buffer.alloc(25);
    webpL.write('RIFF', 0, 'latin1');
    webpL.writeUInt32LE(17, 4);
    webpL.write('WEBPVP8L', 8, 'latin1');
    webpL.writeUInt32LE(5, 16);
    webpL[20] = 0x2f;
    webpL.writeUInt32LE(((255 & 0x3fff) << 14) | (511 & 0x3fff), 21);
    expect(await readMediaMeta(bufferSource(webpL), 'image', 'webp')).toEqual({ width: 512, height: 256 });

    expect(await readMediaMeta(bufferSource(bmpBuf(640, 480)), 'image', 'bmp')).toEqual({ width: 640, height: 480 });
    expect(await readMediaMeta(bufferSource(bmpBuf(640, -480)), 'image', 'bmp')).toEqual({ width: 640, height: 480 });
    expect(await readMediaMeta(bufferSource(bmpBuf(120, 80, 12)), 'image', 'bmp')).toEqual({ width: 120, height: 80 });

    expect(await readMediaMeta(bufferSource(avifBuf(1600, 900)), 'image', 'avif')).toEqual({ width: 1600, height: 900 });
    expect(await readMediaMeta(bufferSource(avifBuf(1600, 900, 1)), 'image', 'avif')).toEqual({ width: 900, height: 1600 });

    expect(await readMediaMeta(bufferSource(Buffer.from('<svg width="200px" height="100px"></svg>')), 'image', 'svg')).toEqual({ width: 200, height: 100 });
    expect(await readMediaMeta(bufferSource(Buffer.from('<!-- <svg width="1"> --><svg viewBox="0 0 400 300"></svg>')), 'image', 'svg')).toEqual({ width: 400, height: 300 });
    expect(await readMediaMeta(bufferSource(Buffer.from('<svg width="100%" height="200" viewBox="0 0 800 400"></svg>')), 'image', 'svg')).toEqual({ width: 400, height: 200 });
    expect(await readMediaMeta(bufferSource(Buffer.from('<svg width="2in" height="72pt"></svg>')), 'image', 'svg')).toEqual({ width: 192, height: 96 });
  });

  it('never reports durationMs on images and survives garbage', async () => {
    const img = await readMediaMeta(bufferSource(pngBuf(64, 64)), 'image', 'png');
    expect(img).not.toHaveProperty('durationMs');
    expect(await readMediaMeta(bufferSource(Buffer.from('not an image')), 'image', 'png')).toEqual({});
    expect(await readMediaMeta(bufferSource(Buffer.from('plain text')), 'text', 'txt')).toEqual({});
  });
});

describe('readMediaMeta — video and audio', () => {
  it('reads MP4/MOV dimensions (including 90° rotation and stsd fallback) and duration', async () => {
    expect(await readMediaMeta(bufferSource(mp4VideoBuf({ width: 1920, height: 1080, seconds: 12.5 })), 'video', 'mp4')).toEqual({
      width: 1920,
      height: 1080,
      durationMs: 12_500,
    });
    expect(await readMediaMeta(bufferSource(mp4VideoBuf({ width: 1920, height: 1080, seconds: 5, rotated90: true, moovLast: true })), 'video', 'mov')).toEqual({
      width: 1080,
      height: 1920,
      durationMs: 5000,
    });
    expect(await readMediaMeta(bufferSource(mp4VideoBuf({ width: 640, height: 360, seconds: 2, stsdOnly: true })), 'video', 'mp4')).toEqual({
      width: 640,
      height: 360,
      durationMs: 2000,
    });
  });

  it('reads WebM/MKV dimensions and duration, including late Info/Tracks via SeekHead', async () => {
    expect(await readMediaMeta(bufferSource(webmBuf(1280, 720, 4500)), 'video', 'webm')).toEqual({
      width: 1280,
      height: 720,
      durationMs: 4500,
    });
    expect(await readMediaMeta(bufferSource(webmBuf(640, 480, 3250, true)), 'video', 'mkv')).toEqual({
      width: 640,
      height: 480,
      durationMs: 3250,
    });
  });

  it('reads ADTS AAC duration and never reports dimensions on audio', async () => {
    const meta = await readMediaMeta(bufferSource(adtsAacBuf(100)), 'audio', 'aac');
    expect(meta).toEqual({ durationMs: Math.round((100 * 1024 * 1000) / 44100) });
    expect(meta).not.toHaveProperty('width');
    expect(meta).not.toHaveProperty('height');
    expect(await readMediaMeta(bufferSource(Buffer.alloc(100)), 'audio', 'aac')).toEqual({});
  });

  it('reads the real shipped Luna pack assets', async () => {
    expect(await readFileMediaMeta(path.join(LUNA_DIR, 'media/images/luna-smile.png'))).toEqual({ width: 32, height: 32 });
    expect(await readFileMediaMeta(path.join(LUNA_DIR, 'media/video/testcard.webm'))).toEqual({ width: 320, height: 240, durationMs: 2000 });
    expect(await readFileMediaMeta(path.join(LUNA_DIR, 'media/audio/chime.wav'))).toEqual({ durationMs: 600 });
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('readFileMediaMeta on real ffmpeg-generated files', () => {
  it('matches dimensions and duration across image, video and audio containers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-media-meta-'));
    try {
      for (const ext of ['png', 'jpg', 'gif', 'webp', 'bmp']) {
        const file = path.join(dir, `pic.${ext}`);
        const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=0.1', '-frames:v', '1', file]);
        if (r.status !== 0) continue;
        expect(await readFileMediaMeta(file), ext).toEqual({ width: 160, height: 90 });
      }
      for (const ext of ['mp4', 'mov', 'webm', 'mkv']) {
        const file = path.join(dir, `clip.${ext}`);
        const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=176x144:rate=10:duration=2', file]);
        if (r.status !== 0) continue;
        const meta = await readFileMediaMeta(file);
        expect(meta.width, ext).toBe(176);
        expect(meta.height, ext).toBe(144);
        expect(meta.durationMs, ext).toBeDefined();
        expect(Math.abs(meta.durationMs! - 2000), ext).toBeLessThan(200);
      }
      for (const ext of ['wav', 'mp3', 'ogg', 'opus', 'flac', 'm4a', 'aac']) {
        const file = path.join(dir, `tone.${ext}`);
        const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.5', file]);
        if (r.status !== 0) continue;
        const meta = await readFileMediaMeta(file);
        expect(meta.width, ext).toBeUndefined();
        expect(meta.height, ext).toBeUndefined();
        expect(meta.durationMs, ext).toBeDefined();
        expect(Math.abs(meta.durationMs! - 2500), ext).toBeLessThan(150);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
