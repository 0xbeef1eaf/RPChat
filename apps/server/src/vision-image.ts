/**
 * Downscaling a picture before `sdk.vision.look` sends it to the model, as the desktop does with
 * Electron's image decoder. The server has no image library, so ffmpeg does it: the bytes go in on
 * stdin and a JPEG no larger than `maxPx` on either side (never scaled up) comes out on stdout.
 * Without ffmpeg, or when it cannot decode the file, the caller sends the original bytes.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const DOWNSCALE_TIMEOUT_MS = 30_000;
/** ffmpeg output larger than this is not an image we want to send; the original is used instead. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface DownscaledImage {
  data: Buffer;
  mime: 'image/jpeg';
}

export type ImageDownscaler = (bytes: Buffer, maxPx: number) => Promise<DownscaledImage | undefined>;

/** ffmpeg argv: the first frame of stdin, fit inside `maxPx`×`maxPx`, as a JPEG on stdout, with no metadata. */
export function downscaleArgs(maxPx: number): string[] {
  const px = Math.max(1, Math.round(maxPx));
  return [
    '-v', 'error', '-i', 'pipe:0',
    '-frames:v', '1', '-map_metadata', '-1',
    '-vf', `scale='min(iw,${px})':'min(ih,${px})':force_original_aspect_ratio=decrease`,
    '-q:v', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1',
  ];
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
    const result = await runWithStdin('ffmpeg', downscaleArgs(maxPx), bytes, DOWNSCALE_TIMEOUT_MS);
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
