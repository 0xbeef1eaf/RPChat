/**
 * `sdk.videos` on the server: short clips with sound made by the ComfyUI of Settings → Images (the
 * one that draws pictures) from the character's own API-format video workflow (`character.json`
 * `videos.workflow`; there is no built-in graph). The server fills the workflow's placeholders,
 * uploads the start image (or a blank one for text to video: the graph's image loader must always
 * name a file), waits for the MP4 and saves it in the character's home under `videos/`.
 *
 * - Clips and pictures share one queue (`GpuQueue`): a clip never runs beside a picture, and only
 *   one clip runs at a time; a few may wait.
 * - A clip may take `videos.timeoutMinutes` (a server setting, default 15) once it starts; each character may make `videos.dailyLimit`
 *   clips a day (a server setting, default 20), counted on the server's local date and kept across
 *   restarts; a failed clip does not count.
 * - A character.json may declare named budgets (`videos.budgets`, e.g. a feed): a call with
 *   `budget` counts against that bucket's own day and line instead of the main ones. A budget makes
 *   min(its perDay, the `videos.budgetMaxPerDay` setting) a day. Budgets change counting only:
 *   every clip still waits for the one GPU queue.
 * - No daily limit: the `videos.unlimited` setting lifts the server's caps, and a budget without
 *   perDay (or 0) has none of its own. Such a bucket answers `dailyLimit: null`. The in-line caps stay.
 * - Like pictures, clips are adult only: a prompt that asks for a minor is refused.
 * - Keyframes: `lastImage` is an end frame ("{{lastImage}}", "{{hasLastImage}}"), and `frames` an
 *   exact frame count ("{{frames}}", with "{{fps}}" from character.json `videos.fps`, default 24).
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, CharacterVideos, HostEvent, ImageGenSettings, Json, VideoGenSettings } from '@rp/shared';
import { DEFAULT_VIDEO_GEN_SETTINGS, HOME_ASSET_PREFIX, RpError, VIDEO_BUDGET_NAME_PATTERN, clampVideoGenSettings } from '@rp/shared';
import { ComfyClient, GpuQueue, comfyFailed, type ComfyNodeOutputs, type ComfyOutput, type Fetch, type JobWords } from './comfy.js';
import { IMAGES_DIR, KEEP_IMAGES, fillWorkflow, pictureFile, prune, readsAsMinor, usesPlaceholder } from './images.js';
import { assetFile, type AssetFiles } from './routing.js';
import type { VideoJoinService } from './video-join.js';

/** The folder in a character's home that clips are saved in. */
export const VIDEOS_DIR = 'videos';
/** Clips kept per character; the oldest go first. */
export const KEEP_VIDEOS = 60;
/** Clips of one character's main bucket that may be in line at once (the one being made included). */
export const MAX_VIDEOS_IN_LINE = 3;
/** Clips of a budget that may be in line at once when its character.json gives no `queued`. */
export const DEFAULT_BUDGET_IN_LINE = 1;
/** Clips of all characters and buckets that may be in line at once: a safety cap on the shared GPU. */
export const MAX_VIDEOS_WAITING = 6;
/** Clips each character may make a day when the settings say nothing (`videos.dailyLimit`). */
export const VIDEOS_PER_DAY = DEFAULT_VIDEO_GEN_SETTINGS.dailyLimit;
/** The longest one clip may take once ComfyUI starts on it, when the settings say nothing (`videos.timeoutMinutes`). */
export const VIDEO_TIMEOUT_MS = DEFAULT_VIDEO_GEN_SETTINGS.timeoutMinutes * 60 * 1000;
export const SECONDS_MIN = 1;
export const SECONDS_MAX = 10;
/** The most frames one clip may be asked for (`frames`). */
export const FRAMES_MAX = 600;
/** A video workflow's frame rate when character.json gives no `videos.fps`. */
export const DEFAULT_VIDEO_FPS = 24;
const DEFAULT_SECONDS = 4;
export const MAX_VIDEO_PROMPT_CHARS = 1500;
const DEFAULT_WIDTH = 512;
const DEFAULT_HEIGHT = 768;
const SIZE_MIN = 256;
const SIZE_MAX = 1280;
const POLL_MS = 2000;
/** The most a clip from ComfyUI may weigh (what a message may attach). */
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
/** The most a start image may weigh. */
const MAX_START_IMAGE_BYTES = 20 * 1024 * 1024;
/** The node title the workflow's MP4 output is looked for under first. */
const SAVE_NODE_TITLE = 'Save MP4';
/** The title of the workflow's optional SaveImage node that saves the clip's last frame (for chaining clips). */
export const LAST_FRAME_NODE_TITLE = 'Last frame';
const VIDEO: JobWords = { noun: 'video', verb: 'make' };
const LAST_FRAME: JobWords = { noun: 'last frame', verb: 'save' };
/** What the start image is uploaded as in ComfyUI's input folder (jobs run one at a time, so one name will do). */
const START_IMAGE_NAME = 'rpchat-video-start';
const END_IMAGE_NAME = 'rpchat-video-end';
const BLANK_IMAGE_NAME = 'rpchat-video-blank.png';
/** A 64 × 64 grey PNG for "{{image}}" in text to video: the loader needs a file, the graph does not read it. */
const BLANK_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATElEQVR42u3PMQ0AAAwDoEqrf1WVsHsJOCB9LgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIClwEnvwC1NyQtkwAAAABJRU5ErkJggg==',
  'base64',
);

export interface VideoRequest {
  prompt: string;
  seconds: number;
  /** The start image as the dispatcher normalised it: a pack path or `home:<path>`. */
  image?: string;
  /** The end frame (keyframe), normalised like `image`. */
  lastImage?: string;
  /** An exact frame count, 1..FRAMES_MAX; absent: seconds × fps. */
  frames?: number;
  seed?: number;
  width?: number;
  height?: number;
  /** The character's budget (`videos.budgets`) this clip counts against; absent: the main count. */
  budget?: string;
}

/** What the service needs of a request: the start image found on disk. */
export type VideoJob = Omit<VideoRequest, 'image' | 'lastImage'> & { imageFile?: string; lastImageFile?: string };

export interface GeneratedVideo {
  file: { source: 'home'; path: string; kind: 'video'; mime: 'video/mp4'; bytes: number };
  seconds: number;
  prompt: string;
  seed: number;
  width?: number;
  height?: number;
  fromImage: boolean;
  /** True when it was made towards an end frame (`lastImage`). */
  toImage: boolean;
  /** The frame count asked for (`frames`, or seconds × fps): what "{{frames}}" was. */
  frames: number;
  durationMs: number;
  /** The bucket's count today (this clip included) and its limit (null: no daily limit). */
  usedToday: number;
  dailyLimit: number | null;
  /** The budget it counted against, when one was named. */
  budget?: string;
  /** The clip's last frame as a PNG in the home's images/, when the workflow has a "Last frame" SaveImage node. */
  lastFrame?: { source: 'home'; path: string; kind: 'image'; mime: 'image/png'; bytes: number };
}

/** One bucket's state: the main count (no `budget`) or a named budget's. */
export interface VideoBucketStatus {
  available: boolean;
  reason?: string;
  /** Jobs (pictures or clips) waiting on the GPU. */
  queued: number;
  /** This bucket's clips in line (made or waiting) and how many it may have. */
  inLine: number;
  maxInLine: number;
  usedToday: number;
  /** null: no daily limit. */
  dailyLimit: number | null;
  budget?: string;
}

/** `status()` without a budget: the main bucket, and every declared budget's counts. */
export type VideoStatus = VideoBucketStatus & { budgets?: Record<string, { usedToday: number; dailyLimit: number | null; queued: number; maxQueued: number }> };

/** What `submit` answers at once. */
export interface SubmittedVideo {
  id: string;
  requestId: string;
  queued: number;
  usedToday: number;
  dailyLimit: number | null;
  budget?: string;
}

/** The daily limit of a budget declared with `perDay` under the server's settings; null: none. */
export function budgetDailyLimit(perDay: number | undefined, limits: VideoGenSettings): number | null {
  const own = perDay !== undefined && perDay > 0 ? perDay : null;
  const server = limits.unlimited ? null : limits.budgetMaxPerDay;
  if (own === null) return server;
  return server === null ? own : Math.min(own, server);
}

/** Validates `generate(req)`. `seconds` is clamped to 1..10. */
export function parseVideoRequest(arg: unknown): VideoRequest & { wait: boolean; id: string } {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) throw new RpError('INVALID_ARGUMENT', 'generate expects { prompt, seconds?, frames?, image?, lastImage?, seed?, width?, height?, wait?, id?, budget? }');
  const o = arg as Record<string, unknown>;
  if (typeof o.prompt !== 'string' || o.prompt.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'prompt is required');
  const prompt = o.prompt.trim();
  if (prompt.length > MAX_VIDEO_PROMPT_CHARS) throw new RpError('INVALID_ARGUMENT', `prompt may be at most ${MAX_VIDEO_PROMPT_CHARS} characters`);
  if (readsAsMinor(prompt)) throw new RpError('INVALID_ARGUMENT', 'videos may only show adults; rewrite the prompt without anything that reads as a minor');
  let seconds = DEFAULT_SECONDS;
  if (o.seconds !== undefined && o.seconds !== null) {
    if (typeof o.seconds !== 'number' || !Number.isFinite(o.seconds)) throw new RpError('INVALID_ARGUMENT', 'seconds must be a number');
    seconds = Math.min(SECONDS_MAX, Math.max(SECONDS_MIN, o.seconds));
  }
  const size = (key: string): number | undefined => {
    const v = o[key];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < SIZE_MIN || v > SIZE_MAX || v % 32 !== 0) {
      throw new RpError('INVALID_ARGUMENT', `${key} must be a whole number from ${SIZE_MIN} to ${SIZE_MAX}, a multiple of 32`);
    }
    return v;
  };
  const seed = o.seed;
  if (seed !== undefined && seed !== null && (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 2 ** 48)) {
    throw new RpError('INVALID_ARGUMENT', 'seed must be a whole number from 0');
  }
  const image = parseImageArg(o.image, 'image');
  const lastImage = parseImageArg(o.lastImage, 'lastImage');
  let frames: number | undefined;
  if (o.frames !== undefined && o.frames !== null) {
    if (typeof o.frames !== 'number' || !Number.isInteger(o.frames) || o.frames < 1 || o.frames > FRAMES_MAX) {
      throw new RpError('INVALID_ARGUMENT', `frames must be a whole number from 1 to ${FRAMES_MAX}`);
    }
    frames = o.frames;
  }
  if (o.wait !== undefined && o.wait !== null && typeof o.wait !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'wait must be a boolean');
  let id = 'video';
  if (o.id !== undefined && o.id !== null) {
    if (typeof o.id !== 'string' || o.id.trim().length === 0 || o.id.trim().length > 64) throw new RpError('INVALID_ARGUMENT', 'id must be a string of 1 to 64 characters');
    id = o.id.trim();
  }
  const budget = parseBudgetName(o.budget);
  const w = size('width');
  const h = size('height');
  return {
    prompt,
    seconds,
    ...(image ? { image } : {}),
    ...(lastImage ? { lastImage } : {}),
    ...(frames !== undefined ? { frames } : {}),
    ...(typeof seed === 'number' ? { seed } : {}),
    ...(w !== undefined ? { width: w } : {}),
    ...(h !== undefined ? { height: h } : {}),
    ...(budget !== undefined ? { budget } : {}),
    wait: o.wait !== false,
    id,
  };
}

/** An image argument (`image`, `lastImage`): an AssetRef or a path, as a pack path or `home:<path>`. */
export function parseImageArg(v: unknown, key: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string' && v.length > 0) return v;
  if (typeof v === 'object' && typeof (v as { path?: unknown }).path === 'string') {
    const ref = v as { path: string; source?: unknown };
    return ref.source === 'home' && !ref.path.startsWith(HOME_ASSET_PREFIX) ? `${HOME_ASSET_PREFIX}${ref.path}` : ref.path;
  }
  throw new RpError('INVALID_ARGUMENT', `${key} must be an AssetRef or a path`);
}

/** A `budget` argument: absent, or a name shaped like the ones character.json may declare. */
export function parseBudgetName(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !VIDEO_BUDGET_NAME_PATTERN.test(v)) throw new RpError('INVALID_ARGUMENT', 'budget must be the name of one of your videos.budgets (lowercase letters, digits and dashes)');
  return v;
}

/** The MP4 a video job saved: the node titled "Save MP4" first, else any `.mp4` output. */
export function pickVideo(outputs: ComfyNodeOutputs, saveNodeIds: readonly string[] = []): ComfyOutput | undefined {
  const files = (node: ComfyNodeOutputs[string] | undefined) => [...(node?.images ?? []), ...(node?.videos ?? []), ...(node?.gifs ?? [])];
  const asOutput = (f: Record<string, unknown>): ComfyOutput => ({
    filename: f.filename as string,
    subfolder: typeof f.subfolder === 'string' ? f.subfolder : '',
    type: typeof f.type === 'string' ? f.type : 'output',
    ...(f.metadata && typeof f.metadata === 'object' ? { metadata: f.metadata as Record<string, unknown> } : {}),
  });
  const isMp4 = (f: Record<string, unknown>) => typeof f.filename === 'string' && /\.mp4$/i.test(f.filename);
  const ordered = [...saveNodeIds.filter((id) => outputs[id]), ...Object.keys(outputs).filter((id) => !saveNodeIds.includes(id))];
  for (const id of ordered) {
    const found = files(outputs[id]).find(isMp4);
    if (found) return asOutput(found);
  }
  return undefined;
}

/** The PNG the workflow's "Last frame" node saved, if it has one. */
export function pickLastFrame(outputs: ComfyNodeOutputs, graph: unknown): ComfyOutput | undefined {
  if (!graph || typeof graph !== 'object') return undefined;
  const ids = Object.entries(graph as Record<string, { _meta?: { title?: unknown } }>)
    .filter(([, n]) => n?._meta?.title === LAST_FRAME_NODE_TITLE)
    .map(([id]) => id);
  for (const id of ids) {
    const found = (outputs[id]?.images ?? []).find((f) => typeof f.filename === 'string' && /\.png$/i.test(f.filename));
    if (found) return { filename: found.filename as string, subfolder: typeof found.subfolder === 'string' ? found.subfolder : '', type: typeof found.type === 'string' ? found.type : 'output' };
  }
  return undefined;
}

/** Node ids of a workflow's MP4 savers: the one titled "Save MP4", then other SaveVideo nodes. */
function saveNodes(graph: unknown): string[] {
  if (!graph || typeof graph !== 'object') return [];
  const entries = Object.entries(graph as Record<string, { class_type?: unknown; _meta?: { title?: unknown } }>);
  const titled = entries.filter(([, n]) => n?._meta?.title === SAVE_NODE_TITLE).map(([id]) => id);
  const savers = entries.filter(([id, n]) => !titled.includes(id) && typeof n?.class_type === 'string' && /^Save(Video|Animated)/.test(n.class_type)).map(([id]) => id);
  return [...titled, ...savers];
}

/** Where a budget's count is kept: beside the main count (the bare ref) in the same file. */
function budgetKey(ref: string, budget: string): string {
  return `${ref}#${budget}`;
}

/** The server's local date, "2026-12-13": the day the daily limit counts in. */
function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface VideoGenDeps {
  settings(): ImageGenSettings | Promise<ImageGenSettings>;
  /** The character's `videos` block and its folder on disk, or undefined when unknown. */
  character(ref: string): { videos?: CharacterVideos; dir: string } | undefined;
  homeDir(ref: string): string;
  emit(event: HostEvent): void;
  logger: { info(m: string, ...r: unknown[]): void; warn(m: string, ...r: unknown[]): void };
  /** The queue shared with `sdk.images`. Default: its own. */
  queue?: GpuQueue;
  /** Where the daily counts are kept across restarts. Absent: in memory only. */
  stateFile?: string;
  /** The `videos` settings: the main daily limit and the cap on budgets. Default `DEFAULT_VIDEO_GEN_SETTINGS`. */
  limits?(): Partial<VideoGenSettings> | Promise<Partial<VideoGenSettings>>;
  /** How long one clip may take once it starts. Default: the `videos.timeoutMinutes` setting. */
  timeoutMs?: number;
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The bucket a clip counts against: the character's main count, or one of its budgets. */
interface Bucket {
  /** Where its count is kept: the character ref, or "<ref>#<budget>". */
  key: string;
  budget?: string;
  /** null: no daily limit. */
  dailyLimit: number | null;
  maxInLine: number;
}

/** Makes clips on ComfyUI, one at a time and never beside a picture. */
export class VideoGenService {
  private readonly comfy: ComfyClient;
  private readonly queue: GpuQueue;
  /** Clips in line (made or waiting) per bucket key, and in all. */
  private readonly waiting = new Map<string, number>();
  private waitingAll = 0;
  /** Clips counted today per bucket key (made, or in line). */
  private counts: Record<string, { day: string; n: number }> = {};

  constructor(private readonly deps: VideoGenDeps) {
    this.comfy = new ComfyClient(deps);
    this.queue = deps.queue ?? new GpuQueue();
    if (deps.stateFile) {
      try {
        const saved = JSON.parse(fs.readFileSync(deps.stateFile, 'utf8')) as unknown;
        if (saved && typeof saved === 'object') this.counts = saved as typeof this.counts;
      } catch {
        /* none yet */
      }
    }
  }

  /** Clips `ref` made (or has in line) today, in its main count or in `budget`. */
  usedToday(ref: string, budget?: string): number {
    return this.used(budget === undefined ? ref : budgetKey(ref, budget));
  }

  private used(key: string): number {
    const c = this.counts[key];
    return c && c.day === localDay(this.comfy.now()) ? c.n : 0;
  }

  private count(key: string, delta: number): void {
    const day = localDay(this.comfy.now());
    const n = Math.max(0, this.used(key) + delta);
    this.counts = Object.fromEntries(Object.entries(this.counts).filter(([, c]) => c.day === day));
    this.counts[key] = { day, n };
    if (this.deps.stateFile) {
      try {
        fs.mkdirSync(path.dirname(this.deps.stateFile), { recursive: true });
        fs.writeFileSync(this.deps.stateFile, JSON.stringify(this.counts));
      } catch (err) {
        this.deps.logger.warn(`[videos] could not save the daily counts: ${(err as Error).message}`);
      }
    }
  }

  private async limits(): Promise<VideoGenSettings> {
    return clampVideoGenSettings(await this.deps.limits?.());
  }

  /** The bucket of `budget` (absent: the main one); an undeclared budget is an INVALID_ARGUMENT. */
  private async bucket(ref: string, budget: string | undefined): Promise<Bucket> {
    const limits = await this.limits();
    if (budget === undefined) return { key: ref, dailyLimit: limits.unlimited ? null : limits.dailyLimit, maxInLine: MAX_VIDEOS_IN_LINE };
    const declared = this.deps.character(ref)?.videos?.budgets ?? {};
    const b = Object.hasOwn(declared, budget) ? declared[budget] : undefined;
    if (!b) {
      const names = Object.keys(declared);
      throw new RpError(
        'INVALID_ARGUMENT',
        names.length > 0 ? `budget "${budget}" is not one of your videos.budgets (${names.join(', ')})` : `budget "${budget}" is unknown: your character.json declares no videos.budgets`,
      );
    }
    return { key: budgetKey(ref, budget), budget, dailyLimit: budgetDailyLimit(b.perDay, limits), maxInLine: b.queued ?? DEFAULT_BUDGET_IN_LINE };
  }

  /** Why a clip of `bucket` cannot start now, or undefined when it can. */
  private refusal(bucket: Bucket): { reason: string; message: string; details?: Record<string, Json> } | undefined {
    const used = this.used(bucket.key);
    const { dailyLimit: limit, budget } = bucket;
    const of = budget ? ` of budget "${budget}"` : '';
    if (limit !== null && used >= limit) {
      const message =
        limit === 0
          ? `budget "${budget}" is turned off: the server's videos.budgetMaxPerDay setting is 0`
          : `${used} of ${limit} clips${of} today are made: the next can be made tomorrow`;
      return { reason: 'daily-limit', message, details: { used, limit, ...(budget ? { budget } : {}) } };
    }
    const inLine = this.waiting.get(bucket.key) ?? 0;
    if (inLine >= bucket.maxInLine) return { reason: 'busy', message: `${inLine} clip${inLine === 1 ? '' : 's'}${of} ${inLine === 1 ? 'is' : 'are'} already in line; try again when ${inLine === 1 ? 'it is' : 'they are'} done` };
    if (this.waitingAll >= MAX_VIDEOS_WAITING) return { reason: 'busy', message: `${this.waitingAll} clips are already in line; try again when they are done` };
    return undefined;
  }

  /**
   * Whether a clip of the bucket (`budget`, else the main count) can be made now, how many jobs
   * wait, and its count today. Without a budget it also lists every declared budget's counts.
   */
  async status(ref: string, budget?: string): Promise<VideoStatus> {
    const bucket = await this.bucket(ref, budget);
    const videos = this.deps.character(ref)?.videos;
    const counts: VideoStatus = {
      available: false,
      queued: this.queue.size,
      inLine: this.waiting.get(bucket.key) ?? 0,
      maxInLine: bucket.maxInLine,
      usedToday: this.used(bucket.key),
      dailyLimit: bucket.dailyLimit,
      ...(bucket.budget ? { budget: bucket.budget } : {}),
    };
    if (budget === undefined && videos?.budgets && Object.keys(videos.budgets).length > 0) {
      const limits = await this.limits();
      counts.budgets = Object.fromEntries(
        Object.entries(videos.budgets).map(([name, b]) => {
          const key = budgetKey(ref, name);
          return [name, { usedToday: this.used(key), dailyLimit: budgetDailyLimit(b.perDay, limits), queued: this.waiting.get(key) ?? 0, maxQueued: b.queued ?? DEFAULT_BUDGET_IN_LINE }];
        }),
      );
    }
    if (!videos?.workflow) return { ...counts, reason: 'character.json has no videos.workflow' };
    const refused = this.refusal(bucket);
    if (refused) return { ...counts, reason: refused.message };
    const { available, reason } = await this.comfy.reachable();
    return { ...counts, available, ...(reason !== undefined ? { reason } : {}) };
  }

  /** Checks a clip may be made now and takes its place in line and in its bucket's day. */
  private async admit(ref: string, budget: string | undefined): Promise<Bucket> {
    await this.comfy.baseUrl();
    if (!this.deps.character(ref)?.videos?.workflow) {
      throw comfyFailed('not-configured', 'This character has no video workflow: its character.json needs videos.workflow (a ComfyUI API-format video graph)');
    }
    const bucket = await this.bucket(ref, budget);
    const refused = this.refusal(bucket);
    if (refused) throw comfyFailed(refused.reason, refused.message, refused.details);
    this.waiting.set(bucket.key, (this.waiting.get(bucket.key) ?? 0) + 1);
    this.waitingAll++;
    this.count(bucket.key, 1);
    return bucket;
  }

  /** Make one clip for a character; resolves when it is saved. */
  async generate(job: VideoJob, characterRef: string): Promise<GeneratedVideo> {
    const bucket = await this.admit(characterRef, job.budget);
    return this.run(job, characterRef, bucket);
  }

  private run(job: VideoJob, characterRef: string, bucket: Bucket): Promise<GeneratedVideo> {
    return this.queue
      .run(() => this.make(job, characterRef))
      .then(
        (video): GeneratedVideo => ({ ...video, ...this.tally(bucket) }),
        (err: unknown) => {
          // A clip that was not made does not count.
          this.count(bucket.key, -1);
          throw err;
        },
      )
      .finally(() => {
        const n = (this.waiting.get(bucket.key) ?? 1) - 1;
        if (n > 0) this.waiting.set(bucket.key, n);
        else this.waiting.delete(bucket.key);
        this.waitingAll--;
      });
  }

  /** The bucket's count for an answer or an event. */
  private tally(bucket: Bucket): { usedToday: number; dailyLimit: number | null; budget?: string } {
    return { usedToday: this.used(bucket.key), dailyLimit: bucket.dailyLimit, ...(bucket.budget ? { budget: bucket.budget } : {}) };
  }

  /** `wait: false`: put it in line and raise `video-ready` / `video-failed` for the character later. */
  async submit(job: VideoJob, characterRef: string, id: string): Promise<SubmittedVideo> {
    const bucket = await this.admit(characterRef, job.budget);
    const requestId = randomUUID();
    const queued = this.queue.size;
    const at = () => new Date(this.comfy.now()).toISOString();
    this.run(job, characterRef, bucket).then(
      (video) => this.deps.emit({ name: 'video-ready', data: { characterRef, id, requestId, ...(video as unknown as Record<string, Json>) }, at: at() }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.logger.warn(`[videos] ${characterRef} "${id}"${bucket.budget ? ` (budget ${bucket.budget})` : ''} failed: ${message}`);
        const reason = err instanceof RpError && err.details && typeof err.details === 'object' ? (err.details as { reason?: unknown }).reason : undefined;
        this.deps.emit({
          name: 'video-failed',
          data: { characterRef, id, requestId, error: message, reason: typeof reason === 'string' ? reason : 'failed', ...this.tally(bucket) },
          at: at(),
        });
      },
    );
    return { id, requestId, queued, ...this.tally(bucket) };
  }

  /** Makes the clip; the bucket's count is added by `run`. */
  private async make(job: VideoJob, characterRef: string): Promise<Omit<GeneratedVideo, 'usedToday' | 'dailyLimit' | 'budget'>> {
    const started = this.comfy.now();
    const base = await this.comfy.baseUrl();
    const char = this.deps.character(characterRef);
    const videos = char?.videos;
    if (!char || !videos?.workflow) throw comfyFailed('not-configured', 'This character has no video workflow: its character.json needs videos.workflow');
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.promises.readFile(path.join(char.dir, ...videos.workflow.split('/')), 'utf8'));
    } catch (err) {
      throw comfyFailed('failed', `The character's video workflow ${videos.workflow} could not be read: ${(err as Error).message}`);
    }
    const fromImage = job.imageFile !== undefined;
    const toImage = job.lastImageFile !== undefined;
    const uploadFrame = async (file: string | undefined, name: string, words: string): Promise<string> => {
      if (!file) return this.comfy.upload(base, BLANK_PNG, BLANK_IMAGE_NAME, `blank ${words}`);
      let data: Buffer;
      try {
        data = await fs.promises.readFile(file);
      } catch (err) {
        throw comfyFailed('failed', `The ${words} could not be read: ${(err as Error).message}`);
      }
      if (data.length > MAX_START_IMAGE_BYTES) throw comfyFailed('failed', `The ${words} is over 20 MB`);
      return this.comfy.upload(base, data, `${name}${path.extname(file).toLowerCase() || '.png'}`, words);
    };
    const image = await uploadFrame(job.imageFile, START_IMAGE_NAME, 'start image');
    // Like "{{image}}", the loader of "{{lastImage}}" needs a file even when the graph switches it off.
    const lastImage = toImage || usesPlaceholder(raw, 'lastImage') ? await uploadFrame(job.lastImageFile, END_IMAGE_NAME, 'end frame') : '';
    const look = videos.prompt?.trim();
    const prompt = look ? `${look.replace(/[.\s]+$/, '')}. ${job.prompt}` : job.prompt;
    const seed = job.seed ?? randomInt(0, 2 ** 47);
    const width = job.width ?? videos.width ?? DEFAULT_WIDTH;
    const height = job.height ?? videos.height ?? DEFAULT_HEIGHT;
    const fps = videos.fps ?? DEFAULT_VIDEO_FPS;
    const frames = job.frames ?? Math.max(1, Math.round(job.seconds * fps));
    const asked = job.frames !== undefined ? Math.round((job.frames / fps) * 100) / 100 : job.seconds;
    const graph = fillWorkflow(raw, { prompt, seed, seconds: asked, frames, fps, fromImage, image, hasLastImage: toImage, lastImage, width, height });

    const promptId = await this.comfy.queue(base, graph, VIDEO);
    const savers = saveNodes(raw);
    let finished: ComfyNodeOutputs = {};
    const out = await this.comfy.waitForOutput(base, promptId, {
      timeoutMs: this.deps.timeoutMs ?? (await this.limits()).timeoutMinutes * 60_000,
      pollMs: POLL_MS,
      words: VIDEO,
      missing: `The workflow finished without saving an MP4 (it needs a SaveVideo node titled "${SAVE_NODE_TITLE}" with format mp4)`,
      pick: (outputs) => {
        finished = outputs;
        return pickVideo(outputs, savers);
      },
    });
    const bytes = await this.comfy.fetchOutput(base, out, MAX_VIDEO_BYTES, VIDEO);

    const stamp = new Date(this.comfy.now()).toISOString().replace(/[:.]/g, '-');
    const rel = `${VIDEOS_DIR}/${stamp}-${randomBytes(4).toString('hex')}.mp4`;
    const file = path.join(this.deps.homeDir(characterRef), ...rel.split('/'));
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, bytes);
    void prune(path.dirname(file), KEEP_VIDEOS, '.mp4');
    const lastFrame = await this.saveLastFrame(base, pickLastFrame(finished, raw), characterRef, rel);
    const meta = out.metadata ?? {};
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
    const w = num(meta.width) ?? (fromImage ? undefined : width);
    const h = num(meta.height) ?? (fromImage ? undefined : height);
    const seconds = num(meta.duration);
    return {
      file: { source: 'home', path: rel, kind: 'video', mime: 'video/mp4', bytes: bytes.length },
      seconds: seconds !== undefined ? Math.round(seconds * 100) / 100 : asked,
      prompt,
      seed,
      ...(w !== undefined ? { width: w } : {}),
      ...(h !== undefined ? { height: h } : {}),
      fromImage,
      toImage,
      frames,
      durationMs: this.comfy.now() - started,
      ...(lastFrame ? { lastFrame } : {}),
    };
  }

  /** The "Last frame" PNG, saved beside the character's pictures; a missing or broken one only logs. */
  private async saveLastFrame(base: string, out: ComfyOutput | undefined, characterRef: string, clip: string): Promise<GeneratedVideo['lastFrame']> {
    if (!out) return undefined;
    try {
      const bytes = await this.comfy.fetchOutput(base, out, MAX_START_IMAGE_BYTES, LAST_FRAME);
      const rel = `${IMAGES_DIR}/${path.basename(clip, '.mp4')}-last.png`;
      const file = path.join(this.deps.homeDir(characterRef), ...rel.split('/'));
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, bytes);
      void prune(path.dirname(file), KEEP_IMAGES);
      return { source: 'home', path: rel, kind: 'image', mime: 'image/png', bytes: bytes.length };
    } catch (err) {
      this.deps.logger.warn(`[videos] the clip's last frame could not be saved: ${(err as Error).message}`);
      return undefined;
    }
  }
}

/** `sdk.videos`. */
export class ServerVideosHandler implements CapabilityHandler {
  readonly moduleId = 'videos';

  constructor(
    private readonly service: Pick<VideoGenService, 'generate' | 'submit' | 'status'>,
    private readonly files: AssetFiles,
    /** `join`: absent, the method fails as not configured. */
    private readonly joiner?: Pick<VideoJoinService, 'request'>,
  ) {}

  async invoke(method: string, args: Json[] = [], context: ActionContext): Promise<Json | void> {
    const ref = `${context.packId}/${context.characterId}`;
    switch (method) {
      case 'generate': {
        const { wait, id, image, lastImage, ...rest } = parseVideoRequest(args[0]);
        const job: VideoJob = {
          ...rest,
          ...(image ? { imageFile: await pictureFile(image, 'image', context, this.files) } : {}),
          ...(lastImage ? { lastImageFile: await pictureFile(lastImage, 'lastImage', context, this.files) } : {}),
        };
        if (!wait) return (await this.service.submit(job, ref, id)) as unknown as Json;
        return (await this.service.generate(job, ref)) as unknown as Json;
      }
      case 'join': {
        if (!this.joiner) throw new RpError('CAPABILITY_FAILED', 'sdk.videos.join is not available on this server', { reason: 'not-configured' });
        return (await this.joiner.request(args[0], args[1], ref)) as unknown as Json;
      }
      case 'status': {
        const o = args[0];
        if (o !== undefined && o !== null && (typeof o !== 'object' || Array.isArray(o))) throw new RpError('INVALID_ARGUMENT', 'status expects { budget? }');
        const budget = parseBudgetName((o as { budget?: unknown } | null | undefined)?.budget);
        return (await this.service.status(ref, budget)) as unknown as Json;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.videos.${method}`);
    }
  }
}
