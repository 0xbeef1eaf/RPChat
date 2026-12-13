/**
 * Blurred and downsized copies of pictures (and stills of videos) for `sdk.widgets` pages:
 * `{{asset:home:images/a.png?blur=24&maxSize=256}}` and `sdk.widgets.assetUrl(ref, { blur, maxSize })`.
 *
 * The server makes them so a widget never receives the full file (a teaser stays a teaser). Each
 * variant is a JPEG cached under `<cacheDir>/<sha256 of the source>-b<blur>-s<size>.jpg`, so the same
 * picture asked for again — by any character, after a restart — is not made twice.
 *
 * Pictures are decoded with pure-JS codecs (PNG, JPEG); other formats have no variant. A video's
 * variant is a still from its first second, taken with `ffmpeg` when it is on PATH (the server
 * ships without it, so without ffmpeg videos have no variant).
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import type { WidgetVariant } from '@rp/shared';
import { widgetVariantKey } from '@rp/shared';

/** Sources bigger than this are not decoded (a picture this big is not a feed post). */
export const VARIANT_SOURCE_MAX_BYTES = 50 * 1024 * 1024;
/** Decoded pixels at most (≈ 8K × 5K). */
const VARIANT_SOURCE_MAX_PIXELS = 40_000_000;
const JPEG_QUALITY = 82;
const FFMPEG_TIMEOUT_MS = 30_000;
/** Cached variants kept at most; the oldest go first. */
const CACHE_MAX_FILES = 2000;

export interface RgbaImage {
  width: number;
  height: number;
  /** RGBA, 4 bytes a pixel. */
  data: Uint8Array;
}

/** Pure: a PNG or JPEG decoded; undefined for any other format or a corrupt file. */
export function decodeImage(buf: Uint8Array): RgbaImage | undefined {
  try {
    if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
      const png = PNG.sync.read(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
      return { width: png.width, height: png.height, data: new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.byteLength) };
    }
    if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: VARIANT_SOURCE_MAX_PIXELS / 1e6, maxMemoryUsageInMB: 512 });
      return { width: img.width, height: img.height, data: img.data };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Pure: `img` scaled so its longer side is at most `size` (never up), each output pixel the
 * average of the source pixels it covers, and its alpha flattened onto black.
 */
export function fitImage(img: RgbaImage, size: number): RgbaImage {
  const scale = Math.min(1, size / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy0 = Math.floor((y * img.height) / h);
    const sy1 = Math.max(sy0 + 1, Math.floor(((y + 1) * img.height) / h));
    for (let x = 0; x < w; x++) {
      const sx0 = Math.floor((x * img.width) / w);
      const sx1 = Math.max(sx0 + 1, Math.floor(((x + 1) * img.width) / w));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        let i = (sy * img.width + sx0) * 4;
        for (let sx = sx0; sx < sx1; sx++, i += 4) {
          const a = img.data[i + 3]! / 255;
          r += img.data[i]! * a;
          g += img.data[i + 1]! * a;
          b += img.data[i + 2]! * a;
          n++;
        }
      }
      const o = (y * w + x) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return { width: w, height: h, data: out };
}

/** Box sizes whose three passes approximate a gaussian of std dev `sigma` (Kutskir's method). */
function gaussBoxes(sigma: number): number[] {
  const n = 3;
  const wIdeal = Math.sqrt((12 * sigma * sigma) / n + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  return Array.from({ length: n }, (_, i) => (i < m ? wl : wu));
}

function boxPass(src: Uint8Array, dst: Uint8Array, w: number, h: number, r: number, horizontal: boolean): void {
  const len = horizontal ? w : h;
  const lines = horizontal ? h : w;
  const step = horizontal ? 4 : w * 4;
  const span = 2 * r + 1;
  for (let line = 0; line < lines; line++) {
    const base = horizontal ? line * w * 4 : line * 4;
    for (let c = 0; c < 3; c++) {
      const at = (k: number): number => src[base + Math.min(len - 1, Math.max(0, k)) * step + c]!;
      let acc = 0;
      for (let k = -r; k <= r; k++) acc += at(k);
      for (let k = 0; k < len; k++) {
        dst[base + k * step + c] = Math.round(acc / span);
        acc += at(k + r + 1) - at(k - r);
      }
    }
    for (let k = 0; k < len; k++) dst[base + k * step + 3] = 255;
  }
}

/** Pure: `img` blurred with std dev `sigma` px (edges clamped), as CSS `blur()` does. */
export function blurImage(img: RgbaImage, sigma: number): RgbaImage {
  if (sigma <= 0) return img;
  const a = Uint8Array.from(img.data);
  const b = new Uint8Array(a.length);
  for (const box of gaussBoxes(sigma)) {
    const r = (box - 1) / 2;
    boxPass(a, b, img.width, img.height, r, true);
    boxPass(b, a, img.width, img.height, r, false);
  }
  return { width: img.width, height: img.height, data: a };
}

/** Pure: the variant of a decoded picture, as JPEG bytes. */
export function renderVariant(img: RgbaImage, v: WidgetVariant): Uint8Array {
  const fitted = blurImage(fitImage(img, v.size), v.blur);
  const encoded = jpeg.encode({ width: fitted.width, height: fitted.height, data: fitted.data }, JPEG_QUALITY);
  return new Uint8Array(encoded.data.buffer, encoded.data.byteOffset, encoded.data.byteLength);
}

/** Runs ffmpeg with `args`; rejects on failure. */
export type FfmpegRunner = (args: string[], timeoutMs: number) => Promise<void>;

export interface WidgetVariantsOptions {
  cacheDir: string;
  /** ffmpeg, for stills of videos; undefined when it is not on PATH. Default: looked up on PATH. */
  ffmpeg?: FfmpegRunner | null;
  logger?: { warn(msg: string, ...rest: unknown[]): void };
}

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, name);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch {
      /* next */
    }
  }
  return undefined;
}

function systemFfmpeg(): FfmpegRunner | undefined {
  const bin = onPath('ffmpeg');
  if (!bin) return undefined;
  return (args, timeoutMs) =>
    new Promise<void>((resolve, reject) => {
      execFile(bin, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err) => (err ? reject(err) : resolve()));
    });
}

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg']);

export class WidgetVariants {
  private readonly ffmpeg: FfmpegRunner | undefined;
  private readonly inflight = new Map<string, Promise<string | undefined>>();
  /** sha256 of a source by `<file>|<size>|<mtime>`, so a video is not hashed again on every request. */
  private readonly shas = new Map<string, string>();
  private writes = 0;

  constructor(private readonly opts: WidgetVariantsOptions) {
    this.ffmpeg = opts.ffmpeg === undefined ? systemFfmpeg() : (opts.ffmpeg ?? undefined);
  }

  /** Whether a source of this type can have a variant here: PNG and JPEG always, a video with ffmpeg. */
  canMake(mime: string): boolean {
    return IMAGE_MIMES.has(mime) || (mime.startsWith('video/') && this.ffmpeg !== undefined);
  }

  /** The cached variant of `source` (made now if need be); undefined when it cannot be made. */
  async file(source: string, mime: string, v: WidgetVariant): Promise<{ file: string; size: number; mime: string } | undefined> {
    if (!this.canMake(mime)) return undefined;
    let stat: fs.Stats;
    try {
      stat = await fs.promises.stat(source);
    } catch {
      return undefined;
    }
    if (!stat.isFile() || (!mime.startsWith('video/') && stat.size > VARIANT_SOURCE_MAX_BYTES)) return undefined;
    const sha = await this.sha(source, stat);
    const key = `${sha}-${widgetVariantKey(v)}`;
    const target = path.join(this.opts.cacheDir, `${key}.jpg`);
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.make(source, mime, v, target).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    const made = await pending;
    if (!made) return undefined;
    const size = (await fs.promises.stat(made)).size;
    return { file: made, size, mime: 'image/jpeg' };
  }

  private async sha(file: string, stat: fs.Stats): Promise<string> {
    const id = `${file}|${stat.size}|${stat.mtimeMs}`;
    const known = this.shas.get(id);
    if (known) return known;
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      fs.createReadStream(file)
        .on('data', (c) => hash.update(c))
        .on('end', () => resolve())
        .on('error', reject);
    });
    const sha = hash.digest('hex');
    if (this.shas.size > 5000) this.shas.clear();
    this.shas.set(id, sha);
    return sha;
  }

  private async make(source: string, mime: string, v: WidgetVariant, target: string): Promise<string | undefined> {
    if (fs.existsSync(target)) {
      const now = new Date();
      await fs.promises.utimes(target, now, now).catch(() => undefined);
      return target;
    }
    await fs.promises.mkdir(this.opts.cacheDir, { recursive: true });
    const tmpBase = path.join(this.opts.cacheDir, `.${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      let bytes: Uint8Array;
      if (mime.startsWith('video/')) {
        const still = `${tmpBase}.png`;
        try {
          if (!(await this.still(source, still))) return undefined;
          bytes = await fs.promises.readFile(still);
        } finally {
          await fs.promises.rm(still, { force: true });
        }
      } else {
        bytes = await fs.promises.readFile(source);
      }
      const img = decodeImage(bytes);
      if (!img || img.width * img.height > VARIANT_SOURCE_MAX_PIXELS) return undefined;
      const out = renderVariant(img, v);
      const tmp = `${tmpBase}.jpg`;
      await fs.promises.writeFile(tmp, out);
      await fs.promises.rename(tmp, target);
      if (++this.writes % 50 === 0) void this.prune();
      return target;
    } catch (err) {
      this.opts.logger?.warn(`[widgets] could not make a variant of ${path.basename(source)}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** A PNG still from the first second of a video (the very first frame of a shorter one). */
  private async still(video: string, out: string): Promise<boolean> {
    const run = this.ffmpeg;
    if (!run) return false;
    for (const at of ['0.5', '0']) {
      try {
        await run(['-v', 'error', '-y', '-ss', at, '-i', video, '-frames:v', '1', '-f', 'image2', '-c:v', 'png', out], FFMPEG_TIMEOUT_MS);
        if (fs.existsSync(out) && fs.statSync(out).size > 0) return true;
      } catch {
        /* try the first frame */
      }
    }
    return false;
  }

  private async prune(): Promise<void> {
    try {
      const names = (await fs.promises.readdir(this.opts.cacheDir)).filter((n) => n.endsWith('.jpg') && !n.startsWith('.'));
      if (names.length <= CACHE_MAX_FILES) return;
      const aged = await Promise.all(names.map(async (n) => ({ n, t: (await fs.promises.stat(path.join(this.opts.cacheDir, n))).mtimeMs })));
      aged.sort((a, b) => a.t - b.t);
      for (const { n } of aged.slice(0, aged.length - CACHE_MAX_FILES)) await fs.promises.rm(path.join(this.opts.cacheDir, n), { force: true });
    } catch {
      /* best effort */
    }
  }
}
