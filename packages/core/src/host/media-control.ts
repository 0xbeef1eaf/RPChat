/**
 * `sdk.media.control` and `sdk.media.openUri` (shared by the desktop and the server): checking a
 * player command and a media link. The desktop runs them with its own player (`playerctl`); the
 * server sends them to a phone's `media-control` ability. `openUri` is not a general URL opener:
 * everything outside `isAllowedMediaUri` is refused on every device.
 */
import type { Json, NowPlaying } from '@rp/shared';
import { RpError } from '@rp/shared';

export const MEDIA_CONTROL_ACTIONS = ['play', 'pause', 'toggle', 'next', 'previous', 'volume'] as const;
export type MediaControlAction = (typeof MEDIA_CONTROL_ACTIONS)[number];

export interface MediaControlRequest {
  action: MediaControlAction;
  /** Volume 0..1, only for `volume`. */
  value?: number;
}

/** Validate the argument of `sdk.media.control`. Throws INVALID_ARGUMENT naming what is wrong. */
export function parseControlRequest(raw: unknown): MediaControlRequest {
  const obj = typeof raw === 'string' ? { action: raw } : raw;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new RpError('INVALID_ARGUMENT', 'sdk.media.control expects { action, value? }');
  }
  const { action, value } = obj as { action?: unknown; value?: unknown };
  if (typeof action !== 'string' || !(MEDIA_CONTROL_ACTIONS as readonly string[]).includes(action)) {
    throw new RpError('INVALID_ARGUMENT', `action must be one of ${MEDIA_CONTROL_ACTIONS.join(', ')}`);
  }
  if (action === 'volume') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new RpError('INVALID_ARGUMENT', 'volume needs a value between 0 and 1');
    }
    return { action, value };
  }
  if (value !== undefined && value !== null) throw new RpError('INVALID_ARGUMENT', `${action} takes no value`);
  return { action: action as MediaControlAction };
}

/** URI schemes `openUri` passes on as they are. */
export const MEDIA_URI_SCHEMES: readonly string[] = ['spotify:'];
/** Hosts of music services whose https links `openUri` opens (a subdomain of a `*.` entry counts). */
export const MEDIA_URI_HOSTS: readonly string[] = [
  'open.spotify.com',
  'music.apple.com',
  'music.youtube.com',
  'soundcloud.com',
  'on.soundcloud.com',
  'tidal.com',
  'listen.tidal.com',
  'deezer.com',
  'www.deezer.com',
  'music.amazon.com',
  'bandcamp.com',
  '*.bandcamp.com',
];
export const MAX_MEDIA_URI_LENGTH = 2048;

const SPOTIFY_URI = /^spotify:[A-Za-z0-9:._-]+$/;

function hostAllowed(host: string): boolean {
  const h = host.toLowerCase();
  return MEDIA_URI_HOSTS.some((entry) => (entry.startsWith('*.') ? h.endsWith(entry.slice(1)) && h.length > entry.length - 1 : h === entry));
}

/** `true` for a `spotify:` URI or an https link (no credentials, no port) to a known music service. */
export function isAllowedMediaUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > MAX_MEDIA_URI_LENGTH) return false;
  if (/[\s\u0000-\u001f\u007f]/.test(uri)) return false;
  const lower = uri.toLowerCase();
  if (MEDIA_URI_SCHEMES.some((scheme) => lower.startsWith(scheme))) return SPOTIFY_URI.test(uri);
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  return hostAllowed(url.hostname);
}

/** The URI to open, or INVALID_ARGUMENT saying what `openUri` accepts. */
export function checkMediaUri(uri: unknown): string {
  if (!isAllowedMediaUri(uri)) {
    throw new RpError(
      'INVALID_ARGUMENT',
      `sdk.media.openUri only opens media links: a spotify: URI or an https link to ${MEDIA_URI_HOSTS.filter((h) => !h.startsWith('*.')).join(', ')} or a bandcamp page`,
    );
  }
  return uri;
}

/** How long a player gets to switch tracks before `control` reads back what plays. */
export const CONTROL_SETTLE_MS = 300;

/** A phone's (or any client's) answer as a `NowPlaying`, bounded; null when it names nothing. */
export function cleanNowPlaying(raw: unknown): NowPlaying | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, Json>;
  const s = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
  const title = s(r['title'], 500);
  if (!title) return null;
  const status = r['status'] === 'playing' || r['status'] === 'paused' || r['status'] === 'stopped' ? r['status'] : 'playing';
  const out: NowPlaying = { title, status };
  const artist = s(r['artist'], 500);
  const album = s(r['album'], 500);
  const app = s(r['app'], 200);
  if (artist) out.artist = artist;
  if (album) out.album = album;
  if (app) out.app = app;
  for (const k of ['positionMs', 'durationMs'] as const) {
    const v = r[k];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) out[k] = Math.round(v);
  }
  return out;
}
