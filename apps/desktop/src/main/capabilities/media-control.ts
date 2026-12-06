/**
 * `sdk.media.control` and `sdk.media.openUri`: the user's own media player, not the app's.
 *
 * `control` runs the user's `mediaControl` command template (Settings → Commands → Media control;
 * `playerctl {action} {value}` by default, MPRIS on Linux) and then reads back what is playing
 * through the `nowPlaying` template, so a character sees the song it skipped to. `openUri` hands a
 * media link (a `spotify:` URI, a link to a known music service) to the system's opener. It is not a
 * general URL opener: everything outside `isAllowedMediaUri` is refused.
 *
 * Everything but `MediaControl` itself is pure.
 */
import type { NowPlaying } from '@rp/shared';
import { RpError } from '@rp/shared';
import { commandFailed } from '../commands.js';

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

/** The `{action}` / `{value}` placeholders for the template: playerctl's verbs. */
export function controlVars(req: MediaControlRequest): { action: string; value: string } {
  const action = req.action === 'toggle' ? 'play-pause' : req.action;
  const value = req.action === 'volume' && req.value !== undefined ? String(Math.round(req.value * 100) / 100) : '';
  return { action, value };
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

export interface MediaControlDeps {
  commands: {
    run(name: 'mediaControl', vars: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }>;
    resolve(name: 'mediaControl'): Promise<{ command: string }>;
  };
  /** What is playing now (the `nowPlaying` template), null when unknown. */
  nowPlaying(): Promise<NowPlaying | null>;
  /** Hand a URI to the system opener (Electron's `shell.openExternal`). */
  openExternal(uri: string): Promise<void>;
  /** Injectable for tests; the pause before reading back what plays. */
  sleep?: (ms: number) => Promise<void>;
}

/** How long a player gets to switch tracks before `control` reads back what plays. */
export const CONTROL_SETTLE_MS = 300;

export class MediaControl {
  constructor(private readonly deps: MediaControlDeps) {}

  async control(raw: unknown): Promise<NowPlaying | null> {
    const req = parseControlRequest(raw);
    const result = await this.deps.commands.run('mediaControl', controlVars(req));
    if (result.code !== 0) {
      // playerctl says "No players found" with exit 1: that is a fact, not a broken command.
      const out = `${result.stderr}\n${result.stdout}`;
      if (/no players? found/i.test(out)) throw new RpError('NOT_FOUND', 'No media player is running');
      throw commandFailed('mediaControl', await this.deps.commands.resolve('mediaControl'), result);
    }
    await (this.deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(CONTROL_SETTLE_MS);
    try {
      return await this.deps.nowPlaying();
    } catch {
      return null;
    }
  }

  async openUri(raw: unknown): Promise<void> {
    const uri = checkMediaUri(raw);
    try {
      await this.deps.openExternal(uri);
    } catch (err) {
      throw new RpError('CAPABILITY_FAILED', `Could not open ${uri}: ${(err as Error).message}`, { uri }, { cause: err });
    }
  }
}
