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
import { CONTROL_SETTLE_MS, checkMediaUri, parseControlRequest, type MediaControlRequest } from '@rp/core';
import { commandFailed } from '../commands.js';

/** The checks are shared with the server (`@rp/core`, `host/media-control.ts`). */
export {
  MEDIA_CONTROL_ACTIONS,
  MEDIA_URI_SCHEMES,
  MEDIA_URI_HOSTS,
  MAX_MEDIA_URI_LENGTH,
  CONTROL_SETTLE_MS,
  parseControlRequest,
  isAllowedMediaUri,
  checkMediaUri,
} from '@rp/core';
export type { MediaControlAction, MediaControlRequest } from '@rp/core';

/** The `{action}` / `{value}` placeholders for the template: playerctl's verbs. */
export function controlVars(req: MediaControlRequest): { action: string; value: string } {
  const action = req.action === 'toggle' ? 'play-pause' : req.action;
  const value = req.action === 'volume' && req.value !== undefined ? String(Math.round(req.value * 100) / 100) : '';
  return { action, value };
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
