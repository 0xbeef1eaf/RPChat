/**
 * `sdk.webcam.motion`: how much the picture changes, second by second, worked out on the device.
 * The handler records a clip with the user's own camera command, ffmpeg decodes it into tiny
 * grayscale frames, and this file compares neighbouring frames. No model sees anything.
 *
 * Everything here is pure, so the maths is testable on synthetic frames.
 */
import type { Json } from '@rp/shared';
import { RpError } from '@rp/shared';

export const MOTION_DEFAULT_MS = 5_000;
export const MOTION_MIN_MS = 1_000;
/** Well under the sandbox's 10-minute cut-off for one host call, with room to record and decode. */
export const MOTION_MAX_MS = 300_000;
export const MOTION_DEFAULT_FPS = 4;
export const MOTION_MAX_FPS = 10;
/** Frame size the clip is decoded to. Small on purpose: motion needs shapes, not detail. */
export const MOTION_WIDTH = 64;
export const MOTION_HEIGHT = 48;
/** A pixel counts as changed when it moved this many grey levels (0..255) beyond the overall brightness shift. */
export const MOTION_PIXEL_THRESHOLD = 24;
/** Default `stillBelow`: a second whose level stays at or under this counts as holding still. */
export const MOTION_DEFAULT_STILL = 0.02;
/** Seconds recorded before the measured part and then skipped, while the camera settles its exposure. */
export const MOTION_WARMUP_SECONDS = 1;

export interface MotionOptions {
  durationMs: number;
  fps: number;
  stillBelow: number;
  keep: boolean;
}

export interface MotionSummary {
  samples: number[];
  max: number;
  mean: number;
  still: boolean;
  movedAt: number | null;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** Validates `sdk.webcam.motion`'s options and fills in the defaults. */
export function parseMotionOptions(arg: unknown): MotionOptions {
  if (arg !== undefined && arg !== null && (typeof arg !== 'object' || Array.isArray(arg))) throw new RpError('INVALID_ARGUMENT', 'opts must be an object');
  const o = (arg ?? {}) as Record<string, Json>;
  const num = (key: string, fallback: number, min: number, max: number): number => {
    const v = o[key];
    if (v === undefined || v === null) return fallback;
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpError('INVALID_ARGUMENT', `opts.${key} must be a number`);
    if (v < min || v > max) throw new RpError('INVALID_ARGUMENT', `opts.${key} must be between ${min} and ${max}`);
    return v;
  };
  if (o.keep !== undefined && o.keep !== null && typeof o.keep !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'opts.keep must be a boolean');
  return {
    durationMs: Math.round(num('durationMs', MOTION_DEFAULT_MS, MOTION_MIN_MS, MOTION_MAX_MS)),
    fps: Math.round(num('fps', MOTION_DEFAULT_FPS, 1, MOTION_MAX_FPS)),
    stillBelow: num('stillBelow', MOTION_DEFAULT_STILL, 0, 1),
    keep: o.keep === true,
  };
}

/** Cuts a raw `gray` stream into frames of `width * height` bytes; a partial last frame is dropped. */
export function splitFrames(raw: Uint8Array, width = MOTION_WIDTH, height = MOTION_HEIGHT): Uint8Array[] {
  const size = width * height;
  const frames: Uint8Array[] = [];
  for (let at = 0; at + size <= raw.length; at += size) frames.push(raw.subarray(at, at + size));
  return frames;
}

function meanOf(frame: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i]!;
  return frame.length === 0 ? 0 : sum / frame.length;
}

/**
 * Share of pixels (0..1) that changed between two frames. The difference in overall brightness is
 * taken out first, so the camera adjusting its exposure, or a cloud passing, is not movement.
 */
export function frameDiff(a: Uint8Array, b: Uint8Array, threshold = MOTION_PIXEL_THRESHOLD): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  const shift = meanOf(b) - meanOf(a);
  let changed = 0;
  for (let i = 0; i < n; i++) if (Math.abs(b[i]! - a[i]! - shift) > threshold) changed++;
  return changed / n;
}

/**
 * One level per whole second of frames: the largest change between neighbouring frames inside that
 * second (a quick twitch should count, not be averaged away). Frame `i` is at `i / fps` seconds;
 * the pair (i-1, i) belongs to the second frame `i` falls in. At most `seconds` levels.
 */
export function motionSamples(frames: readonly Uint8Array[], fps: number, seconds: number, threshold = MOTION_PIXEL_THRESHOLD): number[] {
  const samples: number[] = [];
  for (let i = 1; i < frames.length; i++) {
    const second = Math.floor(i / fps);
    if (second >= seconds) break;
    const d = frameDiff(frames[i - 1]!, frames[i]!, threshold);
    while (samples.length <= second) samples.push(0);
    samples[second] = Math.max(samples[second]!, d);
  }
  return samples.map(round3);
}

/** The levels plus their max, mean, whether they all stayed at or under `stillBelow`, and the first second that did not. */
export function summariseMotion(samples: number[], stillBelow = MOTION_DEFAULT_STILL): MotionSummary {
  const max = samples.length === 0 ? 0 : Math.max(...samples);
  const mean = samples.length === 0 ? 0 : samples.reduce((s, v) => s + v, 0) / samples.length;
  const first = samples.findIndex((v) => v > stillBelow);
  return { samples, max: round3(max), mean: round3(mean), still: first < 0, movedAt: first < 0 ? null : first };
}

/** ffmpeg argv decoding `clip` into raw grayscale frames at `fps`, skipping the warm-up, into `out`. */
export function decodeArgs(clip: string, fps: number, out: string): string[] {
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', String(MOTION_WARMUP_SECONDS),
    '-i', clip,
    '-an',
    '-vf', `fps=${fps},scale=${MOTION_WIDTH}:${MOTION_HEIGHT},format=gray`,
    '-f', 'rawvideo', '-pix_fmt', 'gray',
    out,
  ];
}
