/**
 * `sdk.webcam.motion`: the frame-difference maths on synthetic frames, option checks, and the
 * handler's record → decode → compare path with a fake camera and a fake ffmpeg.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext, AppSettings } from '@rp/shared';
import { defaultSettings } from '@rp/core';
import { CommandRunner } from './commands-runner.js';
import { characterHomeDir } from './files.js';
import { WebcamHandler } from './webcam.js';
import {
  MOTION_DEFAULT_MS,
  MOTION_HEIGHT,
  MOTION_MAX_MS,
  MOTION_WIDTH,
  decodeArgs,
  frameDiff,
  motionSamples,
  parseMotionOptions,
  splitFrames,
  summariseMotion,
} from './webcam-motion.js';

const N = MOTION_WIDTH * MOTION_HEIGHT;
const flat = (value: number): Uint8Array => new Uint8Array(N).fill(value);
/** A frame with a bright square at column `x` on a dark background. */
function square(x: number, size = 16): Uint8Array {
  const f = flat(20);
  for (let row = 10; row < 10 + size; row++) for (let col = x; col < x + size; col++) f[row * MOTION_WIDTH + col] = 220;
  return f;
}

describe('frameDiff', () => {
  it('is 0 for identical frames', () => {
    expect(frameDiff(square(5), square(5))).toBe(0);
  });

  it('ignores a change in overall brightness (exposure, clouds)', () => {
    expect(frameDiff(flat(80), flat(140))).toBe(0);
  });

  it('ignores small sensor noise under the threshold', () => {
    const noisy = flat(100).map((v, i) => v + ((i % 7) - 3) * 3);
    expect(frameDiff(flat(100), noisy)).toBe(0);
  });

  it('is the share of pixels that moved', () => {
    // The square moves 16 px: its old place goes dark and its new place lights up, 2 × 16 × 16 pixels.
    const d = frameDiff(square(0), square(16));
    expect(d).toBeCloseTo((2 * 16 * 16) / N, 2);
  });
});

describe('motionSamples / summariseMotion', () => {
  it('gives one level per second, the largest change inside it', () => {
    const fps = 2;
    // seconds 0 and 2 still, second 1 has the square jump once.
    const frames = [square(0), square(0), square(0), square(16), square(16), square(16)];
    const samples = motionSamples(frames, fps, 3);
    expect(samples).toHaveLength(3);
    expect(samples[0]).toBe(0);
    expect(samples[1]!).toBeGreaterThan(0.1);
    expect(samples[2]).toBe(0);
    const summary = summariseMotion(samples);
    expect(summary.still).toBe(false);
    expect(summary.movedAt).toBe(1);
    expect(summary.max).toBe(samples[1]);
    expect(summary.mean).toBeCloseTo(samples[1]! / 3, 3);
  });

  it('stops at the asked-for number of seconds', () => {
    const frames = Array.from({ length: 20 }, () => flat(50));
    expect(motionSamples(frames, 4, 2)).toEqual([0, 0]);
  });

  it('counts as still when no second goes above stillBelow', () => {
    expect(summariseMotion([0, 0.01, 0.02])).toMatchObject({ still: true, movedAt: null, max: 0.02 });
    expect(summariseMotion([0, 0.01, 0.02], 0.015)).toMatchObject({ still: false, movedAt: 2 });
    expect(summariseMotion([])).toEqual({ samples: [], max: 0, mean: 0, still: true, movedAt: null });
  });
});

describe('splitFrames', () => {
  it('cuts the raw stream into whole frames and drops a partial tail', () => {
    const raw = new Uint8Array(N * 3 + 10);
    expect(splitFrames(raw)).toHaveLength(3);
    expect(splitFrames(raw)[0]).toHaveLength(N);
  });
});

describe('parseMotionOptions', () => {
  it('fills in defaults', () => {
    expect(parseMotionOptions(undefined)).toEqual({ durationMs: MOTION_DEFAULT_MS, fps: 4, stillBelow: 0.02, keep: false });
  });

  it('rejects out-of-range and wrongly typed options', () => {
    expect(() => parseMotionOptions({ durationMs: 500 })).toThrow(/durationMs/);
    expect(() => parseMotionOptions({ durationMs: MOTION_MAX_MS + 1 })).toThrow(/durationMs/);
    expect(() => parseMotionOptions({ fps: 30 })).toThrow(/fps/);
    expect(() => parseMotionOptions({ stillBelow: 2 })).toThrow(/stillBelow/);
    expect(() => parseMotionOptions({ durationMs: '5000' })).toThrow(/number/);
    expect(() => parseMotionOptions({ keep: 'yes' })).toThrow(/keep/);
    expect(() => parseMotionOptions([1])).toThrow(/object/);
  });

  it('rounds durations and fps', () => {
    expect(parseMotionOptions({ durationMs: 2500.4, fps: 2.6 })).toMatchObject({ durationMs: 2500, fps: 3 });
  });
});

describe('decodeArgs', () => {
  it('skips the warm-up second and writes tiny grey frames', () => {
    const args = decodeArgs('/c.mp4', 4, '/o.gray');
    expect(args).toContain('-ss');
    expect(args).toContain(`fps=4,scale=${MOTION_WIDTH}:${MOTION_HEIGHT},format=gray`);
    expect(args.at(-1)).toBe('/o.gray');
  });
});

describe('WebcamHandler.motion', () => {
  const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };
  const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
  let userData: string;
  beforeEach(() => {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-motion-'));
  });
  afterEach(() => {
    fs.rmSync(userData, { recursive: true, force: true });
  });

  function handler(frames: Uint8Array[], seen: { seconds?: string; ffmpeg?: string[] } = {}, has = true): WebcamHandler {
    const settings = async (): Promise<AppSettings> => ({
      ...defaultSettings(),
      commandTemplates: { ...defaultSettings().commandTemplates, webcamVideo: { command: 'fake-cam -t {seconds} {file}' } },
    });
    const commands = new CommandRunner({
      settings,
      logger,
      platform: 'linux',
      env: { PATH: '' },
      run: async (_tpl, vars) => {
        seen.seconds = vars.seconds;
        fs.mkdirSync(path.dirname(vars.file!), { recursive: true });
        fs.writeFileSync(vars.file!, 'clip');
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    return new WebcamHandler({
      commands,
      userData,
      has: () => has,
      spawn: async (_file, args) => {
        seen.ffmpeg = args;
        const out = args.at(-1)!;
        const raw = new Uint8Array(frames.length * N);
        frames.forEach((f, i) => raw.set(f, i * N));
        fs.writeFileSync(out, raw);
        return { code: 0, stdout: '', stderr: '' };
      },
    });
  }

  const home = (): string => characterHomeDir(userData, 'com.x.p/luna');

  it('records one extra second, compares the frames and deletes the clip', async () => {
    const seen: { seconds?: string; ffmpeg?: string[] } = {};
    const frames = [square(0), square(0), square(0), square(0), square(16), square(16), square(16), square(16)];
    const r = (await handler(frames, seen).invoke('motion', [{ durationMs: 2000 }], ctx)) as unknown as Record<string, unknown>;
    expect(seen.seconds).toBe('3');
    expect(r.samples).toHaveLength(2);
    expect(r.still).toBe(false);
    expect(r.movedAt).toBe(1);
    expect(r.frames).toBe(8);
    expect(r.clip).toBeUndefined();
    expect(fs.readdirSync(path.join(home(), 'webcam'))).toEqual([]);
    expect(fs.readdirSync(path.join(userData, 'tmp'))).toEqual([]);
  });

  it('keeps the clip when asked', async () => {
    const r = (await handler([flat(9), flat(9), flat(9)]).invoke('motion', [{ durationMs: 1000, keep: true }], ctx)) as unknown as { clip: { path: string }; still: boolean };
    expect(r.still).toBe(true);
    expect(fs.existsSync(path.join(home(), r.clip.path))).toBe(true);
  });

  it('says so when ffmpeg is missing, before touching the camera', async () => {
    const seen: { seconds?: string } = {};
    await expect(handler([], seen, false).invoke('motion', [{}], ctx)).rejects.toThrow(/ffmpeg/);
    expect(seen.seconds).toBeUndefined();
  });

  it('fails clearly on a clip with too few frames', async () => {
    await expect(handler([flat(1)]).invoke('motion', [{ durationMs: 1000 }], ctx)).rejects.toThrow(/too few/);
  });
});
