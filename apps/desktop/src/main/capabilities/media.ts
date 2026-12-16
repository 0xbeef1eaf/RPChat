/**
 * `sdk.media` host handler. Image/video overlays are created by the active
 * `DisplayBackend`; audio plays in one hidden Electron window regardless of
 * backend. Tracks `MediaItem`s, handles `durationMs`/`closeOnEnd`, and never
 * fails on a `closed` report for an item it already removed. A full-screen
 * overlay (`overlay()`) is one item with one backend overlay per screen.
 *
 * An asset is either a pack-relative path, `home:<path>`, a file in the character's own home
 * directory (an `sdk.webcam` capture, anything `sdk.files` wrote), or `remote:<path>`, an item of a
 * plugin's remote media source. The home is served to the media pages over `rp-asset://` like a
 * pack root, under the host `HomeAssetRoots` registers for it; a remote item is downloaded into the
 * cache `RemoteMediaCache` keeps and served from there.
 *
 * How much may be on screen at once is `settings.media` (`AppSettings.media`, pinnable by the
 * policy's `settings.media` block), counted per `MediaKind`: images, video and audio each have
 * their own concurrency cap and their own queue. Admission never blocks the caller — a call over
 * its kind's cap joins that kind's queue and returns a handle in the `queued` state straight away,
 * and the item opens on its own as soon as one of the open items of that kind goes away, raising
 * `media-started`. `close()` works on a queued item too: it leaves the queue and reports
 * `media-closed` without ever having been shown. A cap of `0` is no cap, which is the default, so
 * nothing queues unless someone asked for a limit.
 *
 * `playAudio` and `playPlaylist` with `{ device: "phone" }` (or a device id or name) play on a paired
 * phone instead (through `deps.phone`). Such an item is listed, closed and counted in
 * `closeAll` like any other, carries `device` in its handle and its events, and is not subject to
 * the desktop's audio caps. A phone playlist is one item for the whole list: the phone moves from
 * track to track itself, and its `media-track` events carry that one `mediaId`.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import type { CharacterRef, LoadedPack } from '@rp/shared';
import type {
  ActionContext,
  ActionTrigger,
  AppSettings,
  CapabilityHandler,
  FullscreenOverlayOptions,
  HostEvent,
  Json,
  MediaCloseReason,
  MediaConcurrencySettings,
  MediaItem,
  MediaKind,
  MediaKindLimits,
  MediaOverlayOptions,
  MediaState,
  MediaWindowEvent,
  MonitorInfo,
  MonitorSelector,
  OverlayOptions,
  OverlayUpdate,
  AudioPageOptions,
  PlayVideoOptions,
  ShowImageOptions,
} from '@rp/shared';
import { DEFAULT_MEDIA_SETTINGS, REMOTE_ASSET_PREFIX, RpError, UNLIMITED, assetUrl, capOf, characterRef, homeAsset, parseAssetSource } from '@rp/shared';
import { assetKindFor, readFileMediaMeta, resolveAssetPath } from '@rp/pack';
import type { Logger } from '@rp/core';
import type { DisplayBackend, OverlayClosedDetail, OverlayHandle, OverlaySpec, OverlayWindowLike } from '../display/backend.js';
import { clampOpacity, nearestLayer, resolveOverlayOptions } from '../display/backend.js';
import { selectMonitor } from '../display/placement.js';
import type { RemoteMediaFiles } from './remote-media.js';
import { fileDurationMs } from './audio-duration.js';
import { Playlist, parsePlaylistOptions } from './playlist.js';
import type { MediaControl } from './media-control.js';
import { hasExecutable, spawnCapture } from '../commands.js';
import type { AudioEndReason } from '@rp/companion-protocol';

export interface MediaHandle {
  id: string;
  kind: MediaKind;
  asset: string;
  /** `queued` means it is waiting behind other media of its kind and will open by itself. */
  state: MediaState;
  /** The phone's name, for audio playing on a phone. */
  device?: string;
}

/**
 * The character home roots `sdk.files` owns, as `sdk.media` needs them: where a character's home
 * is, and the `rp-asset://` host that serves it (registering it as a side effect of being asked).
 */
export interface CharacterHomeAssets {
  dirFor(ref: CharacterRef): string;
  host(ref: CharacterRef): string;
}

export interface MediaManagerDeps {
  backend(): DisplayBackend;
  /** Hidden window for audio (created lazily by the caller). */
  audioWindow(): OverlayWindowLike;
  packs: { getLoaded(packId: string): LoadedPack };
  /** Character home directories and the asset-protocol hosts they are served under. */
  homes: CharacterHomeAssets;
  /** Items of remote media sources, downloaded on first show. Absent: `remote:` assets are refused. */
  remote?: RemoteMediaFiles;
  settings(): Promise<AppSettings>;
  logger: Logger;
  /** Host events for `sdk.events`: `media-clicked` and `media-closed` (see `docs/spec/living.md`). */
  emit?: (event: HostEvent) => void;
  /**
   * Converts videos the media pages cannot decode (an HEVC or ProRes QuickTime file, AC-3 sound)
   * into a copy they can, returning the stand-in to play; `undefined` plays the file itself.
   * Absent leaves every video to the page, which is what it was before conversion existed.
   */
  video?: { playable(file: string): Promise<{ file: string; url: string } | undefined> };
  /**
   * Length in ms of a file whose headers `audio-duration.ts` cannot read (raw AAC, WebM). Absent
   * asks `ffprobe` when it is on PATH; null when nothing knows.
   */
  probeDuration?: (file: string) => Promise<number | null>;
  /** Audio on a paired phone (`{ device: "phone" }`). Absent: such calls fail with `no-device`. */
  phone?: PhoneAudioPort;
}

/** What `sdk.media.analyze` returns. */
export interface MediaAnalysis {
  asset: string;
  kind: MediaKind;
  /** Length in ms, null when it cannot be read. */
  durationMs: number | null;
  /** Beats per minute from the pack's media.json, null when the author set none. */
  bpm: number | null;
  /** Pixel width of a video asset, when readable from the file. */
  width?: number;
  /** Pixel height of a video asset, when readable from the file. */
  height?: number;
}

/** What `sdk.media.playPlaylist` returns. */
export interface PlaylistHandle {
  id: string;
  count: number;
  /** The first track's media id. */
  mediaId: string | undefined;
  /** The phone's name, for a playlist on a phone. */
  device?: string;
}

export interface PhoneTrack {
  /** The file on this machine. */
  file: string;
}

export interface PhonePlayOptions {
  volume?: number;
  loop?: boolean;
  fadeInMs?: number;
  fadeOutMs?: number;
  durationMs?: number;
  crossfadeMs?: number;
  characterRef?: string;
}

export interface PhonePlayListener {
  /** The play has an id and a phone, just before the call goes out. */
  onStart?(info: { playId: string; device: string }): void;
  /** A track started on the phone (0 is the first). */
  onTrack?(index: number): void;
  /** The play is over on the phone. Not called after `stop`. */
  onEnded?(reason: AudioEndReason): void;
}

export interface PhonePlayResult {
  playId: string;
  /** The phone's name, for events. */
  device: string;
  deviceId: string;
  /** The volume the phone plays at, after its cap. */
  volume?: number;
  /** `headphones` or `speaker`, as the phone reports. */
  route?: string;
}

/** Audio on a paired phone, as `MediaManager` uses it. */
export interface PhoneAudioPort {
  play(device: string, tracks: PhoneTrack[], options: PhonePlayOptions, listener: PhonePlayListener, kind: 'play' | 'playlist'): Promise<PhonePlayResult>;
  stop(playId: string): Promise<void>;
}

/** An audio item playing on a phone. */
interface PhoneItem {
  item: MediaItem;
  owner: string;
  device: string;
  playId: string | undefined;
  /** Set for a phone playlist. */
  playlist?: { id: string; assets: string[] };
  /** `close` ran (maybe before the phone answered). */
  closed?: boolean;
}

/** `opts.device`: undefined (or "desktop") for this machine, else "phone" or a device id or name. */
export function deviceOption(v: unknown): string | undefined {
  if (v === undefined || v === null || v === 'desktop') return undefined;
  if (typeof v !== 'string' || !v.trim() || v.length > 128) throw new RpError('INVALID_ARGUMENT', 'device must be "phone", "desktop" or a paired device id');
  return v.trim();
}

/** Pure: the `media-closed` reason for how phone audio ended. */
export function phoneCloseReason(r: AudioEndReason): MediaCloseReason {
  return r === 'ended' ? 'ended' : r === 'timeout' ? 'timeout' : r === 'error' ? 'error' : 'api';
}

/** Longest a fade on the audio page may be. */
const MAX_FADE_MS = 30_000;

/** `ffprobe`'s view of a video's dimensions, null without ffprobe or when it does not know. */
async function ffprobeVideoDimensions(file: string): Promise<{ width: number; height: number } | null> {
  if (!hasExecutable('ffprobe')) return null;
  try {
    const r = await spawnCapture(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file],
      { timeoutMs: 10_000 },
    );
    if (r.code !== 0) return null;
    const parsed = JSON.parse(r.stdout) as { streams?: Array<{ width?: unknown; height?: unknown }> };
    const s = parsed.streams?.[0];
    if (typeof s?.width === 'number' && typeof s?.height === 'number' && s.width > 0 && s.height > 0) {
      return { width: Math.round(s.width), height: Math.round(s.height) };
    }
    return null;
  } catch {
    return null;
  }
}

/** `ffprobe`'s view of a file's length, null without ffprobe or when it does not know. */
export async function ffprobeDurationMs(file: string): Promise<number | null> {
  if (!hasExecutable('ffprobe')) return null;
  try {
    const r = await spawnCapture('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file], { timeoutMs: 10_000 });
    const seconds = Number.parseFloat(r.stdout.trim());
    return r.code === 0 && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
  } catch {
    return null;
  }
}

interface Managed {
  item: MediaItem;
  owner: string;
  sessionId: string;
  /** The backend overlays behind this item: one per screen (several only for a full-screen overlay), none for audio. */
  handles: OverlayHandle[];
  timer?: NodeJS.Timeout;
  offs: Array<() => void>;
  /** Full-screen overlay: it is pinned to its screens, so `update` only fades it. */
  fullscreen?: boolean;
  /** The call that opened it, with later `update`s folded into its options: what a restart needs to open it again. */
  request: Pending;
}

/**
 * One `sdk.media` call waiting for a slot: everything `start` needs to open it later. The call
 * that created it has already returned, so nothing here may fail in a way the character could
 * still catch — the asset is resolved before an item is ever queued.
 */
export interface Pending {
  id: string;
  kind: MediaKind;
  /** Which entry point queued it: `show` is `showImage`/`playVideo`, `overlay` the whole-screen wash. */
  mode: 'show' | 'overlay' | 'audio';
  asset: string;
  context: ActionContext;
  owner: string;
  /** Mutable: `update` on a queued item folds its patch in here, so it opens the way it was last asked to. */
  options: Record<string, unknown>;
  queuedAt: string;
}

/** Who an event is about; the same fields whether the item is open or still queued. */
interface EventSubject {
  id: string;
  asset: string;
  packId: string;
  kind: MediaKind;
  owner: string;
}

export const MEDIA_KINDS: readonly MediaKind[] = ['image', 'video', 'audio'];

/** The effective per-kind limits: non-negative whole numbers or `UNLIMITED`, defaults for anything missing or nonsensical. */
export function mediaLimits(raw: Partial<MediaConcurrencySettings> | undefined): MediaConcurrencySettings {
  const side = (which: 'maxConcurrent' | 'maxQueued'): MediaKindLimits => {
    const from = raw?.[which];
    const out: MediaKindLimits = { ...DEFAULT_MEDIA_SETTINGS[which] };
    for (const kind of MEDIA_KINDS) {
      const v = from?.[kind];
      if (typeof v === 'number' && Number.isFinite(v) && (v >= 0 || v === UNLIMITED)) out[kind] = Math.round(v);
    }
    return out;
  };
  return { maxConcurrent: side('maxConcurrent'), maxQueued: side('maxQueued') };
}

const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
/** Default opacity of a full-screen overlay: seen, but still worked through. */
export const FULLSCREEN_DEFAULT_OPACITY = 0.25;
/** Default volume of a full-screen video overlay. */
export const FULLSCREEN_DEFAULT_VOLUME = 0.5;

function asObject<T extends object>(v: unknown): T {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as T) : ({} as T);
}

function toHandle(item: MediaItem): MediaHandle {
  return { id: item.id, kind: item.kind, asset: item.asset, state: item.state };
}

function pendingHandle(p: Pending): MediaHandle {
  return { id: p.id, kind: p.kind, asset: p.asset, state: 'queued' };
}

function pendingItem(p: Pending): MediaItem {
  return { id: p.id, kind: p.kind, asset: p.asset, packId: p.context.packId, startedAt: '', state: 'queued', queuedAt: p.queuedAt };
}

function subjectOf(m: Managed): EventSubject {
  return { id: m.item.id, asset: m.item.asset, packId: m.item.packId, kind: m.item.kind, owner: m.owner };
}

function pendingSubject(p: Pending): EventSubject {
  return { id: p.id, asset: p.asset, packId: p.context.packId, kind: p.kind, owner: p.owner };
}

/**
 * The screens a full-screen overlay covers: every monitor for `all` (the default), else the one the
 * selector picks. The screen that plays the video's sound comes first — the one under the cursor if
 * the pointer is on a covered screen, else the primary.
 */
export function overlayScreens(selector: MediaOverlayOptions['monitor'], monitors: MonitorInfo[]): MonitorInfo[] {
  if (monitors.length === 0) throw new RpError('CAPABILITY_FAILED', 'No monitor is available for a full-screen overlay');
  if (selector !== undefined && selector !== 'all') return [selectMonitor(selector as MonitorSelector, monitors)];
  const lead = monitors.find((m) => m.hasCursor) ?? monitors.find((m) => m.primary) ?? (monitors[0] as MonitorInfo);
  return [lead, ...monitors.filter((m) => m.id !== lead.id)];
}

/** `update` on a full-screen overlay: it keeps its screens, its size and its click-through, so only a fade gets through. */
export function fullscreenUpdate(patch: OverlayUpdate): OverlayUpdate {
  return patch.opacity !== undefined ? { opacity: patch.opacity } : {};
}

export class MediaManager {
  private readonly items = new Map<string, Managed>();
  /** Calls waiting for a slot, oldest first, all kinds in one list (each kind is counted separately). */
  private readonly queue: Pending[] = [];
  /** Slots handed out but not yet in `items`: a start that is still awaiting the backend. */
  private readonly starting: Record<MediaKind, number> = { image: 0, video: 0, audio: 0 };
  /** Admission decisions run one at a time, so two calls racing cannot both take the last slot. */
  private admitting: Promise<unknown> = Promise.resolve();
  private audioListening: OverlayWindowLike | undefined;
  /** At most one playlist per character (keyed by owner). */
  private readonly playlists = new Map<string, Playlist>();
  /** Audio playing on a phone, by media id. */
  private readonly phoneItems = new Map<string, PhoneItem>();

  constructor(private readonly deps: MediaManagerDeps) {}

  async show(kind: 'image' | 'video', context: ActionContext, asset: string, rawOptions: unknown): Promise<MediaHandle> {
    if (typeof asset !== 'string' || asset.length === 0) throw new RpError('INVALID_ARGUMENT', 'Asset path must be a string');
    // Resolved here rather than in `start`: a bad asset must fail the character's call, not a
    // queued start it can no longer catch. For a remote item this is the download.
    await this.locate(context, asset);
    return this.admit({ id: randomUUID(), kind, mode: 'show', asset, context, owner: characterRef(context.packId, context.characterId), options: asObject(rawOptions), queuedAt: new Date().toISOString() });
  }

  private async startShow(pending: Pending): Promise<MediaHandle> {
    const { id, context, asset } = pending;
    const kind = pending.kind as 'image' | 'video';
    const options = pending.options as ShowImageOptions & PlayVideoOptions;
    const { file, url } = await this.playable(kind, await this.locate(context, asset));
    const backend = this.deps.backend();
    const settings = await this.deps.settings();
    const monitors = await backend.monitors();
    const resolved = resolveOverlayOptions(options as OverlayOptions, monitors, { layer: settings.mediaAlwaysOnTop ? 'top' : 'bottom', randomSize: true });
    const page: ShowImageOptions | PlayVideoOptions =
      kind === 'image'
        ? {
            ...(options.caption !== undefined ? { caption: String(options.caption) } : {}),
            ...(durationOf(options) !== undefined ? { durationMs: durationOf(options) } : {}),
            ...(options.closeOnClick !== undefined ? { closeOnClick: Boolean(options.closeOnClick) } : {}),
          }
        : {
            ...(typeof options.volume === 'number' ? { volume: options.volume } : {}),
            ...(options.loop !== undefined ? { loop: Boolean(options.loop) } : {}),
            ...(options.closeOnEnd !== undefined ? { closeOnEnd: Boolean(options.closeOnEnd) } : {}),
            ...(options.muted !== undefined ? { muted: Boolean(options.muted) } : {}),
          };
    const spec: OverlaySpec = {
      id,
      kind,
      file,
      assetUrl: url,
      packId: context.packId,
      asset,
      options: resolved,
      page,
    };
    const info = backend.info();
    const item: MediaItem = {
      id,
      kind,
      asset,
      packId: context.packId,
      startedAt: new Date().toISOString(),
      state: 'open',
      overlay: {
        layer: nearestLayer(resolved.layer, info.supports.layers),
        opacity: resolved.opacity,
        clickThrough: resolved.clickThrough,
        monitorId: resolved.monitor.id,
      },
    };
    const managed: Managed = { item, owner: pending.owner, sessionId: context.sessionId, handles: [], offs: [], request: pending };
    this.items.set(id, managed);
    let handle: OverlayHandle;
    try {
      handle = await backend.createOverlay(spec);
    } catch (err) {
      this.items.delete(id);
      throw RpError.from(err, 'CAPABILITY_FAILED');
    }
    managed.handles = [handle];
    const closeOnEnd = kind === 'video' && options.closeOnEnd !== false && !options.loop;
    managed.offs.push(
      handle.on('closed', (detail) => this.remove(id, (detail as OverlayClosedDetail | undefined)?.reason ?? 'api')),
      handle.on('clicked', () => this.emitEvent('media-clicked', subjectOf(managed))),
      handle.on('ended', () => {
        if (closeOnEnd) void this.close(id, 'ended');
      }),
      handle.on('error', (detail) => {
        this.deps.logger.warn(`[media] ${kind} ${asset} failed: ${String(detail)}`);
        void this.close(id, 'error');
      }),
    );
    const duration = durationOf(options);
    if (duration !== undefined) {
      // An image's page runs its own timer and animates out; this one is the backstop. A video has
      // no page timer, so it stops right on time.
      managed.timer = setTimeout(() => void this.close(id, 'timeout'), kind === 'image' ? duration + 250 : duration);
      managed.timer.unref?.();
    }
    if (!this.items.has(id)) {
      // Closed while we were awaiting createOverlay.
      await handle.close().catch(() => undefined);
    }
    return toHandle(item);
  }

  /**
   * `sdk.media.overlay`: an image or video washed over whole screens — one backend overlay per
   * screen, all tracked as a single item, so the character closes every screen with one handle.
   * Always click-through, always on the `overlay` layer; the page tiles the picture out from the
   * centre when its aspect ratio does not match the screen.
   */
  async overlay(context: ActionContext, asset: string, rawOptions: unknown): Promise<MediaHandle> {
    if (typeof asset !== 'string' || asset.length === 0) throw new RpError('INVALID_ARGUMENT', 'Asset path must be a string');
    // The located file's own extension says what it is: a remote item's id need not have one.
    const kind = assetKindFor((await this.locate(context, asset)).file);
    if (kind !== 'image' && kind !== 'video') {
      throw new RpError('INVALID_ARGUMENT', `sdk.media.overlay needs an image or video asset; "${asset}" is ${kind}`, { path: asset, kind });
    }
    return this.admit({ id: randomUUID(), kind, mode: 'overlay', asset, context, owner: characterRef(context.packId, context.characterId), options: asObject(rawOptions), queuedAt: new Date().toISOString() });
  }

  private async startOverlay(pending: Pending): Promise<MediaHandle> {
    const { id, context, asset } = pending;
    const kind = pending.kind as 'image' | 'video';
    const options = pending.options as MediaOverlayOptions;
    const { file, url } = await this.playable(kind, await this.locate(context, asset));
    const backend = this.deps.backend();
    const screens = overlayScreens(options.monitor, await backend.monitors());
    const opacity = clampOpacity(options.opacity, FULLSCREEN_DEFAULT_OPACITY);
    // Same 0..1 clamp as opacity, with the volume default the docs promise.
    const volume = clampOpacity(options.volume, FULLSCREEN_DEFAULT_VOLUME);
    const duration = durationOf(options);
    // A timed overlay should stay filled for its whole duration, so a video loops unless told not to.
    const loop = options.loop !== undefined ? Boolean(options.loop) : duration !== undefined;
    const item: MediaItem = {
      id,
      kind,
      asset,
      packId: context.packId,
      startedAt: new Date().toISOString(),
      state: 'open',
      overlay: {
        layer: nearestLayer('overlay', backend.info().supports.layers),
        opacity,
        clickThrough: true,
        ...(screens.length === 1 ? { monitorId: (screens[0] as MonitorInfo).id } : {}),
      },
    };
    const managed: Managed = {
      item,
      owner: pending.owner,
      sessionId: context.sessionId,
      handles: [],
      offs: [],
      fullscreen: true,
      request: pending,
    };
    this.items.set(id, managed);
    const opened: OverlayHandle[] = [];
    try {
      for (const [index, monitor] of screens.entries()) {
        const page: FullscreenOverlayOptions = {
          media: kind,
          opacity,
          // One soundtrack: the lead screen plays, the copies are silent.
          ...(kind === 'video' ? { volume: index === 0 ? volume : 0, loop, muted: options.muted === true || index > 0 } : {}),
        };
        opened.push(
          await backend.createOverlay({
            // The first screen carries the item's own id; the others hang off it.
            id: index === 0 ? id : `${id}#${index}`,
            kind: 'fullscreen',
            file,
            assetUrl: url,
            packId: context.packId,
            asset,
            options: { monitor, layer: 'overlay', opacity, clickThrough: true, anchor: 'top-left', marginPx: 0, x: 0, y: 0, width: monitor.width, height: monitor.height },
            page: {},
            fullscreen: page,
          }),
        );
      }
    } catch (err) {
      this.items.delete(id);
      for (const handle of opened) await handle.close().catch(() => undefined);
      throw RpError.from(err, 'CAPABILITY_FAILED');
    }
    managed.handles = opened;
    for (const handle of opened) {
      managed.offs.push(
        // One screen going away takes the whole overlay with it, so screens never disagree.
        handle.on('closed', (detail) => void this.close(id, (detail as OverlayClosedDetail | undefined)?.reason ?? 'api')),
        handle.on('ended', () => {
          if (!loop) void this.close(id, 'ended');
        }),
        handle.on('error', (detail) => {
          this.deps.logger.warn(`[media] full-screen ${kind} ${asset} failed: ${String(detail)}`);
          void this.close(id, 'error');
        }),
      );
    }
    if (duration !== undefined) {
      managed.timer = setTimeout(() => void this.close(id, 'timeout'), duration);
      managed.timer.unref?.();
    }
    if (!this.items.has(id)) {
      // Closed while we were opening the screens.
      for (const handle of opened) await handle.close().catch(() => undefined);
    }
    return toHandle(item);
  }

  async playAudio(context: ActionContext, asset: string, rawOptions: unknown): Promise<MediaHandle> {
    if (typeof asset !== 'string' || asset.length === 0) throw new RpError('INVALID_ARGUMENT', 'Asset path must be a string');
    const options = asObject<Record<string, unknown>>(rawOptions);
    const device = deviceOption(options.device);
    if (device) return this.playOnPhone(context, device, [asset], options);
    await this.locate(context, asset);
    return this.admit({ id: randomUUID(), kind: 'audio', mode: 'audio', asset, context, owner: characterRef(context.packId, context.characterId), options: asObject(rawOptions), queuedAt: new Date().toISOString() });
  }

  private async startAudio(pending: Pending): Promise<MediaHandle> {
    const { id, context, asset } = pending;
    const options = pending.options as AudioPageOptions;
    const win = this.deps.audioWindow();
    this.listenAudio(win);
    await win.whenReady();
    const item: MediaItem = { id, kind: 'audio', asset, packId: context.packId, startedAt: new Date().toISOString(), state: 'open' };
    const managed: Managed = { item, owner: pending.owner, sessionId: context.sessionId, handles: [], offs: [], request: pending };
    this.items.set(id, managed);
    const page: AudioPageOptions = {};
    if (typeof options.volume === 'number') page.volume = options.volume;
    if (options.loop !== undefined) page.loop = Boolean(options.loop);
    for (const key of ['fadeInMs', 'fadeOutMs'] as const) {
      const v = options[key];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) page[key] = Math.min(Math.round(v), MAX_FADE_MS);
    }
    const { url } = await this.locate(context, asset);
    win.send({ type: 'play-audio', id, url, options: page });
    const duration = durationOf(options);
    if (duration !== undefined && this.items.has(id)) {
      managed.timer = setTimeout(() => void this.close(id, 'timeout'), duration);
      managed.timer.unref?.();
    }
    return toHandle(item);
  }

  /**
   * What a video item actually opens. A pack may ship any of the video formats `docs/spec/pack.md`
   * lists, but the page behind an HTML overlay is Chromium, which decodes a narrower set than those
   * containers can hold: a QuickTime file holding HEVC or ProRes is converted once (see
   * `video-compat.ts`) and played from the cache. Native media backends (`nativeMediaDecode`),
   * images and sounds, and videos that play as they are, are opened where they lie. A converter
   * that fails changes nothing: the page gets the original and reports the error it would have
   * reported anyway.
   */
  private async playable(kind: MediaKind, located: { file: string; url: string }): Promise<{ file: string; url: string }> {
    if (kind !== 'video' || !this.deps.video || this.deps.backend().nativeMediaDecode === true) return located;
    try {
      return (await this.deps.video.playable(located.file)) ?? located;
    } catch (err) {
      this.deps.logger.warn(`[media] could not check whether ${located.file} is playable: ${String(err)}`);
      return located;
    }
  }

  /**
   * The file behind an asset argument and the URL the media page loads it from: a pack asset from
   * the pack root under the pack's own id, a `home:<path>` one from the character's home directory
   * under the host `HomeAssetRoots` hands out for it. Both are resolved through the same path guard.
   * A home file's existence is checked here, since the dispatcher resolves pack paths against the
   * pack but cannot see into the home. A `remote:<path>` item is downloaded (once; later calls hit
   * the cache) and served from the remote media cache.
   */
  private async locate(context: ActionContext, asset: string): Promise<{ file: string; url: string }> {
    const parsed = parseAssetSource(asset);
    if (parsed.source === 'remote') {
      if (!this.deps.remote) throw new RpError('INVALID_ARGUMENT', `"${asset}" is an item of a remote media source, which this app cannot show`, { path: parsed.path, source: 'remote' });
      return this.deps.remote.file(parsed.path, context);
    }
    if (parsed.source === 'pack') {
      const pack = this.deps.packs.getLoaded(context.packId);
      return { file: resolveAssetPath(pack.root, asset), url: assetUrl(context.packId, asset) };
    }
    const ref = characterRef(context.packId, context.characterId);
    const file = resolveAssetPath(this.deps.homes.dirFor(ref), parsed.path);
    if (!isFile(file)) {
      throw new RpError('NOT_FOUND', `"${parsed.path}" is not a file in your home directory (sdk.files.list shows what is)`, { path: parsed.path, source: 'home' });
    }
    return { file, url: assetUrl(this.deps.homes.host(ref), parsed.path) };
  }

  /**
   * Open `pending` now, put it in its kind's queue, or refuse it because the queue is full too.
   * Returns as soon as the decision is made — a queued call does not wait for its turn.
   */
  private async admit(pending: Pending): Promise<MediaHandle> {
    const decision = await this.serialise(async () => {
      const limits = mediaLimits((await this.deps.settings()).media);
      const cap = capOf(limits.maxConcurrent[pending.kind]);
      // A queue that already has entries of this kind is joined even when a slot looks free, so
      // items always start in the order they were asked for.
      const waiting = this.queue.filter((q) => q.kind === pending.kind).length;
      if (cap === 0 || (waiting === 0 && this.countOf(pending.kind) < cap)) {
        this.starting[pending.kind]++;
        return 'start' as const;
      }
      if (waiting >= capOf(limits.maxQueued[pending.kind])) return { full: limits } as const;
      this.queue.push(pending);
      return 'queued' as const;
    });
    if (decision === 'start') {
      try {
        return await this.start(pending);
      } finally {
        this.starting[pending.kind]--;
        // The limit may have been raised since the queue formed; a start is as good a moment as a
        // close to notice, and the queue stays empty in the usual (uncapped) case anyway.
        this.pump(pending.kind);
      }
    }
    if (decision === 'queued') return pendingHandle(pending);
    const { maxConcurrent, maxQueued } = decision.full;
    throw new RpError(
      'CAPABILITY_FAILED',
      `Too much ${pending.kind} media at once: ${maxConcurrent[pending.kind]} can run and ${maxQueued[pending.kind]} can wait, and the queue is full. Close something first.`,
      { kind: pending.kind, maxConcurrent: maxConcurrent[pending.kind], maxQueued: maxQueued[pending.kind] },
    );
  }

  private start(pending: Pending): Promise<MediaHandle> {
    if (pending.mode === 'audio') return this.startAudio(pending);
    if (pending.mode === 'overlay') return this.startOverlay(pending);
    return this.startShow(pending);
  }

  /** Open/playing items of `kind`, plus the slots already handed to a start that is still running. */
  private countOf(kind: MediaKind): number {
    let open = 0;
    for (const m of this.items.values()) if (m.item.kind === kind) open++;
    return open + this.starting[kind];
  }

  /** Start whatever of `kind` now fits, oldest first. Fire and forget: nothing waits for the queue. */
  private pump(kind: MediaKind): void {
    // Nothing of this kind is waiting, which is every call on a machine with no limits set: the
    // whole queue costs nothing until someone asks for one.
    if (!this.queue.some((q) => q.kind === kind)) return;
    void (async () => {
      for (;;) {
        const next = await this.serialise(async () => this.take(kind));
        if (!next) return;
        try {
          await this.start(next);
          this.emitEvent('media-started', pendingSubject(next));
        } catch (err) {
          // Nobody is left holding the promise of a queued call, so a failed start is reported the
          // way any other failure is: the item goes away, with `error`.
          this.deps.logger.warn(`[media] queued ${next.kind} ${next.asset} could not start: ${String(err)}`);
          this.emitEvent('media-closed', pendingSubject(next), { reason: 'error' });
        } finally {
          this.starting[kind]--;
        }
      }
    })();
  }

  /** Under the admission lock: the next queued item of `kind` that fits, with its slot already taken. */
  private async take(kind: MediaKind): Promise<Pending | undefined> {
    const cap = capOf(mediaLimits((await this.deps.settings()).media).maxConcurrent[kind]);
    if (cap !== 0 && this.countOf(kind) >= cap) return undefined;
    const index = this.queue.findIndex((q) => q.kind === kind);
    if (index < 0) return undefined;
    this.starting[kind]++;
    return this.queue.splice(index, 1)[0];
  }

  /** Run `fn` after every admission decision queued before it, so slot counts are never raced. */
  private serialise<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.admitting.then(fn, fn);
    this.admitting = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private listenAudio(win: OverlayWindowLike): void {
    if (this.audioListening === win) return;
    this.audioListening = win;
    win.onReport((event: MediaWindowEvent) => {
      const managed = this.items.get(event.id);
      if (!managed || managed.item.kind !== 'audio') return;
      if (event.type === 'ended') this.remove(event.id, 'ended');
      else if (event.type === 'closed') this.remove(event.id, event.reason ?? 'api');
      else if (event.type === 'error') {
        this.deps.logger.warn(`[media] audio ${managed.item.asset} failed: ${event.message}`);
        this.remove(event.id, 'error');
      }
    });
    win.onClosed(() => {
      for (const [id, m] of [...this.items]) if (m.item.kind === 'audio') this.remove(id, 'api');
      if (this.audioListening === win) this.audioListening = undefined;
    });
  }

  async update(id: string, patch: unknown): Promise<void> {
    const pending = this.queue.find((q) => q.id === id);
    if (pending) {
      // Not on screen yet, so the patch is folded into the options it will open with — the same
      // fields an open item would have taken, so waiting changes nothing about what `update` does.
      const raw = asObject<OverlayUpdate>(patch);
      if (pending.mode === 'show') Object.assign(pending.options, raw);
      else if (pending.mode === 'overlay') Object.assign(pending.options, fullscreenUpdate(raw));
      return;
    }
    const managed = this.items.get(id);
    if (!managed || managed.handles.length === 0) return; // audio or gone: no-op
    const raw = asObject<OverlayUpdate>(patch);
    const changes = managed.fullscreen ? fullscreenUpdate(raw) : raw;
    for (const handle of managed.handles) await handle.update(changes);
    Object.assign(managed.request.options, changes);
    if (managed.item.overlay) {
      if (changes.layer !== undefined) managed.item.overlay.layer = nearestLayer(changes.layer, this.deps.backend().info().supports.layers);
      if (typeof changes.opacity === 'number') managed.item.overlay.opacity = Math.min(1, Math.max(0, changes.opacity));
      if (changes.clickThrough !== undefined) managed.item.overlay.clickThrough = Boolean(changes.clickThrough);
    }
  }

  /**
   * Plays `assets` on a phone: one sound, or a playlist when `playlist` is given. Resolves once the
   * phone plays the first track; its refusal (headphones, silent mode, driving, offline) rejects.
   */
  private async playOnPhone(context: ActionContext, device: string, assets: string[], options: Record<string, unknown>, playlist?: { id: string }): Promise<MediaHandle> {
    const phone = this.deps.phone;
    if (!phone) throw new RpError('CAPABILITY_FAILED', 'No phone companion in this app', { reason: 'no-device' });
    const tracks: PhoneTrack[] = [];
    for (const asset of assets) tracks.push({ file: (await this.locate(context, asset)).file });
    const id = randomUUID();
    const owner = characterRef(context.packId, context.characterId);
    const item: MediaItem = { id, kind: 'audio', asset: assets[0] as string, packId: context.packId, startedAt: new Date().toISOString(), state: 'open' };
    const entry: PhoneItem = { item, owner, device, playId: undefined, ...(playlist ? { playlist: { id: playlist.id, assets } } : {}) };
    // In the map before the call: the first track's event may arrive before the answer.
    this.phoneItems.set(id, entry);
    const opts: PhonePlayOptions = { characterRef: owner };
    for (const key of ['volume', 'fadeInMs', 'fadeOutMs', 'durationMs', 'crossfadeMs'] as const) if (typeof options[key] === 'number') opts[key] = options[key] as number;
    if (options.loop !== undefined) opts.loop = Boolean(options.loop);
    try {
      const r = await phone.play(device, tracks, opts, {
        onStart: (info) => {
          entry.device = info.device;
          entry.playId = info.playId;
        },
        onTrack: (index) => this.onPhoneTrack(id, index),
        onEnded: (reason) => this.onPhoneEnded(id, reason),
      }, playlist ? 'playlist' : 'play');
      entry.device = r.device;
      entry.playId = r.playId;
      // Closed while the phone was still starting it: stop it now that it has an id.
      if (entry.closed) await phone.stop(r.playId);
    } catch (err) {
      this.phoneItems.delete(id);
      throw err;
    }
    return { ...toHandle(item), device: entry.device };
  }

  private onPhoneTrack(id: string, index: number): void {
    const entry = this.phoneItems.get(id);
    if (!entry?.playlist) return;
    const asset = entry.playlist.assets[index];
    if (asset === undefined) return;
    entry.item.asset = asset;
    this.emitRaw('media-track', entry, { playlistId: entry.playlist.id, index, asset, mediaId: id, count: entry.playlist.assets.length });
  }

  private onPhoneEnded(id: string, reason: AudioEndReason): void {
    const entry = this.phoneItems.get(id);
    if (!entry) return;
    this.finishPhone(entry, phoneCloseReason(reason), reason === 'ended' ? 'ended' : reason === 'error' ? 'error' : 'stopped', reason === 'headphones' ? { cause: 'headphones' } : {});
  }

  /** Forget a phone item and report `media-closed` (and `media-playlist-ended` for a playlist). */
  private finishPhone(entry: PhoneItem, reason: MediaCloseReason, listReason: 'ended' | 'stopped' | 'error', extra: Record<string, Json> = {}): void {
    if (!this.phoneItems.delete(entry.item.id)) return;
    this.emitEvent('media-closed', { id: entry.item.id, asset: entry.item.asset, packId: entry.item.packId, kind: 'audio', owner: entry.owner }, { reason, device: entry.device, ...extra });
    if (entry.playlist) this.emitRaw('media-playlist-ended', entry, { playlistId: entry.playlist.id, reason: listReason, ...extra });
  }

  private emitRaw(name: 'media-track' | 'media-playlist-ended', entry: PhoneItem, data: Record<string, Json>): void {
    if (!this.deps.emit) return;
    try {
      this.deps.emit({ name, data: { ...data, device: entry.device, packId: entry.item.packId, characterRef: entry.owner }, at: new Date().toISOString() });
    } catch (err) {
      this.deps.logger.debug(`[media] ${name} listener failed`, err);
    }
  }

  /** Close an item; `reason` is what `media-closed` reports (`api` for a character's or the app's own close). */
  async close(id: string, reason: MediaCloseReason = 'api'): Promise<void> {
    const onPhone = this.phoneItems.get(id);
    if (onPhone) {
      onPhone.closed = true;
      this.finishPhone(onPhone, reason, 'stopped');
      if (onPhone.playId) await this.deps.phone?.stop(onPhone.playId);
      return;
    }
    const queued = this.queue.findIndex((q) => q.id === id);
    if (queued >= 0) {
      const [pending] = this.queue.splice(queued, 1);
      this.emitEvent('media-closed', pendingSubject(pending as Pending), { reason });
      return;
    }
    const managed = this.items.get(id);
    if (!managed) return;
    if (managed.item.kind === 'audio') {
      const win = this.audioListening;
      if (win && !win.isDestroyed()) win.send({ type: 'close', id });
      this.remove(id, reason);
      return;
    }
    this.remove(id, reason);
    for (const handle of managed.handles) await handle.close().catch((err) => this.deps.logger.debug('[media] close failed', err));
  }

  /**
   * Play `assets` (already normalised audio asset strings) one after another. A character has one
   * playlist at a time: a new one stops the old. Resolves once the first track has started (or queued).
   */
  async playPlaylist(context: ActionContext, assets: string[], rawOptions: unknown): Promise<PlaylistHandle> {
    if (!Array.isArray(assets) || assets.length === 0 || !assets.every((a) => typeof a === 'string' && a.length > 0)) {
      throw new RpError('INVALID_ARGUMENT', 'playPlaylist needs a non-empty array of audio assets');
    }
    const options = parsePlaylistOptions(rawOptions);
    const owner = characterRef(context.packId, context.characterId);
    await this.stopPlaylist(owner);
    const id = randomUUID();
    const device = deviceOption(asObject<Record<string, unknown>>(rawOptions).device);
    if (device) {
      const handle = await this.playOnPhone(context, device, assets, { ...options }, { id });
      return { id, count: assets.length, mediaId: handle.id, ...(handle.device ? { device: handle.device } : {}) };
    }
    const playlist = new Playlist(id, owner, assets, options, {
      start: async (asset, track) => (await this.playAudio(context, asset, track)).id,
      stop: (mediaId) => this.close(mediaId),
      durationMs: async (asset) => this.durationOf(context, asset),
      emit: (name, data) => {
        if (!this.deps.emit) return;
        try {
          this.deps.emit({ name, data: { ...data, packId: context.packId, characterRef: owner }, at: new Date().toISOString() });
        } catch (err) {
          this.deps.logger.debug(`[media] ${name} listener failed`, err);
        }
      },
      onFinished: (doneId) => {
        if (this.playlists.get(owner)?.id === doneId) this.playlists.delete(owner);
      },
    });
    this.playlists.set(owner, playlist);
    await playlist.begin();
    return { id, count: assets.length, mediaId: playlist.playing.mediaId };
  }

  /** Stop the character's playlist (only if it is `id`, when given). True when one was stopped. */
  async stopPlaylist(owner: string, id?: string): Promise<boolean> {
    for (const entry of this.phoneItems.values()) {
      if (entry.owner !== owner || !entry.playlist || (id !== undefined && entry.playlist.id !== id)) continue;
      await this.close(entry.item.id);
      return true;
    }
    const playlist = this.playlists.get(owner);
    if (!playlist || (id !== undefined && playlist.id !== id)) return false;
    this.playlists.delete(owner);
    await playlist.stop();
    return true;
  }

  /** Length, video dimensions and tempo of an audio/video asset (normalised by the dispatcher). */
  async analyze(context: ActionContext, asset: string): Promise<MediaAnalysis> {
    if (typeof asset !== 'string' || asset.length === 0) throw new RpError('INVALID_ARGUMENT', 'Asset path must be a string');
    const { file } = await this.locate(context, asset);
    const kind: 'audio' | 'video' = assetKindFor(parseAssetSource(asset).path) === 'video' || assetKindFor(file) === 'video' ? 'video' : 'audio';
    const meta = await readFileMediaMeta(file, kind);
    const durationMs = meta.durationMs ?? (await (this.deps.probeDuration ?? ffprobeDurationMs)(file).catch(() => null));
    let bpm: number | null = null;
    if (parseAssetSource(asset).source === 'pack') {
      const entry = this.deps.packs.getLoaded(context.packId).assets.find((a) => a.path === asset);
      if (typeof entry?.bpm === 'number') bpm = entry.bpm;
    }
    const result: MediaAnalysis = { asset, kind, durationMs, bpm };
    if (kind === 'video') {
      const dims = meta.width !== undefined && meta.height !== undefined ? { width: meta.width, height: meta.height } : await ffprobeVideoDimensions(file);
      if (dims) {
        result.width = dims.width;
        result.height = dims.height;
      }
    }
    return result;
  }

  private async durationOf(context: ActionContext, asset: string): Promise<number | null> {
    const { file } = await this.locate(context, asset);
    const fromHeaders = await fileDurationMs(file).catch(() => null);
    if (fromHeaders !== null) return fromHeaders;
    return (this.deps.probeDuration ?? ffprobeDurationMs)(file).catch(() => null);
  }

  async closeAll(owner?: string): Promise<void> {
    for (const key of [...this.playlists.keys()]) if (owner === undefined || key === owner) await this.stopPlaylist(key);
    for (const p of [...this.queue]) if (owner === undefined || p.owner === owner) await this.close(p.id);
    for (const [id, m] of [...this.items]) if (owner === undefined || m.owner === owner) await this.close(id);
    for (const [id, p] of [...this.phoneItems]) if (owner === undefined || p.owner === owner) await this.close(id);
  }

  /** Open items first, then the ones still waiting, each in the order they were asked for. */
  list(owner?: string): MediaHandle[] {
    const mine = <T extends { owner: string }>(x: T) => owner === undefined || x.owner === owner;
    return [
      ...[...this.items.values()].filter(mine).map((m) => toHandle(m.item)),
      ...[...this.phoneItems.values()].filter(mine).map((p) => ({ ...toHandle(p.item), device: p.device })),
      ...this.queue.filter(mine).map(pendingHandle),
    ];
  }

  /**
   * What is on screen or waiting, as records a later launch can open again (`restore`): see
   * `mediaRecord` for what is left out and how a timed item's remaining time is kept.
   */
  snapshot(now = Date.now()): MediaRecord[] {
    const out: MediaRecord[] = [];
    for (const m of this.items.values()) {
      const record = mediaRecord(m.request, Date.parse(m.item.startedAt), now);
      if (record) out.push(record);
    }
    for (const p of this.queue) {
      const record = mediaRecord(p, undefined, now);
      if (record) out.push(record);
    }
    return out;
  }

  /**
   * Open the items a previous launch had on screen, under their old ids, through the same
   * admission as a character's own call (so the media caps still hold). `contextFor` rebuilds the
   * call's context, or returns undefined when its pack or session is gone; an item whose asset no
   * longer resolves is skipped too. Returns how many were put back.
   */
  async restore(records: MediaRecord[], contextFor: (record: MediaRecord) => Promise<ActionContext | undefined>): Promise<number> {
    let restored = 0;
    for (const record of records) {
      if (this.items.has(record.id) || this.queue.some((q) => q.id === record.id)) continue;
      try {
        const context = await contextFor(record);
        if (!context) {
          this.deps.logger.info(`[media] not restoring ${record.kind} ${record.asset}: its character or session is gone`);
          continue;
        }
        // `locate` checks a home file; a pack asset is otherwise only checked by the dispatcher, and a
        // pack updated since may no longer ship it.
        if (!isFile((await this.locate(context, record.asset)).file)) {
          this.deps.logger.info(`[media] not restoring ${record.kind} ${record.asset}: the file is gone`);
          continue;
        }
        await this.admit({ id: record.id, kind: record.kind, mode: record.mode, asset: record.asset, context, owner: characterRef(context.packId, context.characterId), options: { ...record.options }, queuedAt: new Date().toISOString() });
        restored++;
      } catch (err) {
        this.deps.logger.warn(`[media] could not restore ${record.kind} ${record.asset}: ${String(err)}`);
      }
    }
    return restored;
  }

  items_(): MediaItem[] {
    return [...[...this.items.values()].map((m) => m.item), ...this.queue.map(pendingItem)];
  }

  /** Forget an item and report `media-closed` once; tolerant of ids that were already removed. */
  private remove(id: string, reason: MediaCloseReason): void {
    const managed = this.items.get(id);
    if (!managed) return;
    this.items.delete(id);
    if (managed.timer) clearTimeout(managed.timer);
    for (const off of managed.offs.splice(0)) off();
    this.emitEvent('media-closed', subjectOf(managed), { reason });
    if (managed.item.kind === 'audio') this.playlists.get(managed.owner)?.onClosed(id, reason);
    // A slot of this kind just came free: whatever is waiting for one starts now.
    this.pump(managed.item.kind);
  }

  private emitEvent(name: 'media-clicked' | 'media-started' | 'media-closed', subject: EventSubject, extra: Record<string, Json> = {}): void {
    if (!this.deps.emit) return;
    const { id, asset, packId, kind } = subject;
    try {
      this.deps.emit({ name, data: { mediaId: id, asset, packId, kind, characterRef: subject.owner, ...extra }, at: new Date().toISOString() });
    } catch (err) {
      this.deps.logger.debug(`[media] ${name} listener failed`, err);
    }
  }

  async dispose(): Promise<void> {
    await this.closeAll();
  }
}

/** An `sdk.media` item as session-state.ts keeps it across a restart: the call that opened it, minus the pack root. */
export interface MediaRecord {
  id: string;
  mode: 'show' | 'overlay' | 'audio';
  kind: MediaKind;
  asset: string;
  packId: string;
  characterId: string;
  sessionId: string;
  trigger: ActionTrigger;
  options: Record<string, unknown>;
}

/** A timed item with less than this left is not worth bringing back. */
export const MIN_RESTORED_DURATION_MS = 1000;

/**
 * Pure: the record for one item, or null when it should not come back. A sound that does not loop
 * is a moment, not something on screen, so only looping audio is kept. A timed item (`durationMs`)
 * keeps only the time it had left — `startedAtMs` is when it opened, undefined while queued — and
 * is dropped when that is under a second.
 */
export function mediaRecord(request: Pending, startedAtMs: number | undefined, now: number): MediaRecord | null {
  if (request.mode === 'audio' && request.options.loop !== true) return null;
  const options: Record<string, unknown> = { ...request.options };
  const duration = durationOf(options);
  if (duration !== undefined && startedAtMs !== undefined && Number.isFinite(startedAtMs)) {
    const left = duration - (now - startedAtMs);
    if (left < MIN_RESTORED_DURATION_MS) return null;
    options.durationMs = Math.round(left);
  }
  const { packId, characterId, sessionId, trigger } = request.context;
  return { id: request.id, mode: request.mode, kind: request.kind, asset: request.asset, packId, characterId, sessionId, trigger, options };
}

const RECORD_MODES: ReadonlySet<string> = new Set(['show', 'overlay', 'audio']);

/** Pure: the media records in a stored file, skipping any entry missing what reopening it needs. */
export function parseMediaRecords(raw: unknown): MediaRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: MediaRecord[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const strings = [e.id, e.asset, e.packId, e.characterId, e.sessionId];
    if (!strings.every((v) => typeof v === 'string' && v.length > 0)) continue;
    if (typeof e.mode !== 'string' || !RECORD_MODES.has(e.mode)) continue;
    if (typeof e.kind !== 'string' || !(MEDIA_KINDS as readonly string[]).includes(e.kind)) continue;
    if (!e.trigger || typeof e.trigger !== 'object' || typeof (e.trigger as { kind?: unknown }).kind !== 'string') continue;
    out.push({
      id: e.id as string,
      mode: e.mode as MediaRecord['mode'],
      kind: e.kind as MediaKind,
      asset: e.asset as string,
      packId: e.packId as string,
      characterId: e.characterId as string,
      sessionId: e.sessionId as string,
      trigger: e.trigger as ActionTrigger,
      options: e.options && typeof e.options === 'object' && !Array.isArray(e.options) ? { ...(e.options as Record<string, unknown>) } : {},
    });
  }
  return out;
}

function isFile(absolute: string): boolean {
  try {
    return fs.statSync(absolute).isFile();
  } catch {
    return false;
  }
}

function durationOf(options: { durationMs?: unknown }): number | undefined {
  const v = options.durationMs;
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return undefined;
  return Math.min(Math.round(v), MAX_DURATION_MS);
}

/**
 * An asset argument as the manager takes it. The dispatcher hands over strings (`home:<path>`,
 * `remote:<path>` or a pack path); a server's own call (an older server's `sdk.voice.speak`)
 * may pass the `AssetRef` itself, which becomes the same string here.
 */
function assetArg(a: Json | undefined): string {
  if (a && typeof a === 'object' && !Array.isArray(a) && typeof a.path === 'string') {
    return a.source === 'home' ? homeAsset(a.path) : a.source === 'remote' ? `${REMOTE_ASSET_PREFIX}${a.path}` : a.path;
  }
  return a as string;
}

export class MediaHandler implements CapabilityHandler {
  readonly moduleId = 'media';

  constructor(
    private readonly media: MediaManager,
    private readonly control?: MediaControl,
  ) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const owner = characterRef(context.packId, context.characterId);
    switch (method) {
      case 'showImage':
        return (await this.media.show('image', context, assetArg(args[0]), args[1])) as unknown as Json;
      case 'playVideo':
        return (await this.media.show('video', context, assetArg(args[0]), args[1])) as unknown as Json;
      case 'playAudio':
        return (await this.media.playAudio(context, assetArg(args[0]), args[1])) as unknown as Json;
      case 'overlay':
        return (await this.media.overlay(context, assetArg(args[0]), args[1])) as unknown as Json;
      case 'update':
        await this.media.update(idArg(args[0]), args[1]);
        return;
      case 'close':
        await this.media.close(idArg(args[0]));
        return;
      case 'closeAll':
        await this.media.closeAll(owner);
        return;
      case 'list':
        return this.media.list(owner) as unknown as Json;
      case 'playPlaylist':
        return (await this.media.playPlaylist(context, args[0] as unknown as string[], args[1])) as unknown as Json;
      case 'stopPlaylist': {
        const id = args[0] === undefined || args[0] === null ? undefined : idArg(args[0]);
        return this.media.stopPlaylist(owner, id);
      }
      case 'analyze':
        return (await this.media.analyze(context, args[0] as string)) as unknown as Json;
      case 'control':
        return (await this.controller().control(args[0])) as unknown as Json;
      case 'openUri':
        await this.controller().openUri(args[0]);
        return;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.media.${method}`);
    }
  }

  private controller(): MediaControl {
    if (!this.control) throw new RpError('CAPABILITY_FAILED', 'Media player control is not available in this app');
    return this.control;
  }

  async dispose(): Promise<void> {
    await this.media.dispose();
  }
}

function idArg(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string') return (v as { id: string }).id;
  throw new RpError('INVALID_ARGUMENT', 'Expected a media handle or id string');
}
