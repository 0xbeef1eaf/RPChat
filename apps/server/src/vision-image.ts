/**
 * Downscaling a picture before `sdk.vision.look` sends it to the model, as the desktop does with
 * Electron's image decoder. The server has no image library, so ffmpeg does it: the bytes go in on
 * stdin and a JPEG no larger than `maxPx` on either side (never scaled up) comes out on stdout.
 * Without ffmpeg, or when it cannot decode the file, the caller sends the original bytes.
 *
 * The picture is turned upright first. For JPEG, PNG and WebP the EXIF orientation is read here
 * (`exifOrientation` in @rp/core) and applied with explicit filters, with ffmpeg's own autorotation
 * off, so the result does not depend on whether this ffmpeg build honours the tag. HEIC/HEIF carries
 * its rotation in the container (`irot`/`imir`, which the EXIF tag only repeats), so ffmpeg applies that.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { detectFormat, exifOrientation } from '@rp/core';

export const DOWNSCALE_TIMEOUT_MS = 30_000;
/** ffmpeg output larger than this is not an image we want to send; the original is used instead. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface DownscaledImage {
  data: Buffer;
  mime: 'image/jpeg';
}

export type ImageDownscaler = (bytes: Buffer, maxPx: number) => Promise<DownscaledImage | undefined>;

/** ffmpeg filters that turn a stored picture the way EXIF orientation 2..8 says it is displayed; none for 1 or unknown. */
export function orientationFilters(orientation: number): string[] {
  switch (orientation) {
    case 2: return ['hflip'];
    case 3: return ['hflip', 'vflip'];
    case 4: return ['vflip'];
    case 5: return ['transpose=cclock_flip']; // transpose: (x, y) → (y, x)
    case 6: return ['transpose=clock'];
    case 7: return ['transpose=clock_flip']; // transverse
    case 8: return ['transpose=cclock'];
    default: return [];
  }
}

/**
 * ffmpeg argv: the first frame of stdin, fit inside `maxPx`×`maxPx`, as a JPEG on stdout, with no
 * metadata. With an `orientation` (from the file's EXIF), ffmpeg's autorotation is off and the
 * picture is turned by `orientationFilters`; without one, ffmpeg's autorotation is left on.
 */
export function downscaleArgs(maxPx: number, orientation?: number): string[] {
  const px = Math.max(1, Math.round(maxPx));
  const turn = orientation === undefined ? [] : orientationFilters(orientation);
  return [
    '-v', 'error', ...(orientation === undefined ? [] : ['-noautorotate']), '-i', 'pipe:0',
    '-frames:v', '1', '-map_metadata', '-1',
    '-vf', [...turn, `scale='min(iw,${px})':'min(ih,${px})':force_original_aspect_ratio=decrease`].join(','),
    '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
  ];
}

/** The EXIF orientation applied here, or `undefined` to leave turning to ffmpeg (HEIF and other formats). */
export function orientationToApply(bytes: Buffer): number | undefined {
  const format = detectFormat(bytes);
  if (format !== 'jpeg' && format !== 'png' && format !== 'webp') return undefined;
  return exifOrientation(bytes);
}

function onPath(cmd: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => {
    if (!dir) return false;
    try {
      fs.accessSync(path.join(dir, cmd), fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** The ffmpeg downscaler; `undefined` (send the original) when ffmpeg is missing or fails. */
export function ffmpegDownscaler(logger: { warn(m: string, ...r: unknown[]): void }, has: (cmd: string) => boolean = onPath): ImageDownscaler {
  let warnedMissing = false;
  return async (bytes, maxPx) => {
    if (!has('ffmpeg')) {
      if (!warnedMissing) logger.warn('[vision] ffmpeg is not on PATH: pictures go to the vision model at full size');
      warnedMissing = true;
      return undefined;
    }
    const result = await runWithStdin('ffmpeg', downscaleArgs(maxPx, orientationToApply(bytes)), bytes, DOWNSCALE_TIMEOUT_MS);
    if (result.code !== 0 || result.stdout.length === 0) {
      logger.warn(`[vision] could not downscale a picture (ffmpeg exited ${result.code}): ${result.stderr.trim().split('\n').pop() ?? ''}; sending it at full size`);
      return undefined;
    }
    return { data: result.stdout, mime: 'image/jpeg' };
  };
}

function runWithStdin(cmd: string, args: string[], input: Buffer, timeoutMs: number): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= MAX_OUTPUT_BYTES) chunks.push(d);
    });
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    // ffmpeg may stop reading early (it has its one frame); that is not an error.
    child.stdin.on('error', () => undefined);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (size > MAX_OUTPUT_BYTES) resolve({ code: -2, stdout: Buffer.alloc(0), stderr: `output over ${MAX_OUTPUT_BYTES} bytes` });
      else resolve({ code, stdout: Buffer.concat(chunks), stderr });
    });
    child.stdin.end(input);
  });
}
