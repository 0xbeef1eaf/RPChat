/**
 * `sdk.media.playPlaylist`: pack audio played one track after another, as ordinary `sdk.media`
 * audio items (so the user's caps and `closeAll` apply to each track).
 *
 * A `Playlist` only decides what plays next; `MediaManager` starts and stops the tracks and tells it
 * when one goes away. A track that ends (or fails) moves the list on; one closed any other way
 * (`sdk.media.close`, `closeAll`, the app) stops the whole list. With `crossfadeMs` the next track
 * starts that long before the current one ends, fading in while the old one fades out; that needs
 * the track's length, which comes from its headers (`audio-duration.ts`). A track whose length is
 * unknown, or that is too short to fade, hands over at its end instead.
 *
 * Every track that starts raises `media-track` `{ playlistId, index, asset, mediaId, count }`; the
 * list ending raises `media-playlist-ended` `{ playlistId, reason: 'ended' | 'stopped' | 'error' }`.
 */
import { RpError } from '@rp/shared';
import type { Json } from '@rp/shared';

export const MAX_CROSSFADE_MS = 12_000;

export interface PlaylistOptions {
  crossfadeMs: number;
  loop: boolean;
  volume?: number;
}

/** Validate the options of `playPlaylist` (the asset list itself is normalised by the dispatcher). */
export function parsePlaylistOptions(raw: unknown): PlaylistOptions {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new RpError('INVALID_ARGUMENT', 'playPlaylist options must be an object { crossfadeMs?, loop?, volume? }');
  }
  const o = (raw ?? {}) as { crossfadeMs?: unknown; loop?: unknown; volume?: unknown };
  const out: PlaylistOptions = { crossfadeMs: 0, loop: false };
  if (o.crossfadeMs !== undefined) {
    if (typeof o.crossfadeMs !== 'number' || !Number.isFinite(o.crossfadeMs) || o.crossfadeMs < 0 || o.crossfadeMs > MAX_CROSSFADE_MS) {
      throw new RpError('INVALID_ARGUMENT', `crossfadeMs must be a number from 0 to ${MAX_CROSSFADE_MS}`);
    }
    out.crossfadeMs = Math.round(o.crossfadeMs);
  }
  if (o.loop !== undefined) {
    if (typeof o.loop !== 'boolean') throw new RpError('INVALID_ARGUMENT', 'loop must be true or false');
    out.loop = o.loop;
  }
  if (o.volume !== undefined) {
    if (typeof o.volume !== 'number' || !Number.isFinite(o.volume) || o.volume < 0 || o.volume > 1) {
      throw new RpError('INVALID_ARGUMENT', 'volume must be a number from 0 to 1');
    }
    out.volume = o.volume;
  }
  return out;
}

/** Pure: the track after `index`, or null when the list is done. */
export function nextIndex(index: number, count: number, loop: boolean): number | null {
  if (count <= 0) return null;
  if (index + 1 < count) return index + 1;
  return loop ? 0 : null;
}

/**
 * Pure: how long after a track starts the next one should, when it crossfades; null to hand over at
 * the end. A track needs room for a fade in and a fade out, so one shorter than twice the fade does not.
 */
export function crossfadeStartMs(durationMs: number | null, crossfadeMs: number): number | null {
  if (crossfadeMs <= 0 || durationMs === null || !Number.isFinite(durationMs)) return null;
  if (durationMs < crossfadeMs * 2) return null;
  return durationMs - crossfadeMs;
}

/** What a track asks the audio page for. */
export interface TrackStart {
  volume?: number;
  /** Ramp up from silence over this long. */
  fadeInMs?: number;
  /** Ramp down to silence over the last this-long of the track. */
  fadeOutMs?: number;
}

export interface PlaylistDeps {
  /** Start a track; resolves with its media id. */
  start(asset: string, track: TrackStart): Promise<string>;
  /** Stop a track (no error when it is already gone). */
  stop(mediaId: string): Promise<void>;
  /** The track's length in ms, null when unknown. */
  durationMs(asset: string): Promise<number | null>;
  emit(name: 'media-track' | 'media-playlist-ended', data: Record<string, Json>): void;
  /** Called once when the list is over, whatever the reason. */
  onFinished(id: string): void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type PlaylistEndReason = 'ended' | 'stopped' | 'error';

export class Playlist {
  private index = -1;
  private current: string | undefined;
  /** Tracks started and not yet closed: the current one and any still fading out. */
  private readonly live = new Set<string>();
  private timer: unknown;
  private finished = false;
  /** Failures since the last track that played to its end; a whole lap of them stops the list. */
  private failures = 0;
  /** The next track starts with a fade in (the previous one is fading out under it). */
  private fadeInNext = false;
  /** Bumped on every hand-over, so a slow start that lost a race does not take over. */
  private generation = 0;

  constructor(
    readonly id: string,
    readonly owner: string,
    readonly assets: readonly string[],
    readonly options: PlaylistOptions,
    private readonly deps: PlaylistDeps,
  ) {}

  get playing(): { index: number; mediaId: string | undefined } {
    return { index: this.index, mediaId: this.current };
  }

  get done(): boolean {
    return this.finished;
  }

  /** Start the first track. Rejects only when it cannot start, and the list is then over. */
  async begin(): Promise<void> {
    await this.play(0, true);
  }

  /** A media item went away; `MediaManager` reports every close, ours or not. */
  onClosed(mediaId: string, reason: string): void {
    if (!this.live.delete(mediaId) || this.finished || mediaId !== this.current) return;
    if (reason === 'ended') {
      this.failures = 0;
      this.advance(false);
    } else if (reason === 'error') {
      this.failures += 1;
      if (this.failures >= this.assets.length) this.finish('error');
      else this.advance(false);
    } else {
      this.finish('stopped');
    }
  }

  /** Stop every track of the list and end it. */
  async stop(): Promise<void> {
    if (this.finished) return;
    const ids = [...this.live];
    this.finish('stopped');
    for (const id of ids) await this.deps.stop(id).catch(() => undefined);
  }

  private advance(crossfade: boolean): void {
    this.clearTimer();
    const next = nextIndex(this.index, this.assets.length, this.options.loop);
    if (next === null) {
      if (!crossfade) this.finish('ended');
      // On a crossfade timer at the last track nothing follows: let it play out, and end on its close.
      return;
    }
    this.fadeInNext = crossfade;
    void this.play(next, false);
  }

  private async play(index: number, first: boolean): Promise<void> {
    if (this.finished) return;
    const generation = ++this.generation;
    this.index = index;
    const asset = this.assets[index] as string;
    const { crossfadeMs, volume } = this.options;
    const duration = crossfadeMs > 0 ? await this.deps.durationMs(asset).catch(() => null) : null;
    if (this.finished || generation !== this.generation) return;
    const handOver = nextIndex(index, this.assets.length, this.options.loop) === null ? null : crossfadeStartMs(duration, crossfadeMs);
    const track: TrackStart = {};
    if (volume !== undefined) track.volume = volume;
    if (this.fadeInNext && crossfadeMs > 0) track.fadeInMs = crossfadeMs;
    if (handOver !== null) track.fadeOutMs = crossfadeMs;
    this.fadeInNext = false;
    let mediaId: string;
    try {
      mediaId = await this.deps.start(asset, track);
    } catch (err) {
      if (first) {
        this.finish('error');
        throw err;
      }
      this.failures += 1;
      if (this.failures >= this.assets.length) this.finish('error');
      else if (!this.finished && generation === this.generation) this.advance(false);
      return;
    }
    if (this.finished || generation !== this.generation) {
      await this.deps.stop(mediaId).catch(() => undefined);
      return;
    }
    this.current = mediaId;
    this.live.add(mediaId);
    this.deps.emit('media-track', { playlistId: this.id, index, asset, mediaId, count: this.assets.length });
    if (handOver !== null) this.timer = (this.deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => this.advance(true), handOver);
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    (this.deps.clearTimer ?? ((h) => clearTimeout(h as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  private finish(reason: PlaylistEndReason): void {
    if (this.finished) return;
    this.finished = true;
    this.clearTimer();
    this.deps.emit('media-playlist-ended', { playlistId: this.id, reason });
    this.deps.onFinished(this.id);
  }
}
