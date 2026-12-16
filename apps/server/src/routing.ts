/**
 * Running a multi-device call on a phone: what `device: 'auto'` (or an explicit phone) means for
 * `sdk.media.showImage` / `overlay` (the phone overlay, clamped to its limits) and
 * `sdk.media.playAudio` (the phone's `audio` ability). The desktop side of these calls is the
 * desktop's own handler, reached through the gateway.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { mimeFor, resolveAssetPath } from '@rp/pack';
import type { ActionContext, Json } from '@rp/shared';
import { RpError, parseAssetSource } from '@rp/shared';
import type { ClientGateway } from './gateway.js';

/** The phone overlay's limits (companion `overlay.dart`). */
export const PHONE_OVERLAY_MAX_MS = 5000;
export const PHONE_OVERLAY_DEFAULT_MS = 1500;
export const PHONE_OVERLAY_MAX_OPACITY = 0.8;
export const PHONE_OVERLAY_MAX_TEXT = 200;
/** A flood window (placed, or a video) stays at most this long; five seconds by default. */
export const PHONE_WINDOW_MAX_MS = 60_000;
export const PHONE_WINDOW_DEFAULT_MS = 5000;
/** The phone keeps this many flood windows (`OverlayWindow.MAX_WINDOWS`). */
export const PHONE_FLOOD_MAX_ITEMS = 10;
/** A video call answers once the phone has the clip (a download). */
const PHONE_VIDEO_CALL_TIMEOUT_MS = 120_000;
/** `audio.play` answers once the first track plays, which may need a download. */
const PHONE_AUDIO_CALL_TIMEOUT_MS = 90_000;
const MAX_FADE_MS = 60_000;
const MAX_AUDIO_DURATION_MS = 6 * 60 * 60_000;

export interface AssetFiles {
  packRoot(packId: string): string | undefined;
  homeDir(characterRef: string): string;
}

/**
 * The local file of a remote media item (`remote:<path>` or a remote AssetRef) a recent search
 * returned, set once by the server (its media sources). Remote items without one stay refused.
 */
let remoteFileOf: ((assetPath: string) => string | undefined) | undefined;
export function setRemoteFileResolver(resolve: ((assetPath: string) => string | undefined) | undefined): void {
  remoteFileOf = resolve;
}

function remoteFile(rel: string): { file: string; mime: string } {
  const file = remoteFileOf?.(rel);
  if (!file) throw new RpError('INVALID_ARGUMENT', 'this remote media item cannot be sent to a phone (search its source again, or it is not a local file)', { path: rel, source: 'remote' });
  return { file, mime: mimeFor(file) };
}

/** The `device` option of a call: the first object argument's `device`, if any. */
export function deviceOption(args: Json[]): string | undefined {
  for (const a of args) {
    if (a && typeof a === 'object' && !Array.isArray(a)) {
      const d = (a as Record<string, unknown>).device;
      if (typeof d === 'string' && d.trim()) return d.trim();
    }
  }
  return undefined;
}

/**
 * The arguments for a desktop the server already picked: drops `device` from option objects, since
 * a desktop reads any value but "desktop" as a phone.
 */
export function withoutDevice(args: Json[]): Json[] {
  return args.map((a) => {
    if (!a || typeof a !== 'object' || Array.isArray(a) || !('device' in a)) return a;
    const { device: _device, ...rest } = a as Record<string, Json>;
    return rest;
  });
}

/**
 * The file behind a pack asset path, a `home:<path>` string (what the dispatcher makes of a home
 * `AssetRef`) or an `AssetRef` (`source: 'pack' | 'home'`).
 */
export function assetFile(asset: unknown, context: ActionContext, files: AssetFiles): { file: string; mime: string } {
  let source = 'pack';
  let rel: string | undefined;
  if (typeof asset === 'string') {
    const parsed = parseAssetSource(asset);
    if (parsed.source === 'remote') return remoteFile(parsed.path);
    source = parsed.source;
    rel = parsed.path;
  }  else if (asset && typeof asset === 'object' && typeof (asset as { path?: unknown }).path === 'string') {
    rel = (asset as { path: string }).path;
    source = typeof (asset as { source?: unknown }).source === 'string' ? (asset as { source: string }).source : 'pack';
  }
  if (!rel) throw new RpError('INVALID_ARGUMENT', 'an asset path or AssetRef is required');
  if (source === 'remote') return remoteFile(rel);
  if (source === 'home') {
    const home = files.homeDir(`${context.packId}/${context.characterId}`);
    const file = path.resolve(home, rel);
    if (file !== home && !file.startsWith(home + path.sep)) throw new RpError('INVALID_ARGUMENT', 'the path leaves the character home');
    return { file, mime: mimeFor(rel) };
  }
  const root = files.packRoot(context.packId);
  if (!root) throw new RpError('NOT_FOUND', `pack ${context.packId} is not installed`);
  return { file: resolveAssetPath(root, rel), mime: mimeFor(rel) };
}

function share(gw: ClientGateway, deviceId: string, file: string, mime: string): string {
  return gw.shareFile(deviceId, file, mime).blob;
}

/** Where a phone window goes (companion `overlay.dart`). */
export const PHONE_POSITIONS = ['random', 'center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;

/** `position` / `x` / `y` / `width` of a phone window, checked; undefined when none is given. */
export function phonePlacement(opts: Record<string, unknown>): Record<string, Json> | undefined {
  const out: Record<string, Json> = {};
  if (opts.position !== undefined && opts.position !== null) {
    if (typeof opts.position !== 'string' || !(PHONE_POSITIONS as readonly string[]).includes(opts.position)) {
      throw new RpError('INVALID_ARGUMENT', `position must be one of ${PHONE_POSITIONS.join(', ')} on a phone`);
    }
    out.position = opts.position;
  }
  for (const k of ['x', 'y'] as const) {
    const v = opts[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RpError('INVALID_ARGUMENT', `${k} must be the window's ${k === 'x' ? 'left' : 'top'} edge: 0..1 a fraction of the phone screen, more dp`);
    out[k] = Math.min(v, 10000);
  }
  if (opts.width !== undefined && opts.width !== null) {
    const v = opts.width;
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new RpError('INVALID_ARGUMENT', 'width must be a fraction of the phone screen width (up to 1) or a size in dp');
    out.width = Math.min(Math.max(v, 0.05), 4000);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The phone has the windows of this release (flood windows, videos, PiP): it offers `pip`. */
function phoneHasWindows(gw: ClientGateway, deviceId: string): void {
  if (gw.livePhones('pip').some((p) => p.id === deviceId)) return;
  const overlays = gw.livePhones('overlay').some((p) => p.id === deviceId);
  throw new RpError(
    'CAPABILITY_FAILED',
    overlays ? 'the phone app is too old for overlay windows, videos and picture in picture: update it' : 'overlays are switched off on the phone (or "Display over other apps" is not allowed)',
    { reason: overlays ? 'update-app' : 'ability-off', ability: 'overlay' } as never,
  );
}

/**
 * `media.showImage` / `media.overlay` / `media.playVideo` on a phone: a window above other apps.
 * Without a placement a picture or text fills the screen for ≤5 s (the flash); with one
 * (`position`, `x`/`y`, `width`), or a video (muted), it is one window of a flood: up to a minute,
 * several at once (the oldest close past ten), click-through (opacity ≤0.8) unless `tapToClose`.
 * Returns a media handle with `device` and `clamped`; close it with `media.close` like any other.
 */
export async function phoneOverlay(gw: ClientGateway, deviceId: string, method: 'showImage' | 'overlay' | 'playVideo', args: Json[], context: ActionContext, files: AssetFiles): Promise<Json> {
  const opts = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
  const clamped: string[] = [];
  const video = method === 'playVideo';
  const placement = phonePlacement(opts);
  const tapToClose = opts.tapToClose === true;
  const windowed = video || placement !== undefined;
  if (windowed || tapToClose) phoneHasWindows(gw, deviceId);
  const maxMs = windowed ? PHONE_WINDOW_MAX_MS : PHONE_OVERLAY_MAX_MS;
  const wanted = typeof opts.durationMs === 'number' && Number.isFinite(opts.durationMs) && opts.durationMs > 0 ? opts.durationMs : undefined;
  // A clip without a time plays to its end (or a minute, looping).
  const durationMs = Math.min(Math.round(wanted ?? (video ? PHONE_WINDOW_MAX_MS : windowed ? PHONE_WINDOW_DEFAULT_MS : PHONE_OVERLAY_DEFAULT_MS)), maxMs);
  if (wanted === undefined && method === 'overlay') clamped.push('durationMs');
  else if (wanted !== undefined && wanted > maxMs) clamped.push('durationMs');
  const maxOpacity = tapToClose ? 1 : PHONE_OVERLAY_MAX_OPACITY;
  const wantedOpacity = typeof opts.opacity === 'number' && Number.isFinite(opts.opacity) ? opts.opacity : undefined;
  const opacity = Math.max(0.05, Math.min(wantedOpacity ?? PHONE_OVERLAY_MAX_OPACITY, maxOpacity));
  if (wantedOpacity !== undefined && wantedOpacity > maxOpacity) clamped.push('opacity');

  const windowId = randomUUID();
  const characterRef = `${context.packId}/${context.characterId}`;
  const call: Record<string, unknown> = { id: windowId, durationMs, opacity, characterRef };
  if (placement) call.placement = placement;
  if (tapToClose) call.tapToClose = true;
  if (video) {
    call.video = true;
    call.loop = opts.loop === true;
  }
  const asset = args[0];
  const text = asset && typeof asset === 'object' && typeof (asset as { text?: unknown }).text === 'string' ? (asset as { text: string }).text : undefined;
  if (text !== undefined) {
    if (video || placement) throw new RpError('INVALID_ARGUMENT', 'text on a phone fills the screen: no placement, no video');
    if (text.length > PHONE_OVERLAY_MAX_TEXT) clamped.push('text');
    call.text = text.slice(0, PHONE_OVERLAY_MAX_TEXT);
  } else {
    const { file, mime } = assetFile(asset, context, files);
    if (video ? !mime.startsWith('video/') : !mime.startsWith('image/')) {
      throw new RpError('INVALID_ARGUMENT', video ? 'playVideo on a phone needs a video' : 'a phone overlay shows images or text (use playVideo for a clip)', { reason: 'unsupported-on-device', device: deviceId } as never);
    }
    call.blob = share(gw, deviceId, file, mime);
  }
  const value = (await gw.call(deviceId, 'overlay', 'show', call, video ? PHONE_VIDEO_CALL_TIMEOUT_MS : 60_000)) as {
    id?: string;
    durationMs?: number;
    clamped?: boolean;
    opacity?: number;
    evicted?: unknown;
  } | null;
  if (value?.clamped && !clamped.includes('durationMs')) clamped.push('durationMs');
  const kind = video ? 'video' : 'image';
  const name = text !== undefined ? '' : assetName(asset);
  const mediaId = `phone-overlay:${deviceId}:${windowId}`;
  gw.rememberPhoneMedia(deviceId, windowId, { mediaId, asset: name, packId: context.packId, kind });
  const evicted = Array.isArray(value?.evicted) ? value.evicted.filter((e): e is string => typeof e === 'string').map((e) => `phone-overlay:${deviceId}:${e}`) : [];
  return {
    id: mediaId,
    kind,
    asset: name,
    state: 'open',
    device: deviceId,
    durationMs: typeof value?.durationMs === 'number' ? value.durationMs : durationMs,
    opacity: typeof value?.opacity === 'number' ? value.opacity : opacity,
    clamped: clamped.length > 0,
    ...(clamped.length > 0 ? { clampedFields: clamped } : {}),
    ...(evicted.length > 0 ? { evicted } : {}),
  };
}

/**
 * `sdk.phone.pip(asset, { muted?, loop?, position?, x?, y?, width? })`: a clip in a small window
 * over other apps that the user can drag and close (✕); one at a time. Muted by default; with sound
 * the phone's audio rules apply. Close it with `media.close(handle)`.
 */
export async function phonePip(gw: ClientGateway, deviceId: string, args: Json[], context: ActionContext, files: AssetFiles): Promise<Json> {
  const opts = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
  phoneHasWindows(gw, deviceId);
  const { file, mime } = assetFile(args[0], context, files);
  if (!mime.startsWith('video/')) throw new RpError('INVALID_ARGUMENT', 'pip plays a video', { reason: 'unsupported-on-device', device: deviceId } as never);
  for (const k of ['muted', 'loop'] as const) {
    if (opts[k] !== undefined && opts[k] !== null && typeof opts[k] !== 'boolean') throw new RpError('INVALID_ARGUMENT', `${k} must be true or false`);
  }
  const placement = phonePlacement(opts);
  const id = randomUUID();
  const muted = opts.muted !== false;
  const call: Record<string, unknown> = { id, blob: share(gw, deviceId, file, mime), muted, loop: opts.loop !== false, characterRef: `${context.packId}/${context.characterId}` };
  if (placement) call.placement = placement;
  await gw.call(deviceId, 'pip', 'show', call, PHONE_VIDEO_CALL_TIMEOUT_MS);
  const mediaId = `phone-pip:${deviceId}:${id}`;
  const name = assetName(args[0]);
  gw.rememberPhoneMedia(deviceId, id, { mediaId, asset: name, packId: context.packId, kind: 'video' });
  return { id: mediaId, kind: 'video', asset: name, state: 'open', device: deviceId, muted };
}

/**
 * `sdk.phone.flood({ items, durationMs?, opacity?, tapToClose? })`: several windows at once on
 * the phone, each a picture or a muted clip (by its file type) with its own placement; the
 * shared options are each item's defaults. Returns `{ items: handles }`, in order; an item that
 * fails is left out and listed in `failed`.
 */
export async function phoneFlood(gw: ClientGateway, deviceId: string, args: Json[], context: ActionContext, files: AssetFiles): Promise<Json> {
  const opts = (args[0] && typeof args[0] === 'object' && !Array.isArray(args[0]) ? args[0] : {}) as Record<string, Json>;
  const items = opts.items;
  if (!Array.isArray(items) || items.length === 0) throw new RpError('INVALID_ARGUMENT', 'items must be a non-empty list of { asset, position?, x?, y?, width?, durationMs?, opacity?, tapToClose? }');
  if (items.length > PHONE_FLOOD_MAX_ITEMS) throw new RpError('INVALID_ARGUMENT', `at most ${PHONE_FLOOD_MAX_ITEMS} items (the phone keeps ${PHONE_FLOOD_MAX_ITEMS} windows)`);
  phoneHasWindows(gw, deviceId);
  const shared: Record<string, Json> = {};
  for (const k of ['durationMs', 'opacity', 'tapToClose', 'loop'] as const) if (opts[k] !== undefined) shared[k] = opts[k]!;
  const parsed = items.map((item, i) => {
    const it = item && typeof item === 'object' && !Array.isArray(item) ? (item as Record<string, Json>) : typeof item === 'string' ? { asset: item } : undefined;
    if (!it || it.asset === undefined || it.asset === null) throw new RpError('INVALID_ARGUMENT', `items[${i}] needs an asset`);
    const { asset, ...rest } = it;
    const options: Record<string, Json> = { ...shared, ...rest };
    // A flood window is placed: a random spot unless the item says where.
    if (options.position === undefined && options.x === undefined && options.y === undefined) options.position = 'random';
    phonePlacement(options);
    return { asset: asset as Json, options };
  });
  const shown: Json[] = [];
  const failed: Json[] = [];
  for (const [i, { asset, options }] of parsed.entries()) {
    const video = mimeFor(assetName(asset).replace(/^home:/, '')).startsWith('video/');
    try {
      shown.push(await phoneOverlay(gw, deviceId, video ? 'playVideo' : 'showImage', [asset, options], context, files));
    } catch (err) {
      if (shown.length === 0 && i === parsed.length - 1) throw err;
      failed.push({ index: i, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (shown.length === 0 && failed.length > 0) throw new RpError('CAPABILITY_FAILED', `no item could be shown: ${(failed[0] as { error: string }).error}`);
  return { items: shown, device: deviceId, ...(failed.length > 0 ? { failed } : {}) };
}

/** `media.closeAll` on the phones: the character's windows and PiP (best effort). */
export async function closeAllPhoneMedia(gw: ClientGateway, context: ActionContext): Promise<void> {
  const characterRef = `${context.packId}/${context.characterId}`;
  await Promise.all(
    gw.livePhones('overlay').map(async (p) => {
      try {
        await gw.call(p.id, 'overlay', 'hide', { characterRef });
      } catch {
        /* gone already */
      }
    }),
  );
}

/** `media.playAudio` on a phone (`audio.play`): one file, with the phone's rules (headphones, volume cap). */
export async function phoneAudio(gw: ClientGateway, deviceId: string, args: Json[], context: ActionContext, files: AssetFiles): Promise<Json> {
  const opts = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
  const { file, mime } = assetFile(args[0], context, files);
  const data = await fs.promises.readFile(file).catch(() => undefined);
  if (!data) throw new RpError('NOT_FOUND', `${path.basename(file)} is not a file`);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const ms = (v: unknown, max: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), max) : undefined);
  const playId = randomUUID();
  const call: Record<string, unknown> = {
    playId,
    characterRef: `${context.packId}/${context.characterId}`,
    track: { blob: share(gw, deviceId, file, mime), sha256, size: data.length, mime },
  };
  if (typeof opts.volume === 'number' && Number.isFinite(opts.volume)) call.volume = Math.min(1, Math.max(0, opts.volume));
  if (opts.loop !== undefined) call.loop = Boolean(opts.loop);
  const fadeIn = ms(opts.fadeInMs, MAX_FADE_MS);
  const fadeOut = ms(opts.fadeOutMs, MAX_FADE_MS);
  const duration = ms(opts.durationMs, MAX_AUDIO_DURATION_MS);
  if (fadeIn !== undefined) call.fadeInMs = fadeIn;
  if (fadeOut !== undefined) call.fadeOutMs = fadeOut;
  if (duration !== undefined) call.durationMs = duration;
  const value = (await gw.call(deviceId, 'audio', 'play', call, PHONE_AUDIO_CALL_TIMEOUT_MS)) as { volume?: unknown; route?: unknown } | null;
  return {
    id: `phone-audio:${deviceId}:${playId}`,
    kind: 'audio',
    asset: assetName(args[0]),
    state: 'open',
    device: deviceId,
    ...(typeof value?.volume === 'number' ? { volume: value.volume } : {}),
    ...(typeof value?.route === 'string' ? { route: value.route } : {}),
  };
}

/** The asset as a handle names it. */
function assetName(a: unknown): string {
  if (typeof a === 'string') return a;
  if (a && typeof a === 'object' && typeof (a as { path?: unknown }).path === 'string') return (a as { path: string }).path;
  return '';
}

/** `media.close` of a handle that lives on a phone (`phone-overlay:` / `phone-pip:` / `phone-audio:`); false when it is not one. */
export async function closePhoneMedia(gw: ClientGateway, handle: unknown): Promise<boolean> {
  const id = typeof handle === 'string' ? handle : handle && typeof handle === 'object' && typeof (handle as { id?: unknown }).id === 'string' ? (handle as { id: string }).id : '';
  const m = /^phone-(overlay|pip|audio):([^:]+):(.+)$/.exec(id);
  if (!m) return false;
  const [, kind, deviceId, playId] = m;
  try {
    if (kind === 'overlay' || kind === 'pip') await gw.call(deviceId!, kind, 'hide', { id: playId });
    else await gw.call(deviceId!, 'audio', 'stop', { playId });
  } catch {
    /* gone already */
  }
  return true;
}
