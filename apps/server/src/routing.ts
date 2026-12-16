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
/** `audio.play` answers once the first track plays, which may need a download. */
const PHONE_AUDIO_CALL_TIMEOUT_MS = 90_000;
const MAX_FADE_MS = 60_000;
const MAX_AUDIO_DURATION_MS = 6 * 60 * 60_000;

export interface AssetFiles {
  packRoot(packId: string): string | undefined;
  homeDir(characterRef: string): string;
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
    if (parsed.source === 'remote') throw new RpError('INVALID_ARGUMENT', 'a remote media item cannot be sent to a phone');
    source = parsed.source;
    rel = parsed.path;
  }  else if (asset && typeof asset === 'object' && typeof (asset as { path?: unknown }).path === 'string') {
    rel = (asset as { path: string }).path;
    source = typeof (asset as { source?: unknown }).source === 'string' ? (asset as { source: string }).source : 'pack';
  }
  if (!rel) throw new RpError('INVALID_ARGUMENT', 'an asset path or AssetRef is required');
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
  return gw.shareBlob(deviceId, async () => {
    const buf = await fs.promises.readFile(file).catch(() => undefined);
    return buf ? { data: new Uint8Array(buf), mime } : undefined;
  }).blob;
}

/**
 * `media.showImage` / `media.overlay` on a phone: the phone overlay, clamped (≤5 s, opacity ≤0.8,
 * text ≤200 characters). Returns a media handle with `device` and `clamped`; close it with
 * `media.close` like any other.
 */
export async function phoneOverlay(gw: ClientGateway, deviceId: string, method: 'showImage' | 'overlay', args: Json[], context: ActionContext, files: AssetFiles): Promise<Json> {
  const opts = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
  const clamped: string[] = [];
  const wanted = typeof opts.durationMs === 'number' && Number.isFinite(opts.durationMs) && opts.durationMs > 0 ? opts.durationMs : undefined;
  const durationMs = Math.min(Math.round(wanted ?? PHONE_OVERLAY_DEFAULT_MS), PHONE_OVERLAY_MAX_MS);
  if (wanted === undefined && method === 'overlay') clamped.push('durationMs');
  else if (wanted !== undefined && wanted > PHONE_OVERLAY_MAX_MS) clamped.push('durationMs');
  const wantedOpacity = typeof opts.opacity === 'number' && Number.isFinite(opts.opacity) ? opts.opacity : undefined;
  const opacity = Math.max(0.05, Math.min(wantedOpacity ?? PHONE_OVERLAY_MAX_OPACITY, PHONE_OVERLAY_MAX_OPACITY));
  if (wantedOpacity !== undefined && wantedOpacity > PHONE_OVERLAY_MAX_OPACITY) clamped.push('opacity');

  const call: Record<string, unknown> = { durationMs, opacity, characterRef: `${context.packId}/${context.characterId}` };
  const asset = args[0];
  const text = asset && typeof asset === 'object' && typeof (asset as { text?: unknown }).text === 'string' ? (asset as { text: string }).text : undefined;
  if (text !== undefined) {
    if (text.length > PHONE_OVERLAY_MAX_TEXT) clamped.push('text');
    call.text = text.slice(0, PHONE_OVERLAY_MAX_TEXT);
  } else {
    const { file, mime } = assetFile(asset, context, files);
    if (!mime.startsWith('image/')) throw new RpError('INVALID_ARGUMENT', 'a phone overlay shows images or text only', { reason: 'unsupported-on-device', device: deviceId } as never);
    call.blob = share(gw, deviceId, file, mime);
  }
  const value = (await gw.call(deviceId, 'overlay', 'show', call, 60_000)) as { durationMs?: number; clamped?: boolean; opacity?: number } | null;
  if (value?.clamped && !clamped.includes('durationMs')) clamped.push('durationMs');
  return {
    id: `phone-overlay:${deviceId}:${randomUUID()}`,
    kind: 'image',
    asset: text !== undefined ? '' : assetName(asset),
    state: 'open',
    device: deviceId,
    durationMs: typeof value?.durationMs === 'number' ? value.durationMs : durationMs,
    opacity: typeof value?.opacity === 'number' ? value.opacity : opacity,
    clamped: clamped.length > 0,
    ...(clamped.length > 0 ? { clampedFields: clamped } : {}),
  };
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

/** `media.close` of a handle that lives on a phone (`phone-overlay:` / `phone-audio:`); false when it is not one. */
export async function closePhoneMedia(gw: ClientGateway, handle: unknown): Promise<boolean> {
  const id = typeof handle === 'string' ? handle : handle && typeof handle === 'object' && typeof (handle as { id?: unknown }).id === 'string' ? (handle as { id: string }).id : '';
  const m = /^phone-(overlay|audio):([^:]+):(.+)$/.exec(id);
  if (!m) return false;
  const [, kind, deviceId, playId] = m;
  try {
    if (kind === 'overlay') await gw.call(deviceId!, 'overlay', 'hide', {});
    else await gw.call(deviceId!, 'audio', 'stop', { playId });
  } catch {
    /* gone already */
  }
  return true;
}
