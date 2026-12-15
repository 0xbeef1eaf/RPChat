/**
 * `sdk.images` on the server: pictures drawn by a ComfyUI the server reaches over HTTP
 * (Settings → Images: its URL and a default checkpoint). The server builds the graph, queues it
 * on ComfyUI, waits for the picture and saves it in the character's home under `images/`.
 *
 * - A selfie (`kind: "selfie"`, the default) is the character: `character.json` `images.prompt`
 *   (its look) comes first, then the outfit, then what the character asked for, so every selfie
 *   has the same face. A `picture` is only what was asked for.
 * - The graph is the server's plain text-to-image one (checkpoint → prompts → KSampler → decode →
 *   save) unless the character ships its own API-format workflow (`images.workflow`) with
 *   "{{prompt}}"-style placeholders, for LoRAs, ControlNet, an identity reference and the like.
 * - img2img: `image` (a start picture) and `strength` (denoise, 0..1, default 0.6 with an image):
 *   "{{initImage}}", "{{hasInitImage}}" and "{{denoise}}" in a workflow; the built-in graph encodes
 *   the start picture (scaled to the size) and samples from it.
 * - One picture is drawn at a time (a home GPU has room for one); a few more may wait.
 * - Pictures of the character are adult by construction: a prompt that asks for a minor is
 *   refused, and the negative prompt always keeps children out.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, CharacterImages, HostEvent, ImageGenSettings, Json } from '@rp/shared';
import { HOME_ASSET_PREFIX, RpError } from '@rp/shared';
import { assetFile, type AssetFiles } from './routing.js';
import { ComfyClient, GpuQueue, comfyFailed, type ComfyNodeOutputs, type ComfyOutput, type Fetch, type JobWords } from './comfy.js';

/** The folder in a character's home that pictures are saved in. */
export const IMAGES_DIR = 'images';
/** Pictures kept per character; the oldest go first. */
export const KEEP_IMAGES = 300;
/** Pictures that may wait behind the one being drawn. */
export const MAX_QUEUED_IMAGES = 4;
export const MAX_PROMPT_CHARS = 1000;
const MAX_OUTFIT_CHARS = 300;
const DEFAULT_WIDTH = 832;
const DEFAULT_HEIGHT = 1216;
const SIZE_MIN = 256;
const SIZE_MAX = 2048;
const POLL_MS = 1000;
const PICTURE: JobWords = { noun: 'picture', verb: 'draw' };
/** The most a picture from ComfyUI may weigh. */
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;
/** The most a start picture (img2img) may weigh. */
const MAX_INIT_IMAGE_BYTES = 20 * 1024 * 1024;
/** How far img2img moves from the start picture when the call gives no strength. */
export const DEFAULT_IMG2IMG_STRENGTH = 0.6;
const INIT_IMAGE_NAME = 'rpchat-image-init';
const BLANK_INIT_NAME = 'rpchat-image-blank.png';
/** A 64 × 64 grey PNG for "{{initImage}}" without a start picture: the loader needs a file. */
const BLANK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATElEQVR42u3PMQ0AAAwDoEqrf1WVsHsJOCB9LgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIClwEnvwC1NyQtkwAAAABJRU5ErkJggg==',
  'base64',
);

/** Always in the negative prompt: whatever the character asks for, no children. */
export const BASE_NEGATIVE = 'child, kid, loli, underage, teen, young girl, little girl, toddler, lowres, bad anatomy, bad hands, watermark, signature, text';
/** A prompt or outfit that asks for a minor is refused outright. */
const MINOR_TERMS =
  /\b(child|children|kids?|loli|lolita|shota|underage|preteen|pre-teen|teens?|teenage|teenager|toddlers?|infants?|schoolgirl|schoolboy|young (girl|boy)|little (girl|boy))\b/i;
/** Ages under 18 written out ("15yo", "aged 16", "16 year"). */
const MINOR_AGE = /\b(1[0-7]|[1-9])\s*(yo|y\/o|-?years?[ -]old|yrs? old)\b|\baged (1[0-7]|[1-9])\b/i;

/** Whether a prompt asks for a minor (`sdk.images` and `sdk.videos` refuse it). */
export function readsAsMinor(text: string): boolean {
  return MINOR_TERMS.test(text) || MINOR_AGE.test(text);
}

export interface GenerateRequest {
  prompt: string;
  kind: 'selfie' | 'picture';
  outfit?: string;
  negative?: string;
  width?: number;
  height?: number;
  seed?: number;
  /** img2img: the start picture, as a pack path or `home:<path>` (the handler finds its file). */
  image?: string;
  /** img2img: how far to move from it, 0..1 (the sampler's denoise). */
  strength?: number;
}

/** What the service draws from: the request with the start picture's file. */
export type ImageJob = Omit<GenerateRequest, 'image'> & { imageFile?: string };

export interface GeneratedImage {
  file: { source: 'home'; path: string; kind: 'image'; mime: 'image/png'; bytes: number };
  prompt: string;
  seed: number;
  width: number;
  height: number;
  durationMs: number;
  /** img2img: the denoise it was drawn with, when it started from a picture. */
  denoise?: number;
}

/** Validates `generate(req)`. */
export function parseGenerate(arg: unknown): GenerateRequest & { wait: boolean; id: string } {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) throw new RpError('INVALID_ARGUMENT', 'generate expects { prompt, kind?, outfit?, negative?, width?, height?, seed?, image?, strength?, wait?, id? }');
  const o = arg as Record<string, unknown>;
  const text = (key: string, max: number, required = false): string | undefined => {
    const v = o[key];
    if (v === undefined || v === null) {
      if (required) throw new RpError('INVALID_ARGUMENT', `${key} is required`);
      return undefined;
    }
    if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', `${key} must be a string`);
    const t = v.trim();
    if (required && t.length === 0) throw new RpError('INVALID_ARGUMENT', `${key} must not be empty`);
    if (t.length > max) throw new RpError('INVALID_ARGUMENT', `${key} may be at most ${max} characters`);
    return t.length > 0 ? t : undefined;
  };
  const size = (key: string): number | undefined => {
    const v = o[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < SIZE_MIN || v > SIZE_MAX || v % 8 !== 0) {
      throw new RpError('INVALID_ARGUMENT', `${key} must be a whole number from ${SIZE_MIN} to ${SIZE_MAX}, a multiple of 8`);
    }
    return v;
  };
  const kind = o.kind ?? 'selfie';
  if (kind !== 'selfie' && kind !== 'picture') throw new RpError('INVALID_ARGUMENT', 'kind must be "selfie" or "picture"');
  const seed = o.seed;
  if (seed !== undefined && seed !== null && (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 2 ** 48)) {
    throw new RpError('INVALID_ARGUMENT', 'seed must be a whole number from 0');
  }
  if (o.wait !== undefined && o.wait !== null && typeof o.wait !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'wait must be a boolean');
  const id = text('id', 64) ?? 'image';
  const prompt = text('prompt', MAX_PROMPT_CHARS, true)!;
  const outfit = kind === 'selfie' ? text('outfit', MAX_OUTFIT_CHARS) : undefined;
  const negative = text('negative', MAX_PROMPT_CHARS);
  for (const part of [prompt, outfit]) {
    if (part && readsAsMinor(part)) throw new RpError('INVALID_ARGUMENT', 'pictures may only show adults; rewrite the prompt without anything that reads as a minor');
  }
  const w = size('width');
  const h = size('height');
  let image: string | undefined;
  if (o.image !== undefined && o.image !== null) {
    if (typeof o.image === 'string' && o.image.length > 0) image = o.image;
    else if (typeof o.image === 'object' && typeof (o.image as { path?: unknown }).path === 'string') {
      const ref = o.image as { path: string; source?: unknown };
      image = ref.source === 'home' && !ref.path.startsWith(HOME_ASSET_PREFIX) ? `${HOME_ASSET_PREFIX}${ref.path}` : ref.path;
    } else throw new RpError('INVALID_ARGUMENT', 'image must be an AssetRef or a path');
  }
  const strength = o.strength;
  if (strength !== undefined && strength !== null) {
    if (typeof strength !== 'number' || !Number.isFinite(strength) || strength < 0 || strength > 1) throw new RpError('INVALID_ARGUMENT', 'strength must be a number from 0 to 1');
    if (!image) throw new RpError('INVALID_ARGUMENT', 'strength needs an image to start from');
  }
  return {
    prompt,
    kind,
    ...(image ? { image } : {}),
    ...(typeof strength === 'number' ? { strength } : {}),
    ...(outfit ? { outfit } : {}),
    ...(negative ? { negative } : {}),
    ...(w !== undefined ? { width: w } : {}),
    ...(h !== undefined ? { height: h } : {}),
    ...(typeof seed === 'number' ? { seed } : {}),
    wait: o.wait !== false,
    id,
  };
}

/** The positive and negative prompt for a request, with the character's look for a selfie. */
export function composePrompts(req: GenerateRequest, look: CharacterImages | undefined): { prompt: string; negative: string } {
  const selfie = req.kind === 'selfie';
  const prompt = [selfie ? look?.prompt?.trim() : undefined, selfie && req.outfit ? `wearing ${req.outfit}` : undefined, req.prompt, selfie ? 'adult' : undefined]
    .filter((p): p is string => Boolean(p && p.length > 0))
    .join(', ');
  const negative = [BASE_NEGATIVE, selfie ? look?.negative?.trim() : undefined, req.negative].filter((p): p is string => Boolean(p && p.length > 0)).join(', ');
  return { prompt, negative };
}

/** Values for a workflow's "{{name}}" placeholders. */
export type WorkflowValues = Record<'prompt' | 'negative' | 'checkpoint' | 'reference' | 'initImage', string> &
  Record<'seed' | 'width' | 'height' | 'steps' | 'cfg' | 'denoise', number> & { hasInitImage: boolean };

/**
 * Fill an API-format workflow: a string that is exactly "{{name}}" becomes the value (a number stays
 * a number); "{{name}}" inside a longer string is replaced as text. Unknown names are left alone.
 */
export function fillWorkflow(graph: unknown, values: Partial<WorkflowValues> | Readonly<Record<string, string | number | boolean>>): unknown {
  const named = values as Readonly<Record<string, string | number | boolean>>;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const whole = /^\{\{(\w+)\}\}$/.exec(v);
      if (whole && Object.prototype.hasOwnProperty.call(named, whole[1]!)) return named[whole[1]!];
      return v.replace(/\{\{(\w+)\}\}/g, (m, name: string) => (Object.prototype.hasOwnProperty.call(named, name) ? String(named[name]) : m));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(graph);
}

/** Whether a workflow has a "{{name}}" placeholder anywhere. */
export function usesPlaceholder(graph: unknown, name: string): boolean {
  return JSON.stringify(graph ?? null).includes(`{{${name}}}`);
}

/** The server's plain text-to-image graph (ComfyUI API format). */
export function defaultWorkflow(v: WorkflowValues & { sampler: string; scheduler: string }): Record<string, unknown> {
  // img2img: the start picture, scaled to the size, encoded as the latent to sample from.
  const latent: Record<string, unknown> = v.hasInitImage
    ? {
        '10': { class_type: 'LoadImage', inputs: { image: v.initImage } },
        '11': { class_type: 'ImageScale', inputs: { image: ['10', 0], upscale_method: 'lanczos', width: v.width, height: v.height, crop: 'center' } },
        '5': { class_type: 'VAEEncode', inputs: { pixels: ['11', 0], vae: ['4', 2] } },
      }
    : { '5': { class_type: 'EmptyLatentImage', inputs: { width: v.width, height: v.height, batch_size: 1 } } };
  return {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: v.checkpoint } },
    ...latent,
    '6': { class_type: 'CLIPTextEncode', inputs: { text: v.prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: v.negative, clip: ['4', 1] } },
    '3': {
      class_type: 'KSampler',
      inputs: { seed: v.seed, steps: v.steps, cfg: v.cfg, sampler_name: v.sampler, scheduler: v.scheduler, denoise: v.denoise, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'rpchat', images: ['8', 0] } },
  };
}

export interface ImageGenDeps {
  settings(): ImageGenSettings | Promise<ImageGenSettings>;
  /** The character's `images` block and its folder on disk, or undefined when unknown. */
  character(ref: string): { images?: CharacterImages; dir: string } | undefined;
  homeDir(ref: string): string;
  emit(event: HostEvent): void;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** The queue shared with `sdk.videos`, so a picture never runs beside a clip. Default: its own. */
  queue?: GpuQueue;
}

const failed = (reason: string, message: string): RpError => comfyFailed(reason, message);

/** Draws pictures on ComfyUI, one at a time (and never beside a clip). */
export class ImageGenService {
  private waiting = 0;
  private readonly comfy: ComfyClient;
  private readonly queue: GpuQueue;

  constructor(private readonly deps: ImageGenDeps) {
    this.comfy = new ComfyClient(deps);
    this.queue = deps.queue ?? new GpuQueue();
  }

  private now(): number {
    return this.comfy.now();
  }

  /** Whether pictures can be made now (asks ComfyUI), and how many are waiting. */
  async status(): Promise<{ available: boolean; reason?: string; queued: number }> {
    return { ...(await this.comfy.reachable()), queued: this.waiting };
  }

  /** Draw one picture for a character; resolves when it is saved. */
  async generate(req: ImageJob, characterRef: string): Promise<GeneratedImage> {
    await this.comfy.baseUrl();
    if (this.waiting > MAX_QUEUED_IMAGES) throw failed('busy', `${this.waiting} pictures are already waiting to be drawn; try again when they are done`);
    this.waiting++;
    return this.queue.run(() => this.draw(req, characterRef)).finally(() => {
      this.waiting--;
    });
  }

  /** `wait: false`: queue it and raise `image-ready` / `image-failed` for the character later. */
  async submit(req: ImageJob, characterRef: string, id: string): Promise<{ id: string; requestId: string; queued: number }> {
    await this.comfy.baseUrl();
    if (this.waiting > MAX_QUEUED_IMAGES) throw failed('busy', `${this.waiting} pictures are already waiting to be drawn; try again when they are done`);
    const requestId = randomUUID();
    const queued = this.queue.size;
    const at = () => new Date(this.now()).toISOString();
    this.generate(req, characterRef).then(
      (image) => this.deps.emit({ name: 'image-ready', data: { characterRef, id, requestId, image: image as unknown as Json }, at: at() }),
      (err: unknown) => {
        this.deps.logger.warn(`[images] ${characterRef} "${id}" failed: ${err instanceof Error ? err.message : String(err)}`);
        this.deps.emit({ name: 'image-failed', data: { characterRef, id, requestId, error: err instanceof Error ? err.message : String(err) }, at: at() });
      },
    );
    return { id, requestId, queued };
  }

  private async draw(req: ImageJob, characterRef: string): Promise<GeneratedImage> {
    const started = this.now();
    const base = await this.comfy.baseUrl();
    const s = await this.comfy.settings();
    const char = this.deps.character(characterRef);
    const look = char?.images;
    if (req.kind === 'selfie' && !look?.prompt) {
      throw failed('not-configured', 'This character has no look for selfies yet: its character.json needs images.prompt (a description of how it looks); kind "picture" works without one');
    }
    const { prompt, negative } = composePrompts(req, look);
    const width = req.width ?? look?.width ?? DEFAULT_WIDTH;
    const height = req.height ?? look?.height ?? DEFAULT_HEIGHT;
    const seed = req.seed ?? randomInt(0, 2 ** 47);
    const checkpoint = look?.checkpoint ?? s.checkpoint;
    const hasInitImage = req.imageFile !== undefined;
    const denoise = hasInitImage ? (req.strength ?? DEFAULT_IMG2IMG_STRENGTH) : 1;
    const values: WorkflowValues = { prompt, negative, checkpoint, reference: '', seed, width, height, steps: s.steps, cfg: s.cfg, initImage: '', hasInitImage, denoise };

    let graph: unknown;
    if (look?.workflow && char) {
      let raw: unknown;
      try {
        raw = JSON.parse(await fs.promises.readFile(path.join(char.dir, ...look.workflow.split('/')), 'utf8'));
      } catch (err) {
        throw failed('failed', `The character's image workflow ${look.workflow} could not be read: ${(err as Error).message}`);
      }
      if (look.reference) values.reference = await this.uploadReference(base, path.join(char.dir, ...look.reference.split('/')));
      // The loader of "{{initImage}}" needs a file even when the graph switches it off.
      if (hasInitImage || usesPlaceholder(raw, 'initImage')) values.initImage = await this.uploadInit(base, req.imageFile);
      graph = fillWorkflow(raw, values);
    } else {
      if (!checkpoint) throw failed('not-configured', 'No checkpoint to draw with: set a default under Settings → Images, or images.checkpoint in the character');
      if (hasInitImage) values.initImage = await this.uploadInit(base, req.imageFile);
      graph = defaultWorkflow({ ...values, sampler: s.sampler, scheduler: s.scheduler });
    }

    const promptId = await this.comfy.queue(base, graph, PICTURE);
    const out = await this.comfy.waitForOutput(base, promptId, {
      timeoutMs: s.timeoutMs,
      pollMs: POLL_MS,
      words: PICTURE,
      missing: 'The workflow finished without saving a picture (it needs a SaveImage node)',
      pick: firstPicture,
    });
    const bytes = await this.comfy.fetchOutput(base, out, MAX_IMAGE_BYTES, PICTURE);

    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const rel = `${IMAGES_DIR}/${stamp}-${randomBytes(4).toString('hex')}.png`;
    const file = path.join(this.deps.homeDir(characterRef), ...rel.split('/'));
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, bytes);
    void prune(path.dirname(file), KEEP_IMAGES);
    return {
      file: { source: 'home', path: rel, kind: 'image', mime: 'image/png', bytes: bytes.length },
      prompt,
      seed,
      width,
      height,
      durationMs: this.now() - started,
      ...(hasInitImage ? { denoise } : {}),
    };
  }

  /** Upload the img2img start picture (or a blank one, for "{{initImage}}" without one); returns its name in ComfyUI. */
  private async uploadInit(base: string, file: string | undefined): Promise<string> {
    if (!file) return this.comfy.upload(base, BLANK_PNG, BLANK_INIT_NAME, 'blank start picture');
    let data: Buffer;
    try {
      data = await fs.promises.readFile(file);
    } catch (err) {
      throw failed('failed', `The start picture could not be read: ${(err as Error).message}`);
    }
    if (data.length > MAX_INIT_IMAGE_BYTES) throw failed('failed', 'The start picture is over 20 MB');
    return this.comfy.upload(base, data, `${INIT_IMAGE_NAME}${path.extname(file).toLowerCase() || '.png'}`, 'start picture');
  }

  /** Upload the character's reference image to ComfyUI's input folder; returns the name to use in the workflow. */
  private async uploadReference(base: string, file: string): Promise<string> {
    let data: Buffer;
    try {
      data = await fs.promises.readFile(file);
    } catch (err) {
      throw failed('failed', `The character's reference image could not be read: ${(err as Error).message}`);
    }
    return this.comfy.upload(base, data, `rpchat-${path.basename(file)}`, 'reference image');
  }
}

/** The first picture a job saved (an `output` one before a preview). */
function firstPicture(outputs: ComfyNodeOutputs): ComfyOutput | undefined {
  for (const node of Object.values(outputs)) {
    const img = node.images?.find((i) => i.type === 'output') ?? node.images?.[0];
    if (img && typeof img.filename === 'string') {
      return { filename: img.filename, subfolder: typeof img.subfolder === 'string' ? img.subfolder : '', type: typeof img.type === 'string' ? img.type : 'output' };
    }
  }
  return undefined;
}

/** Keep the newest `keep` files with extension `ext` (names sort by time) in `dir`. */
export async function prune(dir: string, keep: number, ext = '.png'): Promise<void> {
  try {
    const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith(ext)).sort();
    for (const name of names.slice(0, Math.max(0, names.length - keep))) await fs.promises.rm(path.join(dir, name), { force: true });
  } catch {
    /* nothing to prune */
  }
}

/** `sdk.images`. */
export class ServerImagesHandler implements CapabilityHandler {
  readonly moduleId = 'images';

  constructor(
    private readonly service: Pick<ImageGenService, 'generate' | 'submit' | 'status'>,
    /** Where a start picture (`image`) is looked for; absent, img2img is refused. */
    private readonly files?: AssetFiles,
  ) {}

  async invoke(method: string, args: Json[] = [], context: ActionContext): Promise<Json | void> {
    const ref = `${context.packId}/${context.characterId}`;
    switch (method) {
      case 'generate': {
        const { wait, id, image, ...rest } = parseGenerate(args[0]);
        if (image && !this.files) throw new RpError('CAPABILITY_FAILED', 'img2img (image) is not available here', { reason: 'not-configured' });
        const req: ImageJob = { ...rest, ...(image && this.files ? { imageFile: await pictureFile(image, 'image', context, this.files) } : {}) };
        if (!wait) return (await this.service.submit(req, ref, id)) as unknown as Json;
        return (await this.service.generate(req, ref)) as unknown as Json;
      }
      case 'status':
        return (await this.service.status()) as unknown as Json;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.images.${method}`);
    }
  }
}

/** An image argument's file: a picture in the pack or the character's home. */
export async function pictureFile(image: string, key: string, context: ActionContext, files: AssetFiles): Promise<string> {
  const home = image.startsWith(HOME_ASSET_PREFIX);
  const { file, mime } = assetFile(home ? { source: 'home', path: image.slice(HOME_ASSET_PREFIX.length) } : image, context, files);
  if (!mime.startsWith('image/') || mime === 'image/svg+xml') throw new RpError('INVALID_ARGUMENT', `${key} must be a picture (png, jpg or webp); "${image}" is ${mime}`);
  const stat = await fs.promises.stat(file).catch(() => undefined);
  if (!stat?.isFile()) throw new RpError('INVALID_ARGUMENT', `${key} "${image}" is not a file ${home ? 'in your home' : 'in the pack'}`);
  return file;
}
