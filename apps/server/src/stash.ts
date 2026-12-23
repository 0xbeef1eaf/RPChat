/**
 * The user's Stash (stashapp) library as a built-in media source, `rpchat.stash/library`
 * (`sdk.mediaSources`): scenes (video) and images, searched over Stash's GraphQL API with the
 * user's API key, which only the server holds (encrypted, `ServerSecretStore`).
 *
 * - Every item names its file on this machine (`RemoteMediaItem.file`): the server serves it from
 *   disk like a pack file, to the desktop, the phone and widget pages.
 * - Items come as Stash has them (tags, title, details, studio, performers, file path): what to
 *   leave out is the pack's call. `notTags` leaves out items with any of those tags (or aliases)
 *   in Stash itself, so they do not eat into a page.
 * - Everything in it is explicit: each item carries the tag `explicit`, and a search for safe tags
 *   (`sfw`, `safe`, `selfie`, `cute`) finds nothing.
 * - `lookup(file)` finds the scene (by oshash) or image (by MD5, then path, packs in any version folder) that is the same
 *   media as a pack or home file.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MediaSourceInfo, MediaSourceProvider, MediaSourceQuery, RemoteMediaItem, RemoteMediaLocation, StashSettings } from '@rp/shared';
import { RpError } from '@rp/shared';

export const STASH_PLUGIN_ID = 'rpchat.stash';
export const STASH_SOURCE_ID = `${STASH_PLUGIN_ID}/library`;
/** Where the key lives in the server's secret store. */
export const STASH_SECRET_OWNER = 'host:stash';
export const STASH_SECRET_NAME = 'apiKey';

const REQUEST_TIMEOUT_MS = 15_000;
const TAG_CACHE_MS = 10 * 60_000;
/** Tags that mean "not explicit": nothing here may answer them. */
const SAFE_TAGS = new Set(['sfw', 'safe', 'selfie', 'cute', 'clean', 'wholesome']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp']);
const MIME: Record<string, string> = {
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  wmv: 'video/x-ms-wmv',
  flv: 'video/x-flv',
  mpg: 'video/mpeg',
  mpeg: 'video/mpeg',
  ts: 'video/mp2t',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

export const STASH_SOURCE_INFO: MediaSourceInfo = {
  id: STASH_SOURCE_ID,
  pluginId: STASH_PLUGIN_ID,
  title: 'Stash library',
  description:
    "The user's own explicit porn library (Stash): scenes (video, the default) and pictures, with titles, studios, performers and tags. Everything in it is explicit; sort 'random' for variety.",
  kinds: ['video', 'image'],
};

interface StashFile {
  __typename?: string;
  path: string;
  size?: number | null;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
}
interface Named {
  name: string;
}
interface StashScene {
  id: string;
  title?: string | null;
  details?: string | null;
  studio?: Named | null;
  performers?: Named[] | null;
  tags?: Named[] | null;
  files?: StashFile[] | null;
}
interface StashImage {
  id: string;
  title?: string | null;
  details?: string | null;
  studio?: Named | null;
  performers?: Named[] | null;
  tags?: Named[] | null;
  visual_files?: StashFile[] | null;
}

const COMMON = 'id title details studio { name } performers { name } tags { name }';
const SCENE_FIELDS = `${COMMON} files { path size width height duration }`;
const IMAGE_FIELDS = `${COMMON} visual_files { __typename ... on ImageFile { path size width height } ... on VideoFile { path size width height duration } }`;

export type StashFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface StashConfig {
  url: string;
  apiKey: string;
}

/** Stash's oshash (OpenSubtitles hash): the size plus the 64-bit little-endian words of the first and last 64 KiB. */
export async function oshash(file: string): Promise<string> {
  const f = await fs.promises.open(file, 'r');
  try {
    const size = (await f.stat()).size;
    const chunk = 64 * 1024;
    let sum = BigInt(size);
    const add = async (pos: number): Promise<void> => {
      const buf = Buffer.alloc(Math.min(chunk, size));
      await f.read(buf, 0, buf.length, pos);
      for (let i = 0; i + 8 <= buf.length; i += 8) sum = (sum + buf.readBigUInt64LE(i)) & 0xffffffffffffffffn;
    };
    await add(0);
    await add(Math.max(0, size - chunk));
    return sum.toString(16).padStart(16, '0');
  } finally {
    await f.close();
  }
}

/** MD5 of a file: Stash always keeps one for images (videos have oshash). */
async function md5(file: string): Promise<string> {
  const hash = createHash('md5');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Folders Stash sees under another name than the server does (its own read-only binds). */
export type StashPathMap = ReadonlyArray<{ stash: string; server: string; versioned?: boolean }>;

/**
 * The installed packs, `<id>/<version>/…`: `stashPacksDir` (RP_STASH_PACKS_DIR) is where Stash
 * sees them, `packsDir` where the server keeps them. Unset: both see the same paths.
 */
export function stashPathMap(stashPacksDir: string | undefined, packsDir: string): StashPathMap {
  const stash = stashPacksDir?.trim().replace(/\/+$/, '') || packsDir;
  return [{ stash, server: packsDir, versioned: true }];
}

const reEscape = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A path as Stash reports it, as the server can open it. */
export function serverPath(p: string, map: StashPathMap = []): string {
  for (const m of map) if (p === m.stash || p.startsWith(`${m.stash}/`)) return m.server + p.slice(m.stash.length);
  return p;
}

/**
 * How Stash would name a server file: the exact path, or for a pack file a regex that takes any
 * version folder (`<id>/<version>/<rest>`), since each install has its own.
 */
export function stashPathCriterion(file: string, map: StashPathMap = []): { value: string; modifier: 'EQUALS' | 'MATCHES_REGEX' } {
  for (const m of map) {
    if (!file.startsWith(`${m.server}/`)) continue;
    const rel = file.slice(m.server.length + 1).split('/');
    if (m.versioned && rel.length >= 3) return { value: `^${reEscape(m.stash)}/${reEscape(rel[0]!)}/[^/]+/${reEscape(rel.slice(2).join('/'))}$`, modifier: 'MATCHES_REGEX' };
    return { value: `${m.stash}/${rel.join('/')}`, modifier: 'EQUALS' };
  }
  return { value: file, modifier: 'EQUALS' };
}

function ext(file: string): string {
  return path.extname(file).slice(1).toLowerCase();
}

/** Stash's sort for a query: relevance with text, random without, `random_<seed>` for a stable shuffle. */
export function stashSort(query: Pick<MediaSourceQuery, 'sort' | 'seed' | 'text'>, kind: 'video' | 'image', rand: () => number = Math.random): { sort?: string; direction?: 'ASC' | 'DESC' } {
  const sort = query.sort ?? (query.text ? 'relevance' : 'random');
  switch (sort) {
    case 'relevance':
      return query.text ? {} : { sort: 'title', direction: 'ASC' };
    case 'random':
      return { sort: `random_${query.seed ?? Math.floor(rand() * 99_999_999)}` };
    case 'newest':
      return { sort: 'created_at', direction: 'DESC' };
    case 'rating':
      return { sort: 'rating', direction: 'DESC' };
    case 'most-played':
      return { sort: kind === 'video' ? 'play_count' : 'o_counter', direction: 'DESC' };
  }
}

export class StashClient {
  private tagCache: { at: number; byName: Map<string, string[]> } | undefined;

  constructor(
    private readonly config: StashConfig,
    private readonly fetchImpl: StashFetch = globalThis.fetch as unknown as StashFetch,
    private readonly now: () => number = Date.now,
    private readonly pathMap: StashPathMap = [],
  ) {}

  async gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const url = `${this.config.url.replace(/\/+$/, '')}/graphql`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    let res: Awaited<ReturnType<StashFetch>>;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ApiKey: this.config.apiKey },
        body: JSON.stringify({ query, variables }),
        signal: ctrl.signal,
      });
    } catch (err) {
      throw new RpError('CAPABILITY_FAILED', `Stash did not answer at ${this.config.url}: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    if (!res.ok) throw new RpError('CAPABILITY_FAILED', `Stash said HTTP ${res.status}${res.status === 401 ? ' (check the API key in Settings → Stash)' : ''}`);
    const body = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
    if (body.errors?.length) throw new RpError('CAPABILITY_FAILED', `Stash: ${body.errors.map((e) => e.message).join('; ')}`);
    return body.data as T;
  }

  /** Stash's version and how much it holds: what Settings shows as the connection test. */
  async status(): Promise<{ version?: string; scenes: number; images: number }> {
    const d = await this.gql<{ version?: { version?: string }; findScenes: { count: number }; findImages: { count: number } }>(
      '{ version { version } findScenes(filter: { per_page: 0 }) { count } findImages(filter: { per_page: 0 }) { count } }',
    );
    return { ...(d.version?.version ? { version: d.version.version } : {}), scenes: d.findScenes.count, images: d.findImages.count };
  }

  /** Tag name (and alias) → ids; kept for 10 minutes. */
  private async tags(): Promise<{ byName: Map<string, string[]> }> {
    if (this.tagCache && this.now() - this.tagCache.at < TAG_CACHE_MS) return this.tagCache;
    const d = await this.gql<{ allTags?: Array<{ id: string; name: string; aliases?: string[] | null }>; findTags?: { tags: Array<{ id: string; name: string; aliases?: string[] | null }> } }>(
      '{ findTags(filter: { per_page: -1 }) { tags { id name aliases } } }',
    );
    const all = d.findTags?.tags ?? [];
    const byName = new Map<string, string[]>();
    for (const t of all) {
      const names = [t.name, ...(t.aliases ?? [])].map((n) => n.trim().toLowerCase()).filter((n) => n.length > 0);
      for (const n of names) byName.set(n, [...(byName.get(n) ?? []), t.id]);
    }
    this.tagCache = { at: this.now(), byName };
    return this.tagCache;
  }

  async search(query: MediaSourceQuery): Promise<RemoteMediaItem[]> {
    const wanted = (query.tags ?? []).map((t) => t.toLowerCase());
    if (wanted.some((t) => SAFE_TAGS.has(t))) return [];
    const kind = query.kind === 'image' ? 'image' : 'video';
    const { byName } = await this.tags();
    const notTags = (query.notTags ?? []).map((t) => t.toLowerCase());
    // Unknown names exclude nothing; every id a name or alias stands for is left out.
    const excluded = [...new Set(notTags.flatMap((t) => byName.get(t) ?? []))];
    const include: string[] = [];
    for (const t of wanted.filter((t) => t !== 'explicit' && t !== 'nsfw' && t !== 'porn')) {
      const ids = byName.get(t);
      if (!ids) return [];
      include.push(ids[0]!);
    }
    const limit = query.limit ?? 20;
    const filter: Record<string, unknown> = { per_page: limit, page: query.page ?? 1, ...stashSort(query, kind) };
    if (query.text) filter.q = query.text;
    const tagCriterion =
      include.length > 0
        ? { value: include, modifier: 'INCLUDES_ALL', depth: 0, ...(excluded.length > 0 ? { excludes: excluded } : {}) }
        : excluded.length > 0
          ? { value: excluded, modifier: 'EXCLUDES', depth: 0 }
          : undefined;
    const criteria = tagCriterion ? { tags: tagCriterion } : {};
    const items =
      kind === 'video'
        ? (await this.gql<{ findScenes: { scenes: StashScene[] } }>(`query($f: FindFilterType, $s: SceneFilterType) { findScenes(filter: $f, scene_filter: $s) { scenes { ${SCENE_FIELDS} } } }`, { f: filter, s: criteria })).findScenes.scenes.map((s) => this.sceneItem(s))
        : (await this.gql<{ findImages: { images: StashImage[] } }>(`query($f: FindFilterType, $i: ImageFilterType) { findImages(filter: $f, image_filter: $i) { images { ${IMAGE_FIELDS} } } }`, { f: filter, i: criteria })).findImages.images.map((i) => this.imageItem(i));
    const not = new Set(notTags);
    return items.filter((i): i is RemoteMediaItem => i !== undefined && !(i.tags ?? []).some((t) => not.has(t)));
  }

  /** Where an item's file is, asked again. */
  async fetch(itemId: string): Promise<RemoteMediaLocation> {
    const item = await this.item(itemId);
    if (!item?.file) throw new RpError('NOT_FOUND', `Stash has no ${itemId}`);
    return { file: item.file };
  }

  async item(itemId: string): Promise<RemoteMediaItem | undefined> {
    const m = /^(scene|image):(\d+)$/.exec(itemId);
    if (!m) return undefined;
    if (m[1] === 'scene') {
      const d = await this.gql<{ findScene: StashScene | null }>(`query($id: ID!) { findScene(id: $id) { ${SCENE_FIELDS} } }`, { id: m[2] });
      return d.findScene ? this.sceneItem(d.findScene) : undefined;
    }
    const d = await this.gql<{ findImage: StashImage | null }>(`query($id: ID) { findImage(id: $id) { ${IMAGE_FIELDS} } }`, { id: m[2] });
    return d.findImage ? this.imageItem(d.findImage) : undefined;
  }

  /** The scene (by oshash) or image (by checksum, then path) that is the same media as `file`. */
  async lookup(file: string): Promise<RemoteMediaItem | null> {
    const e = ext(file);
    if (VIDEO_EXT.has(e)) {
      const d = await this.gql<{ findSceneByHash: StashScene | null }>(`query($h: SceneHashInput!) { findSceneByHash(input: $h) { ${SCENE_FIELDS} } }`, { h: { oshash: await oshash(file) } });
      return d.findSceneByHash ? (this.sceneItem(d.findSceneByHash) ?? null) : null;
    }
    if (!IMAGE_EXT.has(e)) return null;
    // Images carry an MD5 in Stash (`checksum`); else the same file by its path.
    const find = async (i: Record<string, unknown>): Promise<StashImage | undefined> =>
      (await this.gql<{ findImages: { images: StashImage[] } }>(`query($i: ImageFilterType) { findImages(filter: { per_page: 1 }, image_filter: $i) { images { ${IMAGE_FIELDS} } } }`, { i })).findImages.images[0];
    const image = (await find({ checksum: { value: await md5(file), modifier: 'EQUALS' } })) ?? (await find({ path: stashPathCriterion(file, this.pathMap) }));
    return image ? (this.imageItem(image) ?? null) : null;
  }

  private sceneItem(s: StashScene): RemoteMediaItem | undefined {
    const f = s.files?.[0];
    if (!f?.path) return undefined;
    return this.toItem(`scene:${s.id}`, 'video', s, { ...f, path: serverPath(f.path, this.pathMap) });
  }

  private imageItem(i: StashImage): RemoteMediaItem | undefined {
    const f = i.visual_files?.[0];
    if (!f?.path) return undefined;
    return this.toItem(`image:${i.id}`, f.__typename === 'VideoFile' ? 'video' : 'image', i, { ...f, path: serverPath(f.path, this.pathMap) });
  }

  /** The item as the host gets it. */
  private toItem(id: string, kind: 'video' | 'image', s: StashScene | StashImage, f: StashFile): RemoteMediaItem | undefined {
    const tags = (s.tags ?? []).map((t) => t.name.trim().toLowerCase()).filter((t) => t.length > 0);
    const performers = (s.performers ?? []).map((p) => p.name).filter((p) => p.trim().length > 0);
    const studio = s.studio?.name?.trim() || undefined;
    const title = s.title?.trim() || undefined;
    const details = s.details?.trim() || undefined;
    const who = [studio, performers.length > 0 ? `with ${performers.slice(0, 3).join(' & ')}` : undefined].filter(Boolean).join(', ');
    const description = [title ? `"${title}"` : path.basename(f.path), who ? `(${who})` : ''].filter(Boolean).join(' ');
    const e = ext(f.path);
    return {
      id,
      kind,
      file: f.path,
      ...(MIME[e] ? { mime: MIME[e] } : {}),
      description,
      tags: [...new Set([...tags, 'explicit'])],
      ...(title ? { title } : {}),
      ...(details ? { details } : {}),
      ...(studio ? { studio } : {}),
      ...(performers.length > 0 ? { performers } : {}),
      ...(typeof f.size === 'number' ? { bytes: f.size } : {}),
      ...(typeof f.width === 'number' && typeof f.height === 'number' ? { width: f.width, height: f.height } : {}),
      ...(kind === 'video' && typeof f.duration === 'number' && f.duration > 0 ? { durationMs: Math.round(f.duration * 1000) } : {}),
    };
  }
}

/** The media-source provider over a client (made again whenever the settings or the key change). */
export function stashProvider(client: StashClient): MediaSourceProvider {
  return {
    search: (query) => client.search(query),
    fetch: (itemId) => client.fetch(itemId),
    lookup: (file) => client.lookup(file),
  };
}

/** Whether the settings and key make a usable source. */
export function stashConfig(settings: StashSettings | undefined, apiKey: string | undefined): StashConfig | undefined {
  if (!settings?.enabled || !apiKey || !settings.url) return undefined;
  return { url: settings.url, apiKey };
}

/** What the manager needs from the server. */
export interface StashSourceDeps {
  sources: { register(info: MediaSourceInfo, provider: MediaSourceProvider): void; unregister(id: string): boolean };
  settings: () => Promise<{ stash?: StashSettings }>;
  secrets: { get(owner: string, name: string): Promise<string | undefined>; set(owner: string, name: string, value: string): Promise<void>; remove(owner: string, name: string): Promise<unknown> };
  logger: { info(m: string): void; warn(m: string, ...rest: unknown[]): void };
  fetchImpl?: StashFetch;
  pathMap?: StashPathMap;
}

/**
 * Keeps `rpchat.stash/library` registered exactly while Settings → Stash is on with a key, and
 * made from the current URL and key (`refresh` after any settings or key change).
 */
export class StashSourceManager {
  private client: StashClient | undefined;
  private signature = '';
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly deps: StashSourceDeps) {}

  refresh(): Promise<void> {
    this.chain = this.chain.then(() => this.apply()).catch((err) => this.deps.logger.warn('[stash] could not update the source', err));
    return this.chain;
  }

  async setApiKey(value: string | null): Promise<void> {
    const key = typeof value === 'string' ? value.trim() : '';
    if (key) await this.deps.secrets.set(STASH_SECRET_OWNER, STASH_SECRET_NAME, key);
    else await this.deps.secrets.remove(STASH_SECRET_OWNER, STASH_SECRET_NAME);
    await this.refresh();
  }

  /** For Settings: whether it is set up, and what Stash says when it is. Never the key. */
  async status(): Promise<{ enabled: boolean; url: string; hasKey: boolean; registered: boolean; ok?: boolean; version?: string; scenes?: number; images?: number; error?: string }> {
    const settings = (await this.deps.settings()).stash;
    const hasKey = Boolean(await this.deps.secrets.get(STASH_SECRET_OWNER, STASH_SECRET_NAME));
    const base = { enabled: settings?.enabled === true, url: settings?.url ?? '', hasKey, registered: this.client !== undefined };
    if (!this.client) return base;
    try {
      return { ...base, ok: true, ...(await this.client.status()) };
    } catch (err) {
      return { ...base, ok: false, error: (err as Error).message };
    }
  }

  private async apply(): Promise<void> {
    const settings = (await this.deps.settings()).stash;
    const key = await this.deps.secrets.get(STASH_SECRET_OWNER, STASH_SECRET_NAME);
    const config = stashConfig(settings, key);
    const signature = config ? JSON.stringify([config.url, createHash('sha256').update(config.apiKey).digest('hex')]) : '';
    if (signature === this.signature) return;
    this.signature = signature;
    if (this.client) {
      this.deps.sources.unregister(STASH_SOURCE_ID);
      this.client = undefined;
    }
    if (!config) return;
    this.client = new StashClient(config, this.deps.fetchImpl, undefined, this.deps.pathMap);
    this.deps.sources.register(STASH_SOURCE_INFO, stashProvider(this.client));
    this.deps.logger.info(`[stash] source ${STASH_SOURCE_ID} on (${config.url})`);
  }
}
