/**
 * `sdk.vision`: `look` turns an asset into pictures for the vision model and hands them to core;
 * `meta` reads an image's EXIF (time, GPS, camera) locally, with no model, plus the signed facts of a
 * trusted capture from the phone companion (`capture`).
 *
 * The dispatcher has already normalised the asset argument (`vision.look` in `ASSET_ARG_METHODS`):
 * a pack-relative path, `home:<path>` for the character home (a plain path the pack lacks is tried
 * there too), or `remote:<path>` for a media-source item. An image is decoded, turned upright,
 * scaled down to the user's "max image size" and re-encoded in memory; a video is sampled into
 * evenly spaced frames with ffmpeg into a temporary directory that is removed afterwards. The
 * original file is only ever read. Core (`LlmHandler.look`) picks the model, writes the prompt and
 * holds the answer to the asked-for types.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionContext, AppSettings, CapabilityHandler, CharacterRef, Json, LoadedPack } from '@rp/shared';
import { RpError, characterRef, clampVisionMaxImagePx, parseAssetSource } from '@rp/shared';
import { assetKindFor, resolveAssetPath } from '@rp/pack';
import type { VisionImage, VisionRequest, VisionResult, VisionSubject } from '@rp/core';
import { validateAnswerSpec, validateQuestion } from '@rp/core';
import type { CommandResult } from '../commands.js';
import { hasExecutable, spawnCapture } from '../commands.js';
import type { RemoteMediaFiles } from './remote-media.js';
import type { ImageMeta } from './image-meta.js';
import { readImageMeta } from './image-meta.js';

export const VISION_DEFAULT_FRAMES = 4;
export const VISION_MAX_FRAMES = 16;
/** Per-call `maxSize` may go below the Settings range (a quick, coarse check) but not above it. */
export const VISION_MAX_SIZE_MIN = 256;
export const VISION_MAX_SIZE_MAX = 2048;
const PROBE_TIMEOUT_MS = 20_000;
/** `meta` reads at most this much of a file: EXIF and the size header sit at the start of every supported container. */
export const META_READ_MAX_BYTES = 32 * 1024 * 1024;
const FRAME_TIMEOUT_MS = 30_000;

/** Decode, orient, downscale and re-encode one image file; `undefined` when the format cannot be decoded. */
export type VisionImageReader = (absolutePath: string, maxPx: number) => Promise<(VisionImage & { width?: number; height?: number }) | undefined>;

export interface VisionHandlerDeps {
  packs: { getLoaded(packId: string): LoadedPack };
  homes: { dirFor(ref: CharacterRef): string };
  /** Items of remote media sources, downloaded on first use. Absent: `remote:` assets are refused. */
  remote?: RemoteMediaFiles;
  settings(): Promise<AppSettings>;
  readImage: VisionImageReader;
  /** Core's `LlmHandler.look`. */
  look(sessionId: string, images: VisionImage[], request: VisionRequest, subject: VisionSubject): Promise<VisionResult>;
  /** Scratch space for video frames; each call works in its own subdirectory and removes it. */
  tmpDir: string;
  spawn?: (file: string, args: string[], opts: { timeoutMs: number }) => Promise<CommandResult>;
  has?: (name: string) => boolean;
  /** Trusted captures from the phone companion: a file's signed facts, or null. */
  captures?: { forFile(file: string): Promise<VisionCaptureInfo | null> };
  logger: Pick<Console, 'warn' | 'debug'>;
}

/** The signed facts of a trusted capture (`sdk.phone.capture`, a companion photo), as `meta` reports them. */
export interface VisionCaptureInfo {
  takenAt: string;
  location: { lat: number; lon: number; accuracyM?: number } | null;
  device: string;
  /** The signature checked out again just now. */
  verified: boolean;
}

export interface LookOptions {
  request: VisionRequest;
  frames: number;
  maxSize?: number;
}

/** `opts` of `look` → checked values. Unknown keys are ignored. */
export function parseLookOptions(value: unknown): LookOptions {
  if (value !== undefined && value !== null && (typeof value !== 'object' || Array.isArray(value))) throw new RpError('INVALID_ARGUMENT', 'opts must be an object');
  const o = (value ?? {}) as Record<string, unknown>;
  const request: VisionRequest = {};
  const question = validateQuestion(o.question);
  if (question !== undefined) request.question = question;
  const answer = validateAnswerSpec(o.answer);
  if (answer !== undefined) request.answer = answer;
  let frames = VISION_DEFAULT_FRAMES;
  if (o.frames !== undefined && o.frames !== null) {
    if (typeof o.frames !== 'number' || !Number.isInteger(o.frames) || o.frames < 1 || o.frames > VISION_MAX_FRAMES) {
      throw new RpError('INVALID_ARGUMENT', `opts.frames must be a whole number from 1 to ${VISION_MAX_FRAMES}`);
    }
    frames = o.frames;
  }
  const out: LookOptions = { request, frames };
  if (o.maxSize !== undefined && o.maxSize !== null) {
    if (typeof o.maxSize !== 'number' || !Number.isFinite(o.maxSize)) throw new RpError('INVALID_ARGUMENT', 'opts.maxSize must be a number of pixels');
    out.maxSize = Math.min(VISION_MAX_SIZE_MAX, Math.max(VISION_MAX_SIZE_MIN, Math.round(o.maxSize)));
  }
  return out;
}

/** `count` timestamps (seconds) evenly spread through a clip: the middle of each of `count` equal slices. */
export function frameTimes(durationSec: number | undefined, count: number): number[] {
  if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec <= 0) return [0];
  return Array.from({ length: count }, (_, i) => Math.round(((durationSec * (i + 0.5)) / count) * 1000) / 1000);
}

/** ffprobe argv printing the container duration in seconds. */
export function durationArgs(file: string): string[] {
  return ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file];
}

/**
 * ffmpeg argv writing the frame at `atSec` to `out` (PNG), never larger than `maxPx` on either side
 * (and never scaled up). ffmpeg applies a video's rotation metadata by itself; `-map_metadata -1`
 * keeps the source's tags out of the still.
 */
export function frameArgs(file: string, atSec: number, maxPx: number, out: string): string[] {
  return [
    '-v', 'error', '-nostdin', '-y',
    '-ss', String(atSec), '-i', file,
    '-frames:v', '1', '-map_metadata', '-1',
    '-vf', `scale='min(iw,${maxPx})':'min(ih,${maxPx})':force_original_aspect_ratio=decrease`,
    out,
  ];
}

/** ffmpeg argv converting the first frame of an image Electron cannot decode (HEIC, AVIF, …) to PNG. */
export function convertArgs(file: string, maxPx: number, out: string): string[] {
  return ['-v', 'error', '-nostdin', '-y', '-i', file, '-frames:v', '1', '-map_metadata', '-1', '-vf', `scale='min(iw,${maxPx})':'min(ih,${maxPx})':force_original_aspect_ratio=decrease`, out];
}

/** The first `max` bytes of a file (all of it when smaller). */
async function readHead(file: string, max: number): Promise<Buffer> {
  const handle = await fs.open(file, 'r');
  try {
    const size = (await handle.stat()).size;
    const buf = Buffer.alloc(Math.min(size, max));
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

function noFfmpeg(what: string): RpError {
  return new RpError(
    'CAPABILITY_FAILED',
    `Looking at ${what} needs ffmpeg and ffprobe on PATH, and they were not found; ask the user to install ffmpeg`,
    { reason: 'no-ffmpeg' },
  );
}

export class VisionHandler implements CapabilityHandler {
  readonly moduleId = 'vision';

  constructor(private readonly deps: VisionHandlerDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'look':
        return (await this.look(args[0], args[1], context)) as unknown as Json;
      case 'meta':
        return (await this.meta(args[0], context)) as unknown as Json;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.vision.${method}`);
    }
  }

  async look(assetArg: unknown, optsArg: unknown, context: ActionContext): Promise<VisionResult> {
    if (typeof assetArg !== 'string' || assetArg.length === 0) throw new RpError('INVALID_ARGUMENT', 'asset must be an AssetRef or a path');
    const opts = parseLookOptions(optsArg);
    const maxPx = opts.maxSize ?? clampVisionMaxImagePx((await this.deps.settings()).vision?.maxImagePx);
    const file = await this.locate(context, assetArg);
    const kind = assetKindFor(parseAssetSource(assetArg).path);
    // A remote item's path may carry no extension; its downloaded file's name does.
    const effective = kind === 'image' || kind === 'video' ? kind : assetKindFor(file);
    if (effective === 'video') {
      const { images, durationSec } = await this.videoFrames(file, opts.frames, maxPx);
      const subject: VisionSubject = { kind: 'video', frames: images.length };
      if (durationSec !== undefined) subject.durationSec = durationSec;
      return this.deps.look(context.sessionId, images, opts.request, subject);
    }
    if (effective !== 'image') throw new RpError('INVALID_ARGUMENT', `sdk.vision.look needs an image or video asset; "${parseAssetSource(assetArg).path}" is ${kind}`);
    const image = await this.still(file, maxPx);
    return this.deps.look(context.sessionId, [image], opts.request, { kind: 'image', frames: 1 });
  }

  /**
   * `meta`: size, capture time, GPS and camera read from the file's own bytes. No model, no decoder,
   * nothing leaves the machine. Formats without EXIF (most PNG/WebP/GIF) report nulls and `stripped`.
   */
  async meta(assetArg: unknown, context: ActionContext): Promise<ImageMeta & { capture?: VisionCaptureInfo }> {
    if (typeof assetArg !== 'string' || assetArg.length === 0) throw new RpError('INVALID_ARGUMENT', 'asset must be an AssetRef or a path');
    const file = await this.locate(context, assetArg);
    const meta = readImageMeta(await readHead(file, META_READ_MAX_BYTES));
    const found = await this.deps.captures?.forFile(file).catch(() => null);
    if (!found) return meta;
    const capture: VisionCaptureInfo = { takenAt: found.takenAt, location: found.location, device: found.device, verified: found.verified };
    return { ...meta, capture };
  }

  /** The file behind a normalised asset argument (see the module comment). */
  private async locate(context: ActionContext, asset: string): Promise<string> {
    const parsed = parseAssetSource(asset);
    if (parsed.source === 'remote') {
      if (!this.deps.remote) throw new RpError('INVALID_ARGUMENT', `"${asset}" is an item of a remote media source, which this app cannot load`, { path: parsed.path, source: 'remote' });
      return (await this.deps.remote.file(parsed.path, context)).file;
    }
    if (parsed.source === 'pack') return resolveAssetPath(this.deps.packs.getLoaded(context.packId).root, asset);
    const file = resolveAssetPath(this.deps.homes.dirFor(characterRef(context.packId, context.characterId)), parsed.path);
    const st = await fs.stat(file).catch(() => undefined);
    if (!st?.isFile()) {
      throw new RpError('NOT_FOUND', `"${parsed.path}" is neither a pack asset nor a file in your home folder (sdk.files.list shows what is there)`, { path: parsed.path, source: 'home' });
    }
    return file;
  }

  private run(file: string, args: string[], timeoutMs: number): Promise<CommandResult> {
    return (this.deps.spawn ?? spawnCapture)(file, args, { timeoutMs });
  }

  private tool(name: string): boolean {
    return (this.deps.has ?? ((n: string) => hasExecutable(n)))(name);
  }

  /** A per-call scratch directory, removed whatever happens. */
  private async withScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = path.join(this.deps.tmpDir, `vision-${randomUUID()}`);
    await fs.mkdir(dir, { recursive: true });
    try {
      return await fn(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** One image, ready to send; formats Electron cannot decode go through ffmpeg first. */
  private async still(file: string, maxPx: number): Promise<VisionImage> {
    const direct = await this.deps.readImage(file, maxPx).catch((err) => {
      this.deps.logger.debug(`[vision] could not decode ${path.basename(file)} directly`, err);
      return undefined;
    });
    if (direct) return { mime: direct.mime, data: direct.data };
    if (!this.tool('ffmpeg')) throw noFfmpeg(`a ${path.extname(file).slice(1) || 'picture'} file`);
    return this.withScratch(async (dir) => {
      const out = path.join(dir, 'still.png');
      const result = await this.run('ffmpeg', convertArgs(file, maxPx, out), FRAME_TIMEOUT_MS);
      const image = result.code === 0 ? await this.deps.readImage(out, maxPx).catch(() => undefined) : undefined;
      if (!image) {
        throw new RpError('CAPABILITY_FAILED', `Could not decode ${path.basename(file)}: ${result.stderr.trim().split('\n').pop() || `ffmpeg exited ${result.code}`}`, { reason: 'decode' });
      }
      return { mime: image.mime, data: image.data };
    });
  }

  /** `count` evenly spaced frames of a video, in order; frames ffmpeg could not grab are skipped. */
  private async videoFrames(file: string, count: number, maxPx: number): Promise<{ images: VisionImage[]; durationSec?: number }> {
    if (!this.tool('ffmpeg') || !this.tool('ffprobe')) throw noFfmpeg('a video');
    const probe = await this.run('ffprobe', durationArgs(file), PROBE_TIMEOUT_MS);
    const parsed = Number.parseFloat(probe.stdout.trim());
    const durationSec = probe.code === 0 && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    const times = frameTimes(durationSec, count);
    return this.withScratch(async (dir) => {
      const images: VisionImage[] = [];
      let lastError = '';
      for (const [i, at] of times.entries()) {
        const out = path.join(dir, `frame-${i}.png`);
        const result = await this.run('ffmpeg', frameArgs(file, at, maxPx, out), FRAME_TIMEOUT_MS);
        const image = result.code === 0 ? await this.deps.readImage(out, maxPx).catch(() => undefined) : undefined;
        if (image) images.push({ mime: image.mime, data: image.data });
        else lastError = result.stderr.trim().split('\n').pop() || `ffmpeg exited ${result.code}`;
      }
      if (images.length === 0) throw new RpError('CAPABILITY_FAILED', `Could not take any frame from ${path.basename(file)}: ${lastError}`, { reason: 'decode' });
      return durationSec !== undefined ? { images, durationSec } : { images };
    });
  }
}
