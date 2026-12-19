import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext, AppSettings } from '@rp/shared';
import type { VisionRequest } from '@rp/core';
import { ServerFilesStore, ServerVisionHandler, type ServerLook } from './remote-handlers.js';
import { downscaleArgs, ffmpegDownscaler } from './vision-image.js';

const ctx = { packId: 'p', characterId: 'maddy', sessionId: 's1', packRoot: '/x', trigger: { kind: 'sandbox', runId: 'r' } } as unknown as ActionContext;
const PHOTO = Buffer.from('not really a jpeg');

let dir: string;
let files: ServerFilesStore;
let calls: Array<{ images: Array<{ data: string; mime: string }>; request: VisionRequest }>;
const look: ServerLook = async (_sessionId, images, request) => {
  calls.push({ images, request });
  return { description: 'a tidy desk', ...(request.answer ? { answer: { done: true } } : {}) };
};
const settings = async () => ({ vision: { localOnly: false, maxImagePx: 1024 } }) as unknown as AppSettings;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-vision-'));
  files = new ServerFilesStore(path.join(dir, 'chars'));
  const home = files.homeDir('p/maddy');
  fs.mkdirSync(path.join(home, 'proof'), { recursive: true });
  fs.writeFileSync(path.join(home, 'proof', 'desk.jpg'), PHOTO);
  calls = [];
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('ServerVisionHandler', () => {
  it('passes the SDK options object through: question, answer spec and the result', async () => {
    const handler = new ServerVisionHandler({ packRoot: () => undefined, files, look, settings });
    const res = await handler.invoke('look', ['home:proof/desk.jpg', { question: ' Is the desk tidy? ', answer: { done: 'boolean', left: 'string' } }], ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.request).toEqual({ question: 'Is the desk tidy?', answer: { done: 'boolean', left: 'string' } });
    expect(calls[0]!.images[0]).toMatchObject({ data: PHOTO.toString('base64'), mime: 'image/jpeg' });
    expect(res).toEqual({ description: 'a tidy desk', answer: { done: true } });
  });

  it('still takes a bare string as the question', async () => {
    const handler = new ServerVisionHandler({ packRoot: () => undefined, files, look, settings });
    await handler.invoke('look', ['home:proof/desk.jpg', 'What is on the desk?'], ctx);
    expect(calls[0]!.request).toEqual({ question: 'What is on the desk?' });
  });

  it('checks the options as the desktop does', async () => {
    const handler = new ServerVisionHandler({ packRoot: () => undefined, files, look, settings });
    await expect(handler.invoke('look', ['home:proof/desk.jpg', { answer: { done: 'yes-or-no' } }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(handler.invoke('look', ['home:proof/desk.jpg', 42], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(calls).toHaveLength(0);
  });

  it('downscales a picture to the Settings size, or to the call’s maxSize, and falls back to the original', async () => {
    const sizes: number[] = [];
    let fail = false;
    const handler = new ServerVisionHandler({
      packRoot: () => undefined,
      files,
      look,
      settings,
      downscale: async (_bytes, maxPx) => {
        sizes.push(maxPx);
        return fail ? undefined : { data: Buffer.from('small'), mime: 'image/jpeg' };
      },
    });
    await handler.invoke('look', ['home:proof/desk.jpg', { question: 'q' }], ctx);
    await handler.invoke('look', ['home:proof/desk.jpg', { question: 'q', maxSize: 512 }], ctx);
    expect(sizes).toEqual([1024, 512]);
    expect(calls[0]!.images[0]!.data).toBe(Buffer.from('small').toString('base64'));
    fail = true;
    await handler.invoke('look', ['home:proof/desk.jpg', { question: 'q' }], ctx);
    expect(calls[2]!.images[0]!.data).toBe(PHOTO.toString('base64'));
  });
});

describe('ffmpeg downscaling', () => {
  it('fits the picture inside maxPx, never scaling it up, and writes a JPEG to stdout', () => {
    const args = downscaleArgs(1024);
    expect(args).toContain(`scale='min(iw,1024)':'min(ih,1024)':force_original_aspect_ratio=decrease`);
    expect(args.slice(-5)).toEqual(['-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1']);
  });

  it('sends the original when ffmpeg is missing', async () => {
    const warnings: string[] = [];
    const down = ffmpegDownscaler({ warn: (m) => void warnings.push(m) }, () => false);
    await expect(down(PHOTO, 1024)).resolves.toBeUndefined();
    await down(PHOTO, 1024);
    expect(warnings).toHaveLength(1);
  });
});
