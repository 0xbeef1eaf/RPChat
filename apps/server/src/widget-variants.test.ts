import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import { afterEach, describe, expect, it } from 'vitest';
import { WidgetVariants, blurImage, decodeImage, fitImage } from './widget-variants.js';

/** A PNG with a hard black/white edge down the middle, `w` × `h`. */
function edgePng(w: number, h: number): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const v = x < w / 2 ? 0 : 255;
      png.data[i] = v;
      png.data[i + 1] = v;
      png.data[i + 2] = v;
      png.data[i + 3] = 255;
    }
  return PNG.sync.write(png);
}

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-variants-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('variant image pipeline', () => {
  it('fits a picture inside maxSize without upscaling, keeping its shape', () => {
    const img = decodeImage(edgePng(400, 200))!;
    expect(fitImage(img, 100)).toMatchObject({ width: 100, height: 50 });
    expect(fitImage(img, 1000)).toMatchObject({ width: 400, height: 200 });
  });

  it('blurs a hard edge into a ramp, and leaves flat areas as they are', () => {
    const img = decodeImage(edgePng(64, 4))!;
    const blurred = blurImage(img, 4);
    const at = (x: number) => blurred.data[(1 * 64 + x) * 4]!;
    expect(at(0)).toBe(0);
    expect(at(63)).toBe(255);
    expect(at(31)).toBeGreaterThan(40);
    expect(at(32)).toBeLessThan(215);
    expect(blurImage(img, 0)).toBe(img);
  });

  it('reads PNG and JPEG, nothing else', () => {
    expect(decodeImage(edgePng(8, 8))).toMatchObject({ width: 8, height: 8 });
    const j = jpeg.encode({ width: 4, height: 4, data: Buffer.alloc(64, 200) }, 90).data;
    expect(decodeImage(j)).toMatchObject({ width: 4, height: 4 });
    expect(decodeImage(Buffer.from('GIF89a......'))).toBeUndefined();
  });
});

describe('WidgetVariants', () => {
  it('makes a JPEG variant once per source sha and options, and reuses it', async () => {
    const dir = tmp();
    const src = path.join(dir, 'a.png');
    fs.writeFileSync(src, edgePng(600, 300));
    const cacheDir = path.join(dir, 'cache');
    const variants = new WidgetVariants({ cacheDir, ffmpeg: null });
    const one = (await variants.file(src, 'image/png', { blur: 12, size: 128 }))!;
    expect(one.mime).toBe('image/jpeg');
    const decoded = jpeg.decode(fs.readFileSync(one.file));
    expect([decoded.width, decoded.height]).toEqual([128, 64]);
    expect(path.basename(one.file)).toMatch(/^[a-f0-9]{64}-b12-s128\.jpg$/);
    const before = fs.statSync(one.file).ino;
    // Asked again (here or by a fresh server on the same cache): the same file, not made again.
    expect((await variants.file(src, 'image/png', { blur: 12, size: 128 }))!.file).toBe(one.file);
    expect((await new WidgetVariants({ cacheDir, ffmpeg: null }).file(src, 'image/png', { blur: 12, size: 128 }))!.file).toBe(one.file);
    expect(fs.statSync(one.file).ino).toBe(before);
    // A copy of the same picture under another name shares the variant; other options do not.
    const copy = path.join(dir, 'b.png');
    fs.copyFileSync(src, copy);
    expect((await variants.file(copy, 'image/png', { blur: 12, size: 128 }))!.file).toBe(one.file);
    const other = (await variants.file(src, 'image/png', { blur: 0, size: 64 }))!;
    expect(other.file).not.toBe(one.file);
    expect(fs.readdirSync(cacheDir).sort()).toHaveLength(2);
    // Concurrent asks for a new variant make it once.
    const [x, y] = await Promise.all([variants.file(src, 'image/png', { blur: 3, size: 99 }), variants.file(src, 'image/png', { blur: 3, size: 99 })]);
    expect(x!.file).toBe(y!.file);
    expect(fs.readdirSync(cacheDir)).toHaveLength(3);
  });

  it('has no variant for other picture formats, missing files, or videos without ffmpeg', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.gif'), 'GIF89a');
    fs.writeFileSync(path.join(dir, 'v.mp4'), 'not really');
    const variants = new WidgetVariants({ cacheDir: path.join(dir, 'cache'), ffmpeg: null });
    expect(variants.canMake('image/gif')).toBe(false);
    expect(variants.canMake('video/mp4')).toBe(false);
    expect(await variants.file(path.join(dir, 'a.gif'), 'image/gif', { blur: 4, size: 64 })).toBeUndefined();
    expect(await variants.file(path.join(dir, 'v.mp4'), 'video/mp4', { blur: 4, size: 64 })).toBeUndefined();
    expect(await variants.file(path.join(dir, 'gone.png'), 'image/png', { blur: 4, size: 64 })).toBeUndefined();
  });

  it("makes a video's variant from a still ffmpeg takes, blurred and downsized", async () => {
    const dir = tmp();
    const video = path.join(dir, 'v.mp4');
    fs.writeFileSync(video, 'mp4 bytes');
    const calls: string[][] = [];
    const variants = new WidgetVariants({
      cacheDir: path.join(dir, 'cache'),
      ffmpeg: async (args) => {
        calls.push(args);
        fs.writeFileSync(args.at(-1)!, edgePng(320, 180));
      },
    });
    expect(variants.canMake('video/mp4')).toBe(true);
    const got = (await variants.file(video, 'video/mp4', { blur: 24, size: 160 }))!;
    const decoded = jpeg.decode(fs.readFileSync(got.file));
    expect([decoded.width, decoded.height]).toEqual([160, 90]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.arrayContaining(['-i', video, '-frames:v', '1']));
    // No stray stills left behind.
    expect(fs.readdirSync(path.join(dir, 'cache'))).toEqual([path.basename(got.file)]);
  });
});
