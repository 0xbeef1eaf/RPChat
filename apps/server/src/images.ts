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
 * - One picture is drawn at a time (a home GPU has room for one); a few more may wait.
 * - Pictures of the character are adult by construction: a prompt that asks for a minor is
 *   refused, and the negative prompt always keeps children out.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, CharacterImages, HostEvent, ImageGenSettings, Json } from '@rp/shared';
import { DEFAULT_IMAGE_GEN_SETTINGS, RpError } from '@rp/shared';

/** The folder in a character's home that pictures are saved in. */
export const IMAGES_DIR = 'images';
/** Pictures kept per character; the oldest go first. */
const KEEP_IMAGES = 300;
/** Pictures that may wait behind the one being drawn. */
export const MAX_QUEUED_IMAGES = 4;
export const MAX_PROMPT_CHARS = 1000;
const MAX_OUTFIT_CHARS = 300;
const DEFAULT_WIDTH = 832;
const DEFAULT_HEIGHT = 1216;
const SIZE_MIN = 256;
const SIZE_MAX = 2048;
const POLL_MS = 1000;
/** How long ComfyUI may take to answer a plain request (not the drawing). */
const REQUEST_TIMEOUT_MS = 15_000;
/** The most a picture from ComfyUI may weigh. */
const MAX_IMAGE_BYTES = 40 * 1024 * 1024;

/** Always in the negative prompt: whatever the character asks for, no children. */
export const BASE_NEGATIVE = 'child, kid, loli, underage, teen, young girl, little girl, toddler, lowres, bad anatomy, bad hands, watermark, signature, text';
/** A prompt or outfit that asks for a minor is refused outright. */
const MINOR_TERMS =
  /\b(child|children|kids?|loli|lolita|shota|underage|preteen|pre-teen|teens?|teenage|teenager|toddlers?|infants?|schoolgirl|schoolboy|young (girl|boy)|little (girl|boy))\b/i;
/** Ages under 18 written out ("15yo", "aged 16", "16 year"). */
const MINOR_AGE = /\b(1[0-7]|[1-9])\s*(yo|y\/o|-?years?[ -]old|yrs? old)\b|\baged (1[0-7]|[1-9])\b/i;

export interface GenerateRequest {
  prompt: string;
  kind: 'selfie' | 'picture';
  outfit?: string;
  negative?: string;
  width?: number;
  height?: number;
  seed?: number;
}

export interface GeneratedImage {
  file: { source: 'home'; path: string; kind: 'image'; mime: 'image/png'; bytes: number };
  prompt: string;
  seed: number;
  width: number;
  height: number;
  durationMs: number;
}

/** Validates `generate(req)`. */
export function parseGenerate(arg: unknown): GenerateRequest & { wait: boolean; id: string } {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) throw new RpError('INVALID_ARGUMENT', 'generate expects { prompt, kind?, outfit?, negative?, width?, height?, seed?, wait?, id? }');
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
    if (part && (MINOR_TERMS.test(part) || MINOR_AGE.test(part))) throw new RpError('INVALID_ARGUMENT', 'pictures may only show adults; rewrite the prompt without anything that reads as a minor');
  }
  const w = size('width');
  const h = size('height');
  return {
    prompt,
    kind,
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
export type WorkflowValues = Record<'prompt' | 'negative' | 'checkpoint' | 'reference', string> & Record<'seed' | 'width' | 'height' | 'steps' | 'cfg', number>;

/**
 * Fill an API-format workflow: a string that is exactly "{{name}}" becomes the value (a number stays
 * a number); "{{name}}" inside a longer string is replaced as text. Unknown names are left alone.
 */
export function fillWorkflow(graph: unknown, values: Partial<WorkflowValues>): unknown {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      const whole = /^\{\{(\w+)\}\}$/.exec(v);
      if (whole && Object.prototype.hasOwnProperty.call(values, whole[1]!)) return values[whole[1] as keyof WorkflowValues];
      return v.replace(/\{\{(\w+)\}\}/g, (m, name: string) => (Object.prototype.hasOwnProperty.call(values, name) ? String(values[name as keyof WorkflowValues]) : m));
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(graph);
}

/** The server's plain text-to-image graph (ComfyUI API format). */
export function defaultWorkflow(v: WorkflowValues & { sampler: string; scheduler: string }): Record<string, unknown> {
  return {
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: v.checkpoint } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: v.width, height: v.height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: v.prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: v.negative, clip: ['4', 1] } },
    '3': {
      class_type: 'KSampler',
      inputs: { seed: v.seed, steps: v.steps, cfg: v.cfg, sampler_name: v.sampler, scheduler: v.scheduler, denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'rpchat', images: ['8', 0] } },
  };
}

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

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
}

function failed(reason: string, message: string): RpError {
  return new RpError('CAPABILITY_FAILED', message, { reason } as never);
}

/** Draws pictures on ComfyUI, one at a time. */
export class ImageGenService {
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  private readonly clientId = randomUUID();

  constructor(private readonly deps: ImageGenDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private async settings(): Promise<ImageGenSettings> {
    return { ...DEFAULT_IMAGE_GEN_SETTINGS, ...(await this.deps.settings()) };
  }

  private async baseUrl(): Promise<string> {
    const url = (await this.settings()).comfyUrl.trim().replace(/\/+$/, '');
    if (!url) throw failed('not-configured', 'No image generator is set up: the user can add a ComfyUI URL under Settings → Images');
    if (!/^https?:\/\//i.test(url)) throw failed('not-configured', `The image generator URL "${url}" must start with http:// or https:// (Settings → Images)`);
    return url;
  }

  private async request(url: string, init: Parameters<Fetch>[1] = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Awaited<ReturnType<Fetch>>> {
    const f = this.deps.fetch ?? (globalThis.fetch as unknown as Fetch);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      return await f(url, { ...init, signal: abort.signal });
    } catch (err) {
      throw failed('unreachable', `The image generator at ${new URL(url).origin} could not be reached: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether pictures can be made now (asks ComfyUI), and how many are waiting. */
  async status(): Promise<{ available: boolean; reason?: string; queued: number }> {
    try {
      const res = await this.request(`${await this.baseUrl()}/system_stats`, {}, 5_000);
      if (!res.ok) return { available: false, reason: `the image generator answered ${res.status}`, queued: this.waiting };
      return { available: true, queued: this.waiting };
    } catch (err) {
      return { available: false, reason: (err as Error).message, queued: this.waiting };
    }
  }

  /** Draw one picture for a character; resolves when it is saved. */
  async generate(req: GenerateRequest, characterRef: string): Promise<GeneratedImage> {
    await this.baseUrl();
    if (this.waiting > MAX_QUEUED_IMAGES) throw failed('busy', `${this.waiting} pictures are already waiting to be drawn; try again when they are done`);
    this.waiting++;
    const job = this.chain.then(() => this.draw(req, characterRef)).finally(() => {
      this.waiting--;
    });
    this.chain = job.catch(() => undefined);
    return job;
  }

  /** `wait: false`: queue it and raise `image-ready` / `image-failed` for the character later. */
  async submit(req: GenerateRequest, characterRef: string, id: string): Promise<{ id: string; requestId: string; queued: number }> {
    await this.baseUrl();
    if (this.waiting > MAX_QUEUED_IMAGES) throw failed('busy', `${this.waiting} pictures are already waiting to be drawn; try again when they are done`);
    const requestId = randomUUID();
    const queued = this.waiting;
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

  private async draw(req: GenerateRequest, characterRef: string): Promise<GeneratedImage> {
    const started = this.now();
    const base = await this.baseUrl();
    const s = await this.settings();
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
    const values: WorkflowValues = { prompt, negative, checkpoint, reference: '', seed, width, height, steps: s.steps, cfg: s.cfg };

    let graph: unknown;
    if (look?.workflow && char) {
      let raw: unknown;
      try {
        raw = JSON.parse(await fs.promises.readFile(path.join(char.dir, ...look.workflow.split('/')), 'utf8'));
      } catch (err) {
        throw failed('failed', `The character's image workflow ${look.workflow} could not be read: ${(err as Error).message}`);
      }
      if (look.reference) values.reference = await this.uploadReference(base, path.join(char.dir, ...look.reference.split('/')));
      graph = fillWorkflow(raw, values);
    } else {
      if (!checkpoint) throw failed('not-configured', 'No checkpoint to draw with: set a default under Settings → Images, or images.checkpoint in the character');
      graph = defaultWorkflow({ ...values, sampler: s.sampler, scheduler: s.scheduler });
    }

    const queued = await this.request(`${base}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: this.clientId }) });
    const answer = (await queued.json().catch(() => null)) as { prompt_id?: unknown; error?: { message?: unknown }; node_errors?: unknown } | null;
    if (!queued.ok || typeof answer?.prompt_id !== 'string') {
      const why = typeof answer?.error?.message === 'string' ? answer.error.message : `HTTP ${queued.status}`;
      throw failed('failed', `The image generator refused the picture: ${why}${answer?.node_errors && Object.keys(answer.node_errors as object).length ? ` (${JSON.stringify(answer.node_errors).slice(0, 300)})` : ''}`);
    }
    const out = await this.waitForImage(base, answer.prompt_id, s.timeoutMs);
    const view = await this.request(`${base}/view?${new URLSearchParams({ filename: out.filename, subfolder: out.subfolder, type: out.type }).toString()}`, {}, 60_000);
    if (!view.ok) throw failed('failed', `The picture could not be fetched from the image generator (HTTP ${view.status})`);
    const bytes = Buffer.from(await view.arrayBuffer());
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) throw failed('failed', 'The image generator sent an empty or oversized picture');

    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const rel = `${IMAGES_DIR}/${stamp}-${randomBytes(4).toString('hex')}.png`;
    const file = path.join(this.deps.homeDir(characterRef), ...rel.split('/'));
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, bytes);
    void prune(path.dirname(file), KEEP_IMAGES);
    return { file: { source: 'home', path: rel, kind: 'image', mime: 'image/png', bytes: bytes.length }, prompt, seed, width, height, durationMs: this.now() - started };
  }

  /** Poll ComfyUI's history until the prompt has an image, fails, or the time is up. */
  private async waitForImage(base: string, promptId: string, timeoutMs: number): Promise<{ filename: string; subfolder: string; type: string }> {
    const deadline = this.now() + timeoutMs;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    while (this.now() < deadline) {
      await sleep(POLL_MS);
      const res = await this.request(`${base}/history/${encodeURIComponent(promptId)}`);
      if (!res.ok) continue;
      const history = (await res.json().catch(() => null)) as Record<string, { outputs?: Record<string, { images?: Array<Record<string, unknown>> }>; status?: { status_str?: string; messages?: unknown[] } }> | null;
      const entry = history?.[promptId];
      if (!entry) continue;
      if (entry.status?.status_str === 'error') {
        const msg = (entry.status.messages ?? []).map((m) => JSON.stringify(m)).join(' ').slice(0, 300);
        throw failed('failed', `The image generator failed to draw the picture${msg ? `: ${msg}` : ''}`);
      }
      for (const node of Object.values(entry.outputs ?? {})) {
        const img = node.images?.find((i) => i.type === 'output') ?? node.images?.[0];
        if (img && typeof img.filename === 'string') {
          return { filename: img.filename, subfolder: typeof img.subfolder === 'string' ? img.subfolder : '', type: typeof img.type === 'string' ? img.type : 'output' };
        }
      }
      if (entry.status?.status_str === 'success') throw failed('failed', 'The workflow finished without saving a picture (it needs a SaveImage node)');
    }
    throw failed('failed', `The picture was not ready within ${Math.round(timeoutMs / 1000)} s`);
  }

  /** Upload the character's reference image to ComfyUI's input folder; returns the name to use in the workflow. */
  private async uploadReference(base: string, file: string): Promise<string> {
    let data: Buffer;
    try {
      data = await fs.promises.readFile(file);
    } catch (err) {
      throw failed('failed', `The character's reference image could not be read: ${(err as Error).message}`);
    }
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(data)]), `rpchat-${path.basename(file)}`);
    form.append('overwrite', 'true');
    const res = await this.request(`${base}/upload/image`, { method: 'POST', body: form });
    const body = (await res.json().catch(() => null)) as { name?: unknown; subfolder?: unknown } | null;
    if (!res.ok || typeof body?.name !== 'string') throw failed('failed', `The reference image could not be uploaded to the image generator (HTTP ${res.status})`);
    return typeof body.subfolder === 'string' && body.subfolder ? `${body.subfolder}/${body.name}` : body.name;
  }
}

async function prune(dir: string, keep: number): Promise<void> {
  try {
    const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.png')).sort();
    for (const name of names.slice(0, Math.max(0, names.length - keep))) await fs.promises.rm(path.join(dir, name), { force: true });
  } catch {
    /* nothing to prune */
  }
}

/** `sdk.images`. */
export class ServerImagesHandler implements CapabilityHandler {
  readonly moduleId = 'images';

  constructor(private readonly service: Pick<ImageGenService, 'generate' | 'submit' | 'status'>) {}

  async invoke(method: string, args: Json[] = [], context: ActionContext): Promise<Json | void> {
    const ref = `${context.packId}/${context.characterId}`;
    switch (method) {
      case 'generate': {
        const { wait, id, ...req } = parseGenerate(args[0]);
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
