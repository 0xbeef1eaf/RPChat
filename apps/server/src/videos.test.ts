/**
 * `sdk.videos` on the server against a fake ComfyUI (no GPU, no network): request checks, the
 * placeholders sent, the start-image and blank uploads, polling, saving, the events of
 * `wait: false`, the timeout, the daily limit and the queue shared with pictures.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, CharacterVideos, HostEvent, ImageGenSettings, Json } from '@rp/shared';
import { DEFAULT_IMAGE_GEN_SETTINGS } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GpuQueue } from './comfy.js';
import { ImageGenService } from './images.js';
import { ServerVideosHandler, VIDEO_TIMEOUT_MS, VideoGenService, parseVideoRequest, pickVideo } from './videos.js';

const logger = { info: () => undefined, warn: () => undefined };
/** An MP4-ish body: the ftyp box, then filler. */
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]), Buffer.alloc(3000, 9)]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

/** The nodes of the pack's video.json that hold placeholders, plus its MP4 saver and a decoy preview. */
const WORKFLOW = {
  '10': { class_type: 'PrimitiveStringMultiline', inputs: { value: '2d anime style, sakuga_style. {{prompt}}' }, _meta: { title: 'Prompt' } },
  '11': { class_type: 'PrimitiveInt', inputs: { value: '{{seed}}' }, _meta: { title: 'Seed' } },
  '12': { class_type: 'PrimitiveFloat', inputs: { value: '{{seconds}}' }, _meta: { title: 'Length (seconds)' } },
  '14': { class_type: 'PrimitiveInt', inputs: { value: '{{width}}' }, _meta: { title: 'Width (text-to-video)' } },
  '15': { class_type: 'PrimitiveInt', inputs: { value: '{{height}}' }, _meta: { title: 'Height (text-to-video)' } },
  '16': { class_type: 'PrimitiveBoolean', inputs: { value: '{{fromImage}}' }, _meta: { title: 'Image to video' } },
  '17': { class_type: 'LoadImage', inputs: { image: '{{image}}' }, _meta: { title: 'Start image' } },
  '47': { class_type: 'SaveVideo', inputs: { video: ['46', 0], filename_prefix: 'rpchat/nyx-video', format: 'mp4', 'format.codec': 'h264' }, _meta: { title: 'Save MP4' } },
  '50': { class_type: 'PreviewImage', inputs: { images: ['45', 0] } },
};

const flush = async (until: () => boolean) => {
  for (let i = 0; i < 500 && !until(); i++) await new Promise((r) => setTimeout(r, 2));
};

describe('parseVideoRequest', () => {
  it('fills in defaults and clamps the length', () => {
    expect(parseVideoRequest({ prompt: ' she waves ' })).toEqual({ prompt: 'she waves', seconds: 4, wait: true, id: 'video' });
    expect(parseVideoRequest({ prompt: 'p', seconds: 60 }).seconds).toBe(10);
    expect(parseVideoRequest({ prompt: 'p', seconds: 0.2 }).seconds).toBe(1);
    expect(parseVideoRequest({ prompt: 'p', seconds: 5.5, wait: false, id: 'wave' })).toMatchObject({ seconds: 5.5, wait: false, id: 'wave' });
  });

  it('takes the start image as a path or an AssetRef', () => {
    expect(parseVideoRequest({ prompt: 'p', image: 'media/still.png' }).image).toBe('media/still.png');
    expect(parseVideoRequest({ prompt: 'p', image: { source: 'home', path: 'images/a.png' } }).image).toBe('home:images/a.png');
    expect(parseVideoRequest({ prompt: 'p', image: 'home:images/a.png' }).image).toBe('home:images/a.png');
  });

  it('rejects bad requests', () => {
    expect(() => parseVideoRequest({})).toThrow(/prompt is required/);
    expect(() => parseVideoRequest({ prompt: 'p', seconds: 'four' })).toThrow(/seconds/);
    expect(() => parseVideoRequest({ prompt: 'p', width: 500 })).toThrow(/multiple of 32/);
    expect(() => parseVideoRequest({ prompt: 'p', image: 3 })).toThrow(/image/);
    expect(() => parseVideoRequest({ prompt: 'x'.repeat(1501) })).toThrow(/1500/);
  });

  it('refuses anything that reads as a minor, as pictures do', () => {
    for (const prompt of ['a schoolgirl waves', 'teen girl dancing', '16 years old', 'loli']) expect(() => parseVideoRequest({ prompt }), prompt).toThrow(/adults/);
    expect(parseVideoRequest({ prompt: 'An adult woman, 24 years old, waves' }).prompt).toContain('24');
  });
});

describe('pickVideo', () => {
  it('takes the MP4 of the "Save MP4" node over other outputs', () => {
    const outputs = {
      '50': { images: [{ filename: 'preview.png', type: 'temp' }] },
      '60': { images: [{ filename: 'other.mp4', subfolder: '', type: 'output' }] },
      '47': { images: [{ filename: 'nyx-video_00001_.mp4', subfolder: 'rpchat', type: 'output', metadata: { duration: 4.46 } }], animated: [true] },
    };
    expect(pickVideo(outputs as never, ['47'])).toEqual({ filename: 'nyx-video_00001_.mp4', subfolder: 'rpchat', type: 'output', metadata: { duration: 4.46 } });
    expect(pickVideo({ '50': { images: [{ filename: 'preview.png' }] } } as never)).toBeUndefined();
  });
});

describe('VideoGenService', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-videos-'));
    fs.writeFileSync(path.join(dir, 'video.json'), JSON.stringify(WORKFLOW));
    fs.mkdirSync(path.join(dir, 'home', 'images'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'home', 'images', 'selfie.png'), PNG);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  interface Opts {
    settings?: Partial<ImageGenSettings>;
    videos?: CharacterVideos | null;
    /** Polls before the history has the clip; Infinity: never. */
    historyAfter?: number;
    failRun?: boolean;
    dailyLimit?: number;
    budgetMaxPerDay?: number;
    unlimited?: boolean;
    stateFile?: string;
    queue?: GpuQueue;
    clock?: { t: number };
    /** The history also has a "Last frame" PNG (the workflow gets that node with `lastFrameNode`). */
    lastFrameOutput?: boolean;
    /** /view fails for PNGs. */
    lastFrameFails?: boolean;
    timeoutMinutes?: number;
  }

  function setup(opts: Opts = {}) {
    const log: string[] = [];
    const prompts: any[] = [];
    const uploads: Array<{ name: string; bytes: Buffer }> = [];
    let polls = 0;
    let jobs = 0;
    const clock = opts.clock ?? { t: Date.parse('2026-12-13T12:00:00') };
    const res = (status: number, body: unknown, bytes?: Buffer) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
      arrayBuffer: async () => {
        const b = bytes ?? Buffer.alloc(0);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
      },
    });
    const fetch = async (url: string, init: { method?: string; body?: unknown } = {}) => {
      const u = new URL(url);
      if (u.pathname === '/system_stats') return res(200, {});
      if (u.pathname === '/upload/image') {
        const form = init.body as FormData;
        const file = form.get('image') as File;
        uploads.push({ name: file.name, bytes: Buffer.from(await file.arrayBuffer()) });
        log.push(`upload ${file.name}`);
        return res(200, { name: file.name, subfolder: '', type: 'input' });
      }
      if (u.pathname === '/prompt') {
        const body = JSON.parse(String(init.body));
        prompts.push(body.prompt);
        jobs++;
        log.push(`prompt video${jobs}`);
        return res(200, { prompt_id: `job${jobs}` });
      }
      if (u.pathname.startsWith('/history/')) {
        const id = decodeURIComponent(u.pathname.slice('/history/'.length));
        polls++;
        if (polls < (opts.historyAfter ?? 2)) return res(200, {});
        if (opts.failRun) return res(200, { [id]: { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'CUDA out of memory' }]] }, outputs: {} } });
        return res(200, {
          [id]: {
            status: { status_str: 'success' },
            outputs: {
              '50': { images: [{ filename: 'preview.png', subfolder: '', type: 'temp' }] },
              ...(opts.lastFrameOutput ? { '61': { images: [{ filename: `nyx-last_${id}.png`, subfolder: 'rpchat', type: 'output' }] } } : {}),
              '47': { images: [{ filename: `nyx-video_${id}.mp4`, subfolder: 'rpchat', type: 'output', metadata: { kind: 'video', width: 544, height: 768, duration: 4.458333 } }], animated: [true] },
            },
          },
        });
      }
      if (u.pathname === '/view') {
        const name = u.searchParams.get('filename') ?? '';
        log.push(`view ${name}`);
        if (name.endsWith('.png')) return opts.lastFrameFails ? res(500, {}) : res(200, null, PNG);
        return res(200, null, MP4);
      }
      return res(404, {});
    };
    const events: HostEvent[] = [];
    const deps = {
      settings: () => ({ ...DEFAULT_IMAGE_GEN_SETTINGS, comfyUrl: 'http://gpu:8188/', ...opts.settings }),
      homeDir: () => path.join(dir, 'home'),
      emit: (e: HostEvent) => events.push(e),
      logger,
      fetch: fetch as never,
      now: () => clock.t,
      sleep: async (ms: number) => {
        clock.t += ms;
        await new Promise((r) => setImmediate(r));
      },
      ...(opts.queue ? { queue: opts.queue } : {}),
    };
    const service = new VideoGenService({
      ...deps,
      character: () => ({ ...(opts.videos === null ? {} : { videos: opts.videos ?? { workflow: 'video.json' } }), dir }),
      limits: () => ({
        ...(opts.dailyLimit !== undefined ? { dailyLimit: opts.dailyLimit } : {}),
        ...(opts.unlimited !== undefined ? { unlimited: opts.unlimited } : {}),
        ...(opts.budgetMaxPerDay !== undefined ? { budgetMaxPerDay: opts.budgetMaxPerDay } : {}),
        ...(opts.timeoutMinutes !== undefined ? { timeoutMinutes: opts.timeoutMinutes } : {}),
      }),
      ...(opts.stateFile ? { stateFile: opts.stateFile } : {}),
    });
    return { service, deps, log, prompts, uploads, events, clock, polls: () => polls };
  }

  it('text to video: uploads a blank start image and fills every placeholder', async () => {
    const { service, prompts, uploads } = setup({ videos: { workflow: 'video.json', prompt: 'An adult woman with long pink hair.', width: 768, height: 512 } });
    const clip = await service.generate({ prompt: 'She waves. Audio: a giggle.', seconds: 3, seed: 7 }, 'p/nyx');
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.name).toBe('rpchat-video-blank.png');
    expect(uploads[0]!.bytes.subarray(1, 4).toString()).toBe('PNG');
    const sent = prompts[0];
    expect(sent['10'].inputs.value).toBe('2d anime style, sakuga_style. An adult woman with long pink hair. She waves. Audio: a giggle.');
    expect(sent['11'].inputs.value).toBe(7);
    expect(sent['12'].inputs.value).toBe(3);
    expect(sent['14'].inputs.value).toBe(768);
    expect(sent['15'].inputs.value).toBe(512);
    expect(sent['16'].inputs.value).toBe(false);
    expect(sent['17'].inputs.image).toBe('rpchat-video-blank.png');
    expect(clip).toMatchObject({ fromImage: false, seed: 7, seconds: 4.46, width: 544, height: 768, usedToday: 1, dailyLimit: 20 });
    expect(clip.file).toMatchObject({ source: 'home', kind: 'video', mime: 'video/mp4', bytes: MP4.length });
    expect(clip.file.path).toMatch(/^videos\/.+\.mp4$/);
    expect(fs.readFileSync(path.join(dir, 'home', clip.file.path))).toEqual(MP4);
  });

  it('image to video: uploads the start image and sets fromImage', async () => {
    const { service, prompts, uploads, log } = setup();
    const clip = await service.generate({ prompt: 'she smiles', seconds: 4, imageFile: path.join(dir, 'home', 'images', 'selfie.png') }, 'p/nyx');
    expect(uploads).toEqual([{ name: 'rpchat-video-start.png', bytes: PNG }]);
    expect(prompts[0]['16'].inputs.value).toBe(true);
    expect(prompts[0]['17'].inputs.image).toBe('rpchat-video-start.png');
    // Default text-to-video size is still filled in; the graph ignores it when animating.
    expect(prompts[0]['14'].inputs.value).toBe(512);
    expect(clip.fromImage).toBe(true);
    // The MP4 of "Save MP4", not the preview.
    expect(log).toContain('view nyx-video_job1.mp4');
  });

  it('keyframes: an end frame, an exact frame count and the fps', async () => {
    fs.writeFileSync(
      path.join(dir, 'keys.json'),
      JSON.stringify({
        ...WORKFLOW,
        '20': { class_type: 'PrimitiveBoolean', inputs: { value: '{{hasLastImage}}' } },
        '21': { class_type: 'LoadImage', inputs: { image: '{{lastImage}}' } },
        '22': { class_type: 'PrimitiveInt', inputs: { value: '{{frames}}' } },
        '23': { class_type: 'PrimitiveInt', inputs: { value: '{{fps}}' } },
      }),
    );
    fs.writeFileSync(path.join(dir, 'home', 'images', 'end.png'), PNG);
    const { service, prompts, uploads } = setup({ videos: { workflow: 'keys.json', fps: 25 } });
    const clip = await service.generate(
      { prompt: 'she turns', seconds: 4, frames: 169, imageFile: path.join(dir, 'home', 'images', 'selfie.png'), lastImageFile: path.join(dir, 'home', 'images', 'end.png') },
      'p/nyx',
    );
    expect(uploads.map((u) => u.name)).toEqual(['rpchat-video-start.png', 'rpchat-video-end.png']);
    const sent = prompts[0];
    expect(sent['20'].inputs.value).toBe(true);
    expect(sent['21'].inputs.image).toBe('rpchat-video-end.png');
    expect(sent['22'].inputs.value).toBe(169);
    expect(sent['23'].inputs.value).toBe(25);
    // seconds follows the frame count.
    expect(sent['12'].inputs.value).toBe(6.76);
    expect(clip).toMatchObject({ fromImage: true, toImage: true, frames: 169 });

    // Without an end frame the loader still gets a (blank) file and the switch is off; frames = seconds × fps.
    const again = setup({ videos: { workflow: 'keys.json' } });
    const plain = await again.service.generate({ prompt: 'p', seconds: 3 }, 'p/nyx');
    expect(again.uploads.map((u) => u.name)).toEqual(['rpchat-video-blank.png', 'rpchat-video-blank.png']);
    expect(again.prompts[0]['20'].inputs.value).toBe(false);
    expect(again.prompts[0]['22'].inputs.value).toBe(72);
    expect(again.prompts[0]['23'].inputs.value).toBe(24);
    expect(plain).toMatchObject({ toImage: false, frames: 72 });
  });

  it('checks frames and lastImage', () => {
    expect(parseVideoRequest({ prompt: 'p', frames: 97, lastImage: { source: 'home', path: 'images/b.png' } })).toMatchObject({ frames: 97, lastImage: 'home:images/b.png' });
    expect(() => parseVideoRequest({ prompt: 'p', frames: 0 })).toThrow(/frames/);
    expect(() => parseVideoRequest({ prompt: 'p', frames: 2.5 })).toThrow(/frames/);
    expect(() => parseVideoRequest({ prompt: 'p', frames: 601 })).toThrow(/frames/);
    expect(() => parseVideoRequest({ prompt: 'p', lastImage: 5 })).toThrow(/lastImage/);
  });

  it('fails clearly without a generator or a video workflow', async () => {
    await expect(setup({ settings: { comfyUrl: '' } }).service.generate({ prompt: 'p', seconds: 4 }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'not-configured' } });
    await expect(setup({ videos: null }).service.generate({ prompt: 'p', seconds: 4 }, 'p/nyx')).rejects.toThrow(/videos\.workflow/);
    await expect(setup({ failRun: true }).service.generate({ prompt: 'p', seconds: 4 }, 'p/nyx')).rejects.toThrow(/CUDA out of memory/);
  });

  it('gives up after fifteen minutes and does not count the clip', async () => {
    const { service, clock } = setup({ historyAfter: Infinity });
    const started = clock.t;
    await expect(service.generate({ prompt: 'p', seconds: 6 }, 'p/nyx')).rejects.toThrow(/not ready within 900 s/);
    expect(VIDEO_TIMEOUT_MS).toBe(15 * 60 * 1000);
    expect(clock.t - started).toBeGreaterThanOrEqual(VIDEO_TIMEOUT_MS);
    expect(service.usedToday('p/nyx')).toBe(0);
  });

  it('takes the timeout from the videos.timeoutMinutes setting', async () => {
    const { service } = setup({ historyAfter: Infinity, timeoutMinutes: 25 });
    await expect(service.generate({ prompt: 'p', seconds: 6 }, 'p/nyx')).rejects.toThrow(/not ready within 1500 s/);
  });

  describe('last frame', () => {
    const withLastFrameNode = () =>
      fs.writeFileSync(
        path.join(dir, 'video.json'),
        JSON.stringify({ ...WORKFLOW, '61': { class_type: 'SaveImage', inputs: { images: ['60', 0], filename_prefix: 'rpchat/nyx-last' }, _meta: { title: 'Last frame' } } }),
      );

    it('saves the "Last frame" PNG in images/ and returns it beside the clip', async () => {
      withLastFrameNode();
      const { service, log } = setup({ lastFrameOutput: true });
      const clip = await service.generate({ prompt: 'p', seconds: 4 }, 'p/nyx');
      expect(log).toContain('view nyx-last_job1.png');
      expect(clip.lastFrame).toMatchObject({ source: 'home', kind: 'image', mime: 'image/png', bytes: PNG.length });
      expect(clip.lastFrame!.path).toBe(`images/${path.basename(clip.file.path, '.mp4')}-last.png`);
      expect(fs.readFileSync(path.join(dir, 'home', clip.lastFrame!.path))).toEqual(PNG);
    });

    it('puts it in video-ready', async () => {
      withLastFrameNode();
      const { service, events } = setup({ lastFrameOutput: true });
      await service.submit({ prompt: 'p', seconds: 4 }, 'p/nyx', 'part1');
      await flush(() => events.length > 0);
      expect(events[0]).toMatchObject({ name: 'video-ready', data: { id: 'part1', lastFrame: { source: 'home', kind: 'image', mime: 'image/png' } } });
    });

    it('has none without the node, and none (no error) when the PNG cannot be fetched', async () => {
      const plain = await setup({ lastFrameOutput: true }).service.generate({ prompt: 'p', seconds: 4 }, 'p/nyx');
      expect(plain.lastFrame).toBeUndefined();
      withLastFrameNode();
      const broken = await setup({ lastFrameOutput: true, lastFrameFails: true }).service.generate({ prompt: 'p', seconds: 4 }, 'p/nyx');
      expect(broken.lastFrame).toBeUndefined();
      expect(broken.file.path).toMatch(/\.mp4$/);
    });
  });

  it('wait: false raises video-ready with the file and length', async () => {
    const { service, events } = setup();
    const r = await service.submit({ prompt: 'p', seconds: 4 }, 'p/nyx', 'wave');
    expect(r).toMatchObject({ id: 'wave', queued: 0, usedToday: 1, dailyLimit: 20 });
    await flush(() => events.length > 0);
    expect(events[0]).toMatchObject({
      name: 'video-ready',
      data: { characterRef: 'p/nyx', id: 'wave', requestId: r.requestId, seconds: 4.46, fromImage: false, file: { source: 'home', kind: 'video', mime: 'video/mp4' } },
    });
  });

  it('wait: false raises video-failed when the clip cannot be made', async () => {
    const { service, events } = setup({ failRun: true });
    await service.submit({ prompt: 'p', seconds: 4 }, 'p/nyx', 'wave');
    await flush(() => events.length > 0);
    expect(events[0]).toMatchObject({ name: 'video-failed', data: { id: 'wave', reason: 'failed', error: expect.stringContaining('CUDA') } });
    expect(service.usedToday('p/nyx')).toBe(0);
  });

  it('keeps to the daily limit per character, across restarts, until the next day', async () => {
    const stateFile = path.join(dir, 'data', 'videos-today.json');
    const clock = { t: Date.parse('2026-12-13T12:00:00') };
    const first = setup({ dailyLimit: 2, stateFile, clock });
    await first.service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx');
    await first.service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx');
    await expect(first.service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'daily-limit', used: 2, limit: 2 } });
    await expect(first.service.submit({ prompt: 'p', seconds: 1 }, 'p/nyx', 'x')).rejects.toThrow(/2 of 2 clips today/);
    // Another character has its own count.
    await expect(first.service.generate({ prompt: 'p', seconds: 1 }, 'p/luna')).resolves.toMatchObject({ usedToday: 1 });
    // A restarted server remembers.
    const again = setup({ dailyLimit: 2, stateFile, clock });
    expect(await again.service.status('p/nyx')).toMatchObject({ available: false, usedToday: 2, dailyLimit: 2 });
    // Tomorrow it starts over.
    clock.t += 24 * 3600_000;
    await expect(again.service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx')).resolves.toMatchObject({ usedToday: 1 });
  });

  describe('budgets', () => {
    const feed = (perDay = 3, queued?: number): CharacterVideos => ({ workflow: 'video.json', budgets: { feed: { perDay, ...(queued ? { queued } : {}) }, custom: { perDay: 1 } } });

    it('counts a budget apart from the main count, and says so in the clip', async () => {
      const { service } = setup({ videos: feed(3), dailyLimit: 1 });
      const plain = await service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx');
      expect(plain).toMatchObject({ usedToday: 1, dailyLimit: 1 });
      expect(plain).not.toHaveProperty('budget');
      // The main count is spent; the feed is not.
      await expect(service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'daily-limit', used: 1, limit: 1 } });
      const clip = await service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx');
      expect(clip).toMatchObject({ budget: 'feed', usedToday: 1, dailyLimit: 3 });
      expect(service.usedToday('p/nyx')).toBe(1);
      expect(service.usedToday('p/nyx', 'feed')).toBe(1);
      expect(service.usedToday('p/nyx', 'custom')).toBe(0);
    });

    it('caps a budget at min(declared perDay, budgetMaxPerDay)', async () => {
      const low = setup({ videos: feed(5), budgetMaxPerDay: 2 });
      await low.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx');
      await expect(low.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx')).resolves.toMatchObject({ usedToday: 2, dailyLimit: 2 });
      await expect(low.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx')).rejects.toMatchObject({
        details: { reason: 'daily-limit', used: 2, limit: 2, budget: 'feed' },
        message: expect.stringContaining('budget "feed"'),
      });
      // The setting's default (12) is above the declared 5: the declaration wins.
      expect(await setup({ videos: feed(5) }).service.status('p/nyx', 'feed')).toMatchObject({ dailyLimit: 5 });
      // 0 turns budgets off.
      const off = setup({ videos: feed(5), budgetMaxPerDay: 0 });
      await expect(off.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx')).rejects.toThrow(/budgetMaxPerDay setting is 0/);
    });

    it('has no daily limit with the unlimited setting, or a budget without perDay', async () => {
      const videos: CharacterVideos = { workflow: 'video.json', budgets: { feed: {}, capped: { perDay: 2 }, zero: { perDay: 0 } } };
      const free = setup({ videos, dailyLimit: 1, budgetMaxPerDay: 1, unlimited: true });
      for (let i = 1; i <= 3; i++) {
        await expect(free.service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx')).resolves.toMatchObject({ usedToday: i, dailyLimit: null });
        await expect(free.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx')).resolves.toMatchObject({ budget: 'feed', usedToday: i, dailyLimit: null });
      }
      // A budget's own perDay still holds.
      expect(await free.service.status('p/nyx')).toMatchObject({
        available: true,
        usedToday: 3,
        dailyLimit: null,
        budgets: { feed: { usedToday: 3, dailyLimit: null }, capped: { dailyLimit: 2 }, zero: { dailyLimit: null } },
      });
      await free.service.generate({ prompt: 'p', seconds: 1, budget: 'capped' }, 'p/nyx');
      await free.service.generate({ prompt: 'p', seconds: 1, budget: 'capped' }, 'p/nyx');
      await expect(free.service.generate({ prompt: 'p', seconds: 1, budget: 'capped' }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'daily-limit', limit: 2 } });

      // Without the setting, a budget with no perDay takes the server's cap.
      const capped = setup({ videos, budgetMaxPerDay: 4 });
      expect(await capped.service.status('p/nyx', 'feed')).toMatchObject({ available: true, dailyLimit: 4 });
      expect(await capped.service.status('p/nyx', 'zero')).toMatchObject({ dailyLimit: 4 });
      expect(await capped.service.status('p/nyx')).toMatchObject({ dailyLimit: 20 });
    });

    it('keeps each budget to its own line, beside the main one', async () => {
      const { service } = setup({ videos: { workflow: 'video.json', budgets: { feed: { perDay: 10, queued: 2 }, custom: { perDay: 5 } } } });
      const two = [1, 2].map(() => service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx'));
      await expect(service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'busy' }, message: expect.stringContaining('budget "feed"') });
      // "custom" (queued defaults to 1) and the main count still have room.
      const custom = service.generate({ prompt: 'p', seconds: 1, budget: 'custom' }, 'p/nyx');
      await expect(service.generate({ prompt: 'p', seconds: 1, budget: 'custom' }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'busy' } });
      const main = service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx');
      expect((await service.status('p/nyx', 'feed')).reason).toMatch(/2 clips of budget "feed" are already in line/);
      await Promise.all([...two, custom, main]);
      // A refused call took no place in the count.
      expect(service.usedToday('p/nyx', 'feed')).toBe(2);
      expect(service.usedToday('p/nyx', 'custom')).toBe(1);
    });

    it('keeps the safety cap on all clips in line', async () => {
      const { service } = setup();
      const refs = ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => service.generate({ prompt: 'p', seconds: 1 }, `p/${c}`));
      await expect(service.generate({ prompt: 'p', seconds: 1 }, 'p/g')).rejects.toMatchObject({ details: { reason: 'busy' }, message: expect.stringMatching(/^6 clips are already in line/) });
      await Promise.all(refs);
    });

    it('rejects a budget the character did not declare, naming the ones it did', async () => {
      const { service } = setup({ videos: feed() });
      await expect(service.generate({ prompt: 'p', seconds: 1, budget: 'stories' }, 'p/nyx')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('(feed, custom)') });
      await expect(service.status('p/nyx', 'stories')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(setup().service.submit({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx', 'x')).rejects.toThrow(/declares no videos.budgets/);
      // "constructor" is not a declared budget either.
      await expect(service.generate({ prompt: 'p', seconds: 1, budget: 'constructor' }, 'p/nyx')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(service.usedToday('p/nyx')).toBe(0);
    });

    it('reports a budget, or the main count with every budget', async () => {
      const { service } = setup({ videos: feed(4, 2), dailyLimit: 7 });
      await service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx');
      expect(await service.status('p/nyx', 'feed')).toEqual({ available: true, queued: 0, inLine: 0, maxInLine: 2, usedToday: 1, dailyLimit: 4, budget: 'feed' });
      expect(await service.status('p/nyx')).toEqual({
        available: true,
        queued: 0,
        inLine: 0,
        maxInLine: 3,
        usedToday: 0,
        dailyLimit: 7,
        budgets: { feed: { usedToday: 1, dailyLimit: 4, queued: 0, maxQueued: 2 }, custom: { usedToday: 0, dailyLimit: 1, queued: 0, maxQueued: 1 } },
      });
      await service.generate({ prompt: 'p', seconds: 1, budget: 'custom' }, 'p/nyx');
      expect(await service.status('p/nyx', 'custom')).toMatchObject({ available: false, reason: expect.stringContaining('1 of 1 clips of budget "custom"'), budget: 'custom' });
      // No budgets declared: no budgets key.
      expect(await setup().service.status('p/nyx')).not.toHaveProperty('budgets');
    });

    it('puts the budget and its count in video-ready and video-failed', async () => {
      const ok = setup({ videos: feed(3) });
      const r = await ok.service.submit({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx', 'post');
      expect(r).toMatchObject({ id: 'post', budget: 'feed', usedToday: 1, dailyLimit: 3 });
      await flush(() => ok.events.length > 0);
      expect(ok.events[0]).toMatchObject({ name: 'video-ready', data: { id: 'post', budget: 'feed', usedToday: 1, dailyLimit: 3 } });
      const bad = setup({ videos: feed(3), failRun: true });
      await bad.service.submit({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx', 'post');
      await flush(() => bad.events.length > 0);
      expect(bad.events[0]).toMatchObject({ name: 'video-failed', data: { id: 'post', budget: 'feed', usedToday: 0, dailyLimit: 3, reason: 'failed' } });
      expect(bad.service.usedToday('p/nyx', 'feed')).toBe(0);
    });

    it('keeps budget counts across restarts in the same file, until the next day', async () => {
      const stateFile = path.join(dir, 'data', 'videos-today.json');
      const clock = { t: Date.parse('2026-12-13T23:00:00') };
      const first = setup({ videos: feed(2), stateFile, clock });
      await first.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx');
      await first.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx');
      await first.service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx');
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual({ 'p/nyx#feed': { day: '2026-12-13', n: 2 }, 'p/nyx': { day: '2026-12-13', n: 1 } });
      const again = setup({ videos: feed(2), stateFile, clock });
      expect(await again.service.status('p/nyx', 'feed')).toMatchObject({ available: false, usedToday: 2, dailyLimit: 2 });
      expect(await again.service.status('p/nyx')).toMatchObject({ usedToday: 1, budgets: { feed: { usedToday: 2 } } });
      // Past midnight on the server's clock, every count starts over.
      clock.t = Date.parse('2026-12-14T00:30:00');
      expect(await again.service.status('p/nyx', 'feed')).toMatchObject({ available: true, usedToday: 0 });
      await expect(again.service.generate({ prompt: 'p', seconds: 1, budget: 'feed' }, 'p/nyx')).resolves.toMatchObject({ usedToday: 1 });
      expect(JSON.parse(fs.readFileSync(stateFile, 'utf8'))).toEqual({ 'p/nyx#feed': { day: '2026-12-14', n: 1 } });
    });
  });

  it('makes one clip at a time and refuses a long line', async () => {
    const { service } = setup();
    const jobs = [1, 2, 3].map(() => service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx'));
    await expect(service.generate({ prompt: 'p', seconds: 1 }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'busy' } });
    expect(new Set((await Promise.all(jobs)).map((j) => j.file.path)).size).toBe(3);
    expect(service.usedToday('p/nyx')).toBe(3);
  });

  it('shares the GPU queue with pictures: a picture waits for the clip before it', async () => {
    const queue = new GpuQueue();
    const { service, deps, log } = setup({ queue, historyAfter: 3 });
    const images = new ImageGenService({ ...deps, queue, character: () => ({ images: { prompt: 'her' }, dir }), settings: () => ({ ...DEFAULT_IMAGE_GEN_SETTINGS, comfyUrl: 'http://gpu:8188/', checkpoint: 'x.safetensors' }) });
    const clip = service.submit({ prompt: 'p', seconds: 4 }, 'p/nyx', 'wave');
    await clip;
    const picture = images.generate({ prompt: 'selfie', kind: 'selfie' }, 'p/nyx');
    expect((await images.status()).queued).toBe(1);
    await picture;
    // The picture's graph went to ComfyUI only once the clip was fetched.
    const clipDone = log.indexOf('view nyx-video_job1.mp4');
    expect(clipDone).toBeGreaterThan(-1);
    expect(log.indexOf('prompt video2')).toBeGreaterThan(clipDone);
  });
});

describe('sdk.videos handler', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-videos-h-'));
    fs.mkdirSync(path.join(dir, 'home', 'images'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'home', 'images', 'selfie.png'), PNG);
    fs.mkdirSync(path.join(dir, 'pack', 'media'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pack', 'media', 'still.jpg'), PNG);
    fs.writeFileSync(path.join(dir, 'pack', 'media', 'song.mp3'), PNG);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('finds the start image in the home or the pack and routes for the calling character', async () => {
    const calls: unknown[] = [];
    const h = new ServerVideosHandler(
      {
        generate: async (job, ref) => {
          calls.push(['generate', job, ref]);
          return {} as never;
        },
        submit: async (job, ref, id) => {
          calls.push(['submit', job, ref, id]);
          return { id, requestId: 'r', queued: 0, usedToday: 1, dailyLimit: 20 };
        },
        status: async (ref, budget) => {
          calls.push(['status', ref, budget]);
          return { available: true, queued: 0, inLine: 0, maxInLine: 3, usedToday: 0, dailyLimit: 20 };
        },
      },
      { packRoot: () => path.join(dir, 'pack'), homeDir: () => path.join(dir, 'home') },
    );
    const ctx = { packId: 'p', characterId: 'nyx', sessionId: 's' } as ActionContext;
    await h.invoke('generate', [{ prompt: 'a', image: 'home:images/selfie.png' }] as Json[], ctx);
    await h.invoke('generate', [{ prompt: 'b', image: 'media/still.jpg', wait: false, id: 'x' }] as Json[], ctx);
    await h.invoke('generate', [{ prompt: 'c', seconds: 2 }] as Json[], ctx);
    await h.invoke('generate', [{ prompt: 'd', budget: 'feed', wait: false }] as Json[], ctx);
    expect(calls).toEqual([
      ['generate', { prompt: 'a', seconds: 4, imageFile: path.join(dir, 'home', 'images', 'selfie.png') }, 'p/nyx'],
      ['submit', { prompt: 'b', seconds: 4, imageFile: path.join(dir, 'pack', 'media', 'still.jpg') }, 'p/nyx', 'x'],
      ['generate', { prompt: 'c', seconds: 2 }, 'p/nyx'],
      ['submit', { prompt: 'd', seconds: 4, budget: 'feed' }, 'p/nyx', 'video'],
    ]);
    await expect(h.invoke('generate', [{ prompt: 'a', budget: 'Feed!' }] as Json[], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await h.invoke('status', [{ budget: 'feed' }] as Json[], ctx);
    expect(calls.at(-1)).toEqual(['status', 'p/nyx', 'feed']);
    await expect(h.invoke('status', [{ budget: 3 }] as Json[], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(h.invoke('generate', [{ prompt: 'a', image: 'media/song.mp3' }] as Json[], ctx)).rejects.toThrow(/must be a picture/);
    await expect(h.invoke('generate', [{ prompt: 'a', image: 'home:images/none.png' }] as Json[], ctx)).rejects.toThrow(/not a file/);
    await expect(h.invoke('generate', [{ prompt: 'a', image: 'home:../../etc/passwd.png' }] as Json[], ctx)).rejects.toThrow(/leaves the character home/);
    await expect(h.invoke('status', [], ctx)).resolves.toMatchObject({ available: true, dailyLimit: 20 });
    await expect(h.invoke('nope', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
  });
});
