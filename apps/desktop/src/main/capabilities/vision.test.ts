import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext, AppSettings, LoadedPack } from '@rp/shared';
import type { VisionImage, VisionRequest, VisionSubject } from '@rp/core';
import { VisionHandler, frameArgs, frameTimes, parseLookOptions } from './vision.js';
import type { VisionHandlerDeps } from './vision.js';

const ctx: ActionContext = { packId: 'p', characterId: 'c', sessionId: 's', packRoot: '/nowhere', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-test-'));
  await fs.mkdir(path.join(dir, 'pack', 'media'), { recursive: true });
  await fs.mkdir(path.join(dir, 'home', 'proof'), { recursive: true });
  await fs.writeFile(path.join(dir, 'pack', 'media', 'a.png'), 'png');
  await fs.writeFile(path.join(dir, 'home', 'proof', 'IMG_1.jpg'), 'jpg');
  await fs.writeFile(path.join(dir, 'home', 'proof', 'clip.mp4'), 'mp4');
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function setup(over: Partial<VisionHandlerDeps> = {}, maxImagePx = 1024) {
  const looks: Array<{ images: VisionImage[]; request: VisionRequest; subject: VisionSubject }> = [];
  const reads: Array<{ file: string; maxPx: number }> = [];
  const runs: Array<{ file: string; args: string[] }> = [];
  const deps: VisionHandlerDeps = {
    packs: { getLoaded: () => ({ root: path.join(dir, 'pack') }) as unknown as LoadedPack },
    homes: { dirFor: () => path.join(dir, 'home') },
    settings: async () => ({ vision: { localOnly: false, maxImagePx } }) as unknown as AppSettings,
    readImage: async (file, maxPx) => {
      reads.push({ file, maxPx });
      return { mime: 'image/jpeg', data: Buffer.from(path.basename(file)).toString('base64') };
    },
    look: async (_s, images, request, subject) => {
      looks.push({ images, request, subject });
      return { description: 'seen', ...(request.answer ? { answer: {} } : {}) };
    },
    tmpDir: path.join(dir, 'tmp'),
    has: () => true,
    spawn: async (file, args) => {
      runs.push({ file, args });
      if (file === 'ffprobe') return { code: 0, stdout: '10.0\n', stderr: '' };
      await fs.writeFile(args[args.length - 1]!, 'frame');
      return { code: 0, stdout: '', stderr: '' };
    },
    logger: { warn: () => undefined, debug: () => undefined },
    ...over,
  };
  return { handler: new VisionHandler(deps), looks, reads, runs };
}

describe('parseLookOptions', () => {
  it('checks frames, maxSize, question and answer', () => {
    expect(parseLookOptions(undefined)).toEqual({ request: {}, frames: 4 });
    expect(parseLookOptions({ question: ' hi ', answer: { ok: 'boolean' }, frames: 6, maxSize: 4000 })).toEqual({ request: { question: 'hi', answer: { ok: 'boolean' } }, frames: 6, maxSize: 2048 });
    expect(parseLookOptions({ maxSize: 10 }).maxSize).toBe(256);
    expect(() => parseLookOptions({ frames: 0 })).toThrow(/1 to 16/);
    expect(() => parseLookOptions({ frames: 2.5 })).toThrow(/1 to 16/);
    expect(() => parseLookOptions({ maxSize: 'big' })).toThrow(/maxSize/);
    expect(() => parseLookOptions('x')).toThrow(/opts must be an object/);
  });
});

describe('frame sampling', () => {
  it('takes the middle of equal slices, or the first frame when the length is unknown', () => {
    expect(frameTimes(10, 4)).toEqual([1.25, 3.75, 6.25, 8.75]);
    expect(frameTimes(undefined, 4)).toEqual([0]);
    expect(frameArgs('/v.mp4', 1.25, 1024, '/o.png')).toEqual([
      '-v', 'error', '-nostdin', '-y', '-ss', '1.25', '-i', '/v.mp4', '-frames:v', '1', '-map_metadata', '-1',
      '-vf', "scale='min(iw,1024)':'min(ih,1024)':force_original_aspect_ratio=decrease", '/o.png',
    ]);
  });
});

describe('VisionHandler.look', () => {
  it('sends a pack image at the max size from Settings', async () => {
    const { handler, looks, reads } = setup({}, 768);
    expect(await handler.invoke('look', ['media/a.png', { question: 'what?' }], ctx)).toEqual({ description: 'seen' });
    expect(reads).toEqual([{ file: path.join(dir, 'pack', 'media', 'a.png'), maxPx: 768 }]);
    expect(looks[0]!.subject).toEqual({ kind: 'image', frames: 1 });
    expect(looks[0]!.request).toEqual({ question: 'what?' });
  });

  it('reads a home photo, with a per-call maxSize', async () => {
    const { handler, reads } = setup();
    await handler.invoke('look', ['home:proof/IMG_1.jpg', { maxSize: 1600 }], ctx);
    expect(reads[0]).toEqual({ file: path.join(dir, 'home', 'proof', 'IMG_1.jpg'), maxPx: 1600 });
  });

  it('samples a video into evenly spaced frames in a scratch directory it removes', async () => {
    const { handler, looks, runs } = setup();
    await handler.invoke('look', ['home:proof/clip.mp4', { frames: 3, answer: { waved: 'boolean' } }], ctx);
    expect(runs[0]!.file).toBe('ffprobe');
    expect(runs.slice(1).map((r) => r.args[r.args.indexOf('-ss') + 1])).toEqual(['1.667', '5', '8.333']);
    expect(looks[0]!.subject).toEqual({ kind: 'video', frames: 3, durationSec: 10 });
    expect(looks[0]!.images.map((i) => Buffer.from(i.data, 'base64').toString())).toEqual(['frame-0.png', 'frame-1.png', 'frame-2.png']);
    expect(await fs.readdir(path.join(dir, 'tmp'))).toEqual([]);
    // The original is untouched.
    expect(await fs.readFile(path.join(dir, 'home', 'proof', 'clip.mp4'), 'utf8')).toBe('mp4');
  });

  it('needs ffmpeg for a video and says so with reason no-ffmpeg', async () => {
    const { handler } = setup({ has: () => false });
    await expect(handler.invoke('look', ['home:proof/clip.mp4'], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', details: { reason: 'no-ffmpeg' } });
  });

  it('converts an image Electron cannot decode through ffmpeg', async () => {
    let first = true;
    const { handler, runs, looks } = setup({
      readImage: async (file) => {
        if (first) {
          first = false;
          return undefined;
        }
        return { mime: 'image/jpeg', data: Buffer.from(path.basename(file)).toString('base64') };
      },
    });
    await handler.invoke('look', ['home:proof/IMG_1.jpg'], ctx);
    expect(runs[0]!.file).toBe('ffmpeg');
    expect(Buffer.from(looks[0]!.images[0]!.data, 'base64').toString()).toBe('still.png');
  });

  it('reports a missing home file as NOT_FOUND naming both places', async () => {
    const { handler } = setup();
    await expect(handler.invoke('look', ['home:proof/nope.jpg'], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringContaining('neither a pack asset nor a file in your home folder') });
  });
});

describe('VisionHandler.meta', () => {
  it('reads metadata from the file without decoding it or calling a model', async () => {
    const { handler, looks, reads } = setup();
    expect(await handler.invoke('meta', ['home:proof/IMG_1.jpg'], ctx)).toEqual({ width: 0, height: 0, takenAt: null, gps: null, camera: null, stripped: true });
    expect(looks).toHaveLength(0);
    expect(reads).toHaveLength(0);
  });
});
