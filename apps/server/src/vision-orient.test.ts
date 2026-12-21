/**
 * Pictures reach the vision model upright: the EXIF orientation of a JPEG is applied before it is
 * scaled and re-encoded, and nothing of the EXIF is left. The real ffmpeg runs when it is on PATH.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext, AppSettings } from '@rp/shared';
import { exifOrientation, orientBitmap } from '@rp/core';
import { ServerFilesStore, ServerVisionHandler, type ServerLook } from './remote-handlers.js';
import { downscaleArgs, ffmpegDownscaler, orientationFilters, orientationToApply } from './vision-image.js';

const ctx = { packId: 'p', characterId: 'maddy', sessionId: 's1', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } } as unknown as ActionContext;
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

/** A little-endian TIFF whose IFD0 holds Make, Model and Orientation. */
function exifTiff(orientation: number): Buffer {
  const make = Buffer.from('Google\0', 'latin1');
  const model = Buffer.from('Pixel 9\0', 'latin1');
  const entries = 3;
  const ifdSize = 2 + entries * 12 + 4;
  const dataAt = 8 + ifdSize;
  const buf = Buffer.alloc(dataAt + make.length + model.length + 1);
  buf.write('II', 0, 'latin1');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);
  buf.writeUInt16LE(entries, 8);
  let o = 10;
  const ascii = (tag: number, value: Buffer, at: number) => {
    buf.writeUInt16LE(tag, o);
    buf.writeUInt16LE(2, o + 2);
    buf.writeUInt32LE(value.length, o + 4);
    buf.writeUInt32LE(at, o + 8);
    value.copy(buf, at);
    o += 12;
  };
  ascii(0x010f, make, dataAt);
  ascii(0x0110, model, dataAt + make.length);
  buf.writeUInt16LE(0x0112, o);
  buf.writeUInt16LE(3, o + 2);
  buf.writeUInt32LE(1, o + 4);
  buf.writeUInt16LE(orientation, o + 8);
  return buf;
}

/** `jpeg` with an APP1 Exif segment (carrying `orientation`) inserted right after SOI. */
function withOrientation(jpeg: Buffer, orientation: number): Buffer {
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff(orientation)]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1, 0);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
}

/** A bare JPEG header (SOI, SOF0 of w×h, EOI): enough for `meta`, which never decodes pixels. */
function headerOnlyJpeg(w: number, h: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
}

// Four flat quadrants: red top-left, green top-right, blue bottom-left, white bottom-right.
const W = 64;
const H = 32;
const QUADRANTS: Array<[number, number, number]> = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]];

function quadrantBitmap(): Buffer {
  const out = Buffer.alloc(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b] = QUADRANTS[(y < H / 2 ? 0 : 2) + (x < W / 2 ? 0 : 1)]!;
      out.set([r, g, b, 255], (y * W + x) * 4);
    }
  }
  return out;
}

function ffmpeg(args: string[], input: Buffer): Buffer {
  const r = spawnSync('ffmpeg', ['-v', 'error', ...args], { input, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`ffmpeg failed: ${r.stderr.toString()}`);
  return r.stdout;
}

/** The quadrant JPEG with no EXIF at all. */
function quadrantJpeg(): Buffer {
  return ffmpeg(['-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${W}x${H}`, '-i', 'pipe:0', '-frames:v', '1', '-q:v', '2', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1'], quadrantBitmap());
}

/** Size (from the SOF) and RGBA pixels of a JPEG, decoded exactly as stored (no autorotation). */
function decode(jpeg: Buffer): { width: number; height: number; rgba: Buffer } {
  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-i', 'pipe:0'], { input: jpeg });
  const [width, height] = probe.stdout.toString().trim().split(',').map(Number) as [number, number];
  const rgba = ffmpeg(['-noautorotate', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], jpeg);
  return { width, height, rgba };
}

/** The colour at the centre of each quadrant, as the nearest of the four (JPEG is lossy). */
function quadrantsOf(img: { width: number; height: number; rgba: Buffer }): number[] {
  const at = (x: number, y: number) => {
    const i = (Math.floor(y) * img.width + Math.floor(x)) * 4;
    const px = [img.rgba[i]!, img.rgba[i + 1]!, img.rgba[i + 2]!];
    let best = 0;
    let bestD = Infinity;
    QUADRANTS.forEach((q, k) => {
      const d = q.reduce((s, v, c) => s + (v - px[c]!) ** 2, 0);
      if (d < bestD) [best, bestD] = [k, d];
    });
    return best;
  };
  const { width: w, height: h } = img;
  return [at(w / 4, h / 4), at((3 * w) / 4, h / 4), at(w / 4, (3 * h) / 4), at((3 * w) / 4, (3 * h) / 4)];
}

describe('orientation for the vision model', () => {
  it('maps every EXIF orientation to filters, and none for upright or unknown values', () => {
    expect(orientationFilters(1)).toEqual([]);
    expect(orientationFilters(0)).toEqual([]);
    expect(orientationFilters(9)).toEqual([]);
    expect(orientationFilters(3)).toEqual(['hflip', 'vflip']);
    expect(orientationFilters(6)).toEqual(['transpose=clock']);
    expect(orientationFilters(8)).toEqual(['transpose=cclock']);
    for (let o = 2; o <= 8; o++) expect(orientationFilters(o)).toHaveLength(o === 3 ? 2 : 1);
  });

  it('turns autorotation off and the picture by the tag before scaling', () => {
    const args = downscaleArgs(1024, 6);
    expect(args.indexOf('-noautorotate')).toBeLessThan(args.indexOf('-i'));
    expect(args[args.indexOf('-vf') + 1]).toBe(`transpose=clock,scale='min(iw,1024)':'min(ih,1024)':force_original_aspect_ratio=decrease`);
    expect(downscaleArgs(1024)).not.toContain('-noautorotate');
  });

  it('reads the orientation of a JPEG itself and leaves HEIF to ffmpeg', () => {
    expect(orientationToApply(withOrientation(headerOnlyJpeg(40, 20), 6))).toBe(6);
    expect(orientationToApply(headerOnlyJpeg(40, 20))).toBe(1);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1')]);
    expect(orientationToApply(heic)).toBeUndefined();
  });

  describe.skipIf(!hasFfmpeg)('with ffmpeg', () => {
    const logger = { warn: () => undefined };
    for (const orientation of [3, 6, 8]) {
      it(`sends a JPEG tagged ${orientation} upright, scaled, and without EXIF`, async () => {
        const tagged = withOrientation(quadrantJpeg(), orientation);
        expect(exifOrientation(tagged)).toBe(orientation);
        const small = await ffmpegDownscaler(logger)(tagged, 32);
        expect(small?.mime).toBe('image/jpeg');
        const out = small!.data;

        const turned = orientation >= 5;
        const img = decode(out);
        expect([img.width, img.height]).toEqual(turned ? [16, 32] : [32, 16]);
        const expected = orientBitmap(quadrantBitmap(), W, H, orientation);
        expect(quadrantsOf(img)).toEqual(quadrantsOf({ width: expected.width, height: expected.height, rgba: expected.data }));

        expect(out.includes(Buffer.from('Exif\0\0', 'latin1'))).toBe(false);
        expect(exifOrientation(out)).toBe(1);
      });
    }

    it('leaves an untagged JPEG as it is', async () => {
      const small = await ffmpegDownscaler(logger)(quadrantJpeg(), 1024);
      const img = decode(small!.data);
      expect([img.width, img.height]).toEqual([W, H]);
      expect(quadrantsOf(img)).toEqual([0, 1, 2, 3]);
    });
  });
});

describe('sdk.vision.meta on the server', () => {
  let dir: string;
  let files: ServerFilesStore;
  const look: ServerLook = async () => ({ description: 'unused' });
  const settings = async () => ({ vision: { localOnly: false, maxImagePx: 1024 } }) as unknown as AppSettings;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-vision-meta-'));
    files = new ServerFilesStore(path.join(dir, 'chars'));
    const home = path.join(files.homeDir('p/maddy'), 'companion');
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'side.jpg'), withOrientation(headerOnlyJpeg(1920, 1080), 6));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is callable, and reports the size as displayed', async () => {
    const handler = new ServerVisionHandler({ packRoot: () => undefined, files, look, settings });
    const meta = await handler.invoke('meta', ['home:companion/side.jpg'], ctx);
    expect(meta).toMatchObject({ width: 1080, height: 1920, camera: 'Google Pixel 9', stripped: false, takenAt: null, gps: null });
    // An AssetRef (as sdk.phone.capture and sdk.camera return) works too.
    await expect(handler.invoke('meta', [{ source: 'home', path: 'companion/side.jpg' }], ctx)).resolves.toMatchObject({ width: 1080, height: 1920 });
  });

  it('says what is missing', async () => {
    const handler = new ServerVisionHandler({ packRoot: () => undefined, files, look, settings });
    await expect(handler.invoke('meta', ['home:companion/nope.jpg'], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(handler.invoke('meta', [], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
