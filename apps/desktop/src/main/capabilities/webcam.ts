/**
 * `sdk.webcam`: photos and short clips from the user's camera, written into the character's
 * own home directory (the same folder `sdk.files` exposes) and returned as an `AssetRef` with
 * `source: 'home'`. Capture itself is whatever the user's `webcamImage` / `webcamVideo` command
 * template does; this handler only picks the destination, runs it and checks that a file appeared.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import type { AssetRef } from '@rp/core';
import { assetKindFor, mimeFor, readFileMediaMeta } from '@rp/pack';
import type { CommandResult } from '../commands.js';
import { hasExecutable, notConfigured, spawnCapture, templateLocation } from '../commands.js';
import type { CommandRunner } from './commands-runner.js';
import { characterHomeDir } from './files.js';
import { matchTranscript } from './transcript-match.js';
import type { MotionSummary } from './webcam-motion.js';
import { MOTION_WARMUP_SECONDS, decodeArgs, motionSamples, parseMotionOptions, splitFrames, summariseMotion } from './webcam-motion.js';

export { TRANSCRIPT_MATCH_THRESHOLD, matchTranscript, normaliseWords } from './transcript-match.js';

/** Folder inside the character home that captures are written to. */
export const WEBCAM_DIR = 'webcam';
export const WEBCAM_VIDEO_MIN_SECONDS = 1;
export const WEBCAM_VIDEO_MAX_SECONDS = 60;
/** Room over `seconds` for the command to start up and flush the file before we give up on it. */
const VIDEO_OVERHEAD_MS = 30_000;

/** Decoding a clip into tiny frames is fast; this is only there so a stuck ffmpeg cannot hang the call. */
const DECODE_TIMEOUT_MS = 120_000;

export interface WebcamHandlerDeps {
  commands: CommandRunner;
  userData: string;
  /** Injectable for tests: runs ffmpeg to decode a clip for `motion`. */
  spawn?: (file: string, args: string[], opts: { timeoutMs?: number }) => Promise<CommandResult>;
  /** Injectable for tests: whether a tool is on PATH. */
  has?: (name: string) => boolean;
}

/** `webcam/2026-09-15T12-30-00-123Z-1a2b3c4d.jpg` — sorts chronologically and never collides. */
export function captureName(extension: string, now: Date = new Date(), id: string = randomUUID()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `${WEBCAM_DIR}/${stamp}-${id.slice(0, 8)}.${extension}`;
}

export function validateSeconds(value: unknown): number {
  const seconds = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(seconds)) throw new RpError('INVALID_ARGUMENT', 'seconds must be a number');
  const rounded = Math.round(seconds);
  if (rounded < WEBCAM_VIDEO_MIN_SECONDS || rounded > WEBCAM_VIDEO_MAX_SECONDS) {
    throw new RpError('INVALID_ARGUMENT', `seconds must be between ${WEBCAM_VIDEO_MIN_SECONDS} and ${WEBCAM_VIDEO_MAX_SECONDS}`);
  }
  return rounded;
}

/** Room for the transcriber over the clip length. */
const TRANSCRIBE_TIMEOUT_MS = 120_000;

export class WebcamHandler implements CapabilityHandler {
  readonly moduleId = 'webcam';

  constructor(private readonly deps: WebcamHandlerDeps) {}

  homeFor(context: ActionContext): string {
    return characterHomeDir(this.deps.userData, characterRef(context.packId, context.characterId));
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'takeImage':
        return (await this.capture(context, 'webcamImage', 'jpg', {})) as unknown as Json;
      case 'takeVideo': {
        const seconds = validateSeconds(args[0]);
        const opts = args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? (args[1] as Record<string, Json>) : {};
        if (opts.expect !== undefined && opts.expect !== null && typeof opts.expect !== 'string') throw new RpError('INVALID_ARGUMENT', 'opts.expect must be a string');
        const expect = typeof opts.expect === 'string' && opts.expect.trim().length > 0 ? opts.expect.trim() : undefined;
        const clip = await this.capture(context, 'webcamVideo', 'mp4', { seconds: String(seconds) }, seconds * 1000 + VIDEO_OVERHEAD_MS);
        if (opts.transcribe !== true && expect === undefined) return clip as unknown as Json;
        return { ...clip, ...(await this.transcribe(path.join(this.homeFor(context), clip.path), expect)) } as unknown as Json;
      }
      case 'motion':
        return (await this.motion(args[0], context)) as unknown as Json;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.webcam.${method}`);
    }
  }

  /**
   * `motion`: record a clip with the user's camera video command (plus a second for the camera to
   * settle), decode it with ffmpeg into 64×48 grayscale frames and compare neighbouring frames. The
   * clip is deleted afterwards unless `keep` asks for it, so by default nothing stays on disk.
   */
  async motion(optsArg: unknown, context: ActionContext): Promise<MotionSummary & { durationMs: number; frames: number; clip?: AssetRef }> {
    const opts = parseMotionOptions(optsArg);
    if (!(this.deps.has ?? ((n: string) => hasExecutable(n)))('ffmpeg')) {
      throw new RpError('CAPABILITY_FAILED', 'sdk.webcam.motion needs ffmpeg on PATH to read the clip, and it was not found; ask the user to install ffmpeg', { reason: 'no-ffmpeg' });
    }
    const seconds = Math.ceil(opts.durationMs / 1000);
    const recordSeconds = seconds + MOTION_WARMUP_SECONDS;
    const clip = await this.capture(context, 'webcamVideo', 'mp4', { seconds: String(recordSeconds) }, recordSeconds * 1000 + VIDEO_OVERHEAD_MS);
    const clipFile = path.join(this.homeFor(context), clip.path);
    const tmpDir = path.join(this.deps.userData, 'tmp');
    const raw = path.join(tmpDir, `motion-${randomUUID()}.gray`);
    try {
      await fs.mkdir(tmpDir, { recursive: true });
      const result = await (this.deps.spawn ?? spawnCapture)('ffmpeg', decodeArgs(clipFile, opts.fps, raw), { timeoutMs: DECODE_TIMEOUT_MS });
      if (result.code !== 0) {
        throw new RpError('CAPABILITY_FAILED', `Could not read the camera clip: ${result.stderr.trim().split('\n').pop() || `ffmpeg exited ${result.code}`}`, { reason: 'decode' });
      }
      const frames = splitFrames(new Uint8Array(await fs.readFile(raw)));
      if (frames.length < 2) {
        throw new RpError('CAPABILITY_FAILED', `The camera clip had ${frames.length} usable frame(s), too few to compare; check the camera video command in ${templateLocation('webcamVideo')}`, { reason: 'no-frames' });
      }
      const summary = summariseMotion(motionSamples(frames, opts.fps, seconds), opts.stillBelow);
      return { ...summary, durationMs: summary.samples.length * 1000, frames: frames.length, ...(opts.keep ? { clip } : {}) };
    } finally {
      await fs.rm(raw, { force: true }).catch(() => undefined);
      if (!opts.keep) await fs.rm(clipFile, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Run the `sttFile` template over a saved clip. Never throws: a missing template or a failing
   * transcriber leaves `transcript`/`matched` out and says why in `transcribeError`, so the clip
   * itself is not lost and the character can fall back (e.g. to typed text).
   */
  private async transcribe(file: string, expect: string | undefined): Promise<{ transcript?: string; matched?: boolean; matchScore?: number; transcribeError?: string }> {
    if (!(await this.deps.commands.isConfigured('sttFile'))) return { transcribeError: notConfigured('sttFile').message };
    let transcript: string;
    try {
      transcript = (await this.deps.commands.runChecked('sttFile', { file }, { timeoutMs: TRANSCRIBE_TIMEOUT_MS })).stdout.trim();
    } catch (err) {
      return { transcribeError: `Transcription failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (expect === undefined) return { transcript };
    const { matched, score } = matchTranscript(transcript, expect);
    return { transcript, matched, matchScore: score };
  }

  private async capture(
    context: ActionContext,
    template: 'webcamImage' | 'webcamVideo',
    extension: string,
    vars: Record<string, string>,
    timeoutMs?: number,
  ): Promise<AssetRef> {
    if (!(await this.deps.commands.isConfigured(template))) throw notConfigured(template);
    const relative = captureName(extension);
    const absolute = path.join(this.homeFor(context), relative);
    await fs.mkdir(path.dirname(absolute), { recursive: true });

    try {
      await this.deps.commands.runChecked(template, { ...vars, file: absolute }, timeoutMs === undefined ? {} : { timeoutMs });
    } catch (err) {
      await fs.rm(absolute, { force: true }).catch(() => undefined);
      throw err;
    }

    const stat = await fs.stat(absolute).catch(() => undefined);
    if (!stat?.isFile() || stat.size === 0) {
      await fs.rm(absolute, { force: true }).catch(() => undefined);
      throw new RpError(
        'CAPABILITY_FAILED',
        `The ${template === 'webcamImage' ? 'camera photo' : 'camera video'} command exited 0 but wrote no file; it must save to {file} — check it in ${templateLocation(template)}`,
        { template, file: absolute },
      );
    }
    const kind = assetKindFor(relative);
    const meta = await readFileMediaMeta(absolute, kind);
    return {
      source: 'home',
      path: relative,
      kind,
      mime: mimeFor(relative),
      bytes: stat.size,
      tags: [WEBCAM_DIR],
      ...(meta.width !== undefined && meta.height !== undefined ? { width: meta.width, height: meta.height } : {}),
      ...(meta.durationMs !== undefined ? { durationMs: meta.durationMs } : {}),
    };
  }
}
