/**
 * `sdk.images` on the server against a fake ComfyUI (no GPU, no network): request checks, prompt
 * composition, the graph sent, polling, saving, the queue and the events of `wait: false`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, CharacterImages, HostEvent, ImageGenSettings, Json } from '@rp/shared';
import { DEFAULT_IMAGE_GEN_SETTINGS } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BASE_NEGATIVE, ImageGenService, ServerImagesHandler, composePrompts, fillWorkflow, parseGenerate } from './images.js';

const logger = { info: () => undefined, warn: () => undefined };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

describe('parseGenerate', () => {
  it('fills in defaults', () => {
    expect(parseGenerate({ prompt: ' mirror selfie ' })).toEqual({ prompt: 'mirror selfie', kind: 'selfie', wait: true, id: 'image' });
  });

  it('keeps the outfit for a selfie only', () => {
    expect(parseGenerate({ prompt: 'p', outfit: 'red dress' }).outfit).toBe('red dress');
    expect(parseGenerate({ prompt: 'p', kind: 'picture', outfit: 'red dress' }).outfit).toBeUndefined();
  });

  it('rejects bad requests', () => {
    expect(() => parseGenerate({})).toThrow(/prompt is required/);
    expect(() => parseGenerate({ prompt: 'p', kind: 'video' })).toThrow(/kind/);
    expect(() => parseGenerate({ prompt: 'p', width: 1001 })).toThrow(/multiple of 8/);
    expect(() => parseGenerate({ prompt: 'p', wait: 'no' })).toThrow(/boolean/);
  });

  it('refuses anything that reads as a minor, and allows adult ages', () => {
    for (const prompt of ['a schoolgirl at her desk', 'teen girl selfie', 'loli', '16 years old', 'aged 15', '14yo']) {
      expect(() => parseGenerate({ prompt }), prompt).toThrow(/adults/);
    }
    expect(() => parseGenerate({ prompt: 'p', outfit: 'little girl dress' })).toThrow(/adults/);
    expect(parseGenerate({ prompt: '22 years old woman, smiling' }).prompt).toContain('22');
  });
});

describe('composePrompts', () => {
  const look: CharacterImages = { prompt: 'goth girl, black bob, green eyes', negative: 'blonde' };
  it('puts the look and outfit first for a selfie', () => {
    expect(composePrompts({ prompt: 'cafe', kind: 'selfie', outfit: 'hoodie' }, look)).toEqual({
      prompt: 'goth girl, black bob, green eyes, wearing hoodie, cafe, adult',
      negative: `${BASE_NEGATIVE}, blonde`,
    });
  });

  it('leaves the look out of a picture', () => {
    expect(composePrompts({ prompt: 'a cat', kind: 'picture', negative: 'dogs' }, look)).toEqual({ prompt: 'a cat', negative: `${BASE_NEGATIVE}, dogs` });
  });
});

describe('fillWorkflow', () => {
  it('fills whole placeholders with typed values and inline ones as text', () => {
    const graph = { '1': { inputs: { seed: '{{seed}}', text: '{{prompt}}, masterpiece', other: '{{unknown}}', list: ['{{width}}'] } } };
    expect(fillWorkflow(graph, { seed: 7, prompt: 'cat', width: 512 })).toEqual({ '1': { inputs: { seed: 7, text: 'cat, masterpiece', other: '{{unknown}}', list: [512] } } });
  });
});

describe('ImageGenService', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-images-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function setup(opts: { settings?: Partial<ImageGenSettings>; look?: CharacterImages; historyAfter?: number; refuse?: boolean; failDraw?: boolean } = {}) {
    const requests: Array<{ url: string; method: string; body?: any }> = [];
    let polls = 0;
    let clock = 0;
    const res = (status: number, body: unknown, bytes?: Buffer) => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
      arrayBuffer: async () => (bytes ?? Buffer.alloc(0)).buffer.slice((bytes ?? Buffer.alloc(0)).byteOffset, (bytes ?? Buffer.alloc(0)).byteOffset + (bytes ?? Buffer.alloc(0)).length),
    });
    const uploads: string[] = [];
    const fetch = async (url: string, init: { method?: string; body?: unknown } = {}) => {
      const u = new URL(url);
      requests.push({ url, method: init.method ?? 'GET', ...(typeof init.body === 'string' ? { body: JSON.parse(init.body) } : {}) });
      if (u.pathname === '/upload/image') {
        const file = (init.body as FormData).get('image') as File;
        uploads.push(file.name);
        return res(200, { name: file.name, subfolder: '' });
      }
      if (u.pathname === '/system_stats') return res(200, {});
      if (u.pathname === '/prompt') return opts.refuse ? res(400, { error: { message: 'Prompt outputs failed validation' }, node_errors: { '4': 'ckpt' } }) : res(200, { prompt_id: 'job1' });
      if (u.pathname === '/history/job1') {
        polls++;
        if (polls < (opts.historyAfter ?? 2)) return res(200, {});
        if (opts.failDraw) return res(200, { job1: { status: { status_str: 'error', messages: [['execution_error', { exception_message: 'OOM' }]] }, outputs: {} } });
        return res(200, { job1: { status: { status_str: 'success' }, outputs: { '9': { images: [{ filename: 'rpchat_0001.png', subfolder: '', type: 'output' }] } } } });
      }
      if (u.pathname === '/view') return res(200, null, PNG);
      return res(404, null);
    };
    const events: HostEvent[] = [];
    const service = new ImageGenService({
      settings: () => ({ ...DEFAULT_IMAGE_GEN_SETTINGS, comfyUrl: 'http://gpu:8188/', checkpoint: 'sdxl/base.safetensors', ...opts.settings }),
      character: () => ({ ...(opts.look === undefined ? { images: { prompt: 'goth girl, black bob' } } : opts.look ? { images: opts.look } : {}), dir }),
      homeDir: () => path.join(dir, 'home'),
      emit: (e) => events.push(e),
      logger,
      fetch: fetch as never,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    return { service, requests, events, uploads, polls: () => polls };
  }

  it('draws a selfie with the default graph and saves it in the home', async () => {
    const { service, requests } = setup();
    const img = await service.generate({ prompt: 'mirror selfie', kind: 'selfie', outfit: 'hoodie', seed: 42 }, 'p/nyx');
    expect(img).toMatchObject({ prompt: 'goth girl, black bob, wearing hoodie, mirror selfie, adult', seed: 42, width: 832, height: 1216 });
    expect(img.file).toMatchObject({ source: 'home', kind: 'image', mime: 'image/png', bytes: PNG.length });
    expect(img.file.path).toMatch(/^images\/.+\.png$/);
    expect(fs.readFileSync(path.join(dir, 'home', img.file.path))).toEqual(PNG);
    const sent = requests.find((r) => r.url === 'http://gpu:8188/prompt')!.body.prompt;
    expect(sent['4'].inputs.ckpt_name).toBe('sdxl/base.safetensors');
    expect(sent['3'].inputs).toMatchObject({ seed: 42, steps: 28, cfg: 6, sampler_name: 'dpmpp_2m', scheduler: 'karras' });
    expect(sent['7'].inputs.text).toContain('child');
    expect(requests.at(-1)!.url).toContain('/view?filename=rpchat_0001.png');
  });

  it('uses the character workflow with its placeholders', async () => {
    fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify({ '1': { class_type: 'X', inputs: { text: '{{prompt}}', seed: '{{seed}}', ckpt: '{{checkpoint}}' } } }));
    const { service, requests } = setup({ look: { prompt: 'her', workflow: 'flow.json', checkpoint: 'own.safetensors' } });
    await service.generate({ prompt: 'beach', kind: 'selfie', seed: 3 }, 'p/nyx');
    expect(requests.find((r) => r.url.endsWith('/prompt'))!.body.prompt).toEqual({ '1': { class_type: 'X', inputs: { text: 'her, beach, adult', seed: 3, ckpt: 'own.safetensors' } } });
  });

  it('img2img: the default graph encodes the start picture and samples it at the strength', async () => {
    fs.writeFileSync(path.join(dir, 'start.png'), PNG);
    const { service, requests, uploads } = setup();
    const img = await service.generate({ prompt: 'arms up', kind: 'selfie', seed: 1, imageFile: path.join(dir, 'start.png'), strength: 0.55 }, 'p/nyx');
    expect(uploads).toEqual(['rpchat-image-init.png']);
    const sent = requests.find((r) => r.url.endsWith('/prompt'))!.body.prompt;
    expect(sent['10']).toEqual({ class_type: 'LoadImage', inputs: { image: 'rpchat-image-init.png' } });
    expect(sent['11'].inputs).toMatchObject({ image: ['10', 0], width: 832, height: 1216 });
    expect(sent['5']).toEqual({ class_type: 'VAEEncode', inputs: { pixels: ['11', 0], vae: ['4', 2] } });
    expect(sent['3'].inputs).toMatchObject({ denoise: 0.55, latent_image: ['5', 0] });
    expect(img.denoise).toBe(0.55);
    // Without a start picture: an empty latent at denoise 1, nothing uploaded.
    const plain = setup();
    const txt = await plain.service.generate({ prompt: 'p', kind: 'picture' }, 'p/nyx');
    const sent2 = plain.requests.find((r) => r.url.endsWith('/prompt'))!.body.prompt;
    expect(sent2['5'].class_type).toBe('EmptyLatentImage');
    expect(sent2['3'].inputs.denoise).toBe(1);
    expect(plain.uploads).toEqual([]);
    expect(txt).not.toHaveProperty('denoise');
  });

  it('img2img in a character workflow: initImage, hasInitImage and denoise', async () => {
    fs.writeFileSync(path.join(dir, 'start.png'), PNG);
    fs.writeFileSync(path.join(dir, 'flow.json'), JSON.stringify({ '1': { class_type: 'X', inputs: { img: '{{initImage}}', on: '{{hasInitImage}}', d: '{{denoise}}' } } }));
    const a = setup({ look: { prompt: 'her', workflow: 'flow.json' } });
    await a.service.generate({ prompt: 'p', kind: 'selfie', imageFile: path.join(dir, 'start.png') }, 'p/nyx');
    expect(a.requests.find((r) => r.url.endsWith('/prompt'))!.body.prompt['1'].inputs).toEqual({ img: 'rpchat-image-init.png', on: true, d: 0.6 });
    const b = setup({ look: { prompt: 'her', workflow: 'flow.json' } });
    await b.service.generate({ prompt: 'p', kind: 'selfie' }, 'p/nyx');
    expect(b.requests.find((r) => r.url.endsWith('/prompt'))!.body.prompt['1'].inputs).toEqual({ img: 'rpchat-image-blank.png', on: false, d: 1 });
  });

  it('checks image and strength', () => {
    expect(parseGenerate({ prompt: 'p', image: { source: 'home', path: 'images/a.png' }, strength: 0.4 })).toMatchObject({ image: 'home:images/a.png', strength: 0.4 });
    expect(() => parseGenerate({ prompt: 'p', strength: 0.4 })).toThrow(/needs an image/);
    expect(() => parseGenerate({ prompt: 'p', image: 'a.png', strength: 1.5 })).toThrow(/strength/);
    expect(() => parseGenerate({ prompt: 'p', image: 7 })).toThrow(/image/);
  });

  it('fails clearly when nothing is configured, refused or broken', async () => {
    await expect(setup({ settings: { comfyUrl: '' } }).service.generate({ prompt: 'p', kind: 'picture' }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'not-configured' } });
    await expect(setup({ look: null as never }).service.generate({ prompt: 'p', kind: 'selfie' }, 'p/nyx')).rejects.toThrow(/images.prompt/);
    await expect(setup({ settings: { checkpoint: '' }, look: { prompt: 'x' } }).service.generate({ prompt: 'p', kind: 'selfie' }, 'p/nyx')).rejects.toThrow(/checkpoint/);
    await expect(setup({ refuse: true }).service.generate({ prompt: 'p', kind: 'picture' }, 'p/nyx')).rejects.toThrow(/failed validation/);
    await expect(setup({ failDraw: true }).service.generate({ prompt: 'p', kind: 'picture' }, 'p/nyx')).rejects.toThrow(/OOM/);
  });

  it('wait: false raises image-ready for the character', async () => {
    const { service, events } = setup();
    const r = await service.submit({ prompt: 'p', kind: 'picture' }, 'p/nyx', 'sketch');
    expect(r).toMatchObject({ id: 'sketch', queued: 0 });
    for (let i = 0; i < 200 && events.length === 0; i++) await new Promise((res) => setTimeout(res, 2));
    expect(events[0]).toMatchObject({ name: 'image-ready', data: { characterRef: 'p/nyx', id: 'sketch', requestId: r.requestId } });
  });

  it('wait: false raises image-failed when drawing fails', async () => {
    const { service, events } = setup({ failDraw: true });
    await service.submit({ prompt: 'p', kind: 'picture' }, 'p/nyx', 'sketch');
    for (let i = 0; i < 200 && events.length === 0; i++) await new Promise((res) => setTimeout(res, 2));
    expect(events[0]).toMatchObject({ name: 'image-failed', data: { id: 'sketch', error: expect.stringContaining('OOM') } });
  });

  it('draws one picture at a time and refuses a long queue', async () => {
    const { service } = setup();
    const jobs = Array.from({ length: 5 }, () => service.generate({ prompt: 'p', kind: 'picture' }, 'p/nyx'));
    await expect(service.generate({ prompt: 'p', kind: 'picture' }, 'p/nyx')).rejects.toMatchObject({ details: { reason: 'busy' } });
    expect((await Promise.all(jobs)).map((j) => j.file.path)).toHaveLength(5);
    expect((await service.status()).queued).toBe(0);
  });
});

describe('sdk.images handler', () => {
  it('routes generate and status for the calling character', async () => {
    const calls: unknown[] = [];
    const h = new ServerImagesHandler({
      generate: async (req, ref) => {
        calls.push(['generate', req, ref]);
        return { file: { source: 'home', path: 'images/a.png', kind: 'image', mime: 'image/png', bytes: 1 }, prompt: 'x', seed: 1, width: 8, height: 8, durationMs: 1 };
      },
      submit: async (req, ref, id) => {
        calls.push(['submit', req, ref, id]);
        return { id, requestId: 'r', queued: 0 };
      },
      status: async () => ({ available: true, queued: 0 }),
    });
    const ctx = { packId: 'p', characterId: 'nyx', sessionId: 's' } as ActionContext;
    await h.invoke('generate', [{ prompt: 'a' }] as Json[], ctx);
    await h.invoke('generate', [{ prompt: 'b', wait: false, id: 'x' }] as Json[], ctx);
    expect(calls).toEqual([
      ['generate', { prompt: 'a', kind: 'selfie' }, 'p/nyx'],
      ['submit', { prompt: 'b', kind: 'selfie' }, 'p/nyx', 'x'],
    ]);
    await expect(h.invoke('status', [], ctx)).resolves.toEqual({ available: true, queued: 0 });
    await expect(h.invoke('nope', [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
  });
});
