/**
 * Audio on a paired phone (docs/spec/companion.md §6.1): `sdk.media.playAudio`/`playPlaylist` and
 * `sdk.voice.speak` with `{ device: "phone" }`.
 *
 * - The desktop never sends a path. Each file is offered to that one phone for a while
 *   (`gateway.offerBlob`), and the call carries the blob id with the file's SHA-256 and size. The
 *   phone keeps files by hash, so a file it already has is not fetched again.
 * - The phone plays it with the `audio` ability (`audio.play`, `audio.playlist`, `audio.stop`),
 *   under its own rules: headphones only unless the user allows the speaker, silent mode, a volume
 *   cap, never while driving. A refusal comes back as the call's error.
 * - The phone reports track changes and the end as the reliable events `audio-track`
 *   `{ playId, index }` and `audio-ended` `{ playId, reason }`, which reach the listener given to
 *   `play`. An event for a play this desktop no longer knows (stopped, or before a restart) is
 *   dropped.
 */
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RpError } from '@rp/shared';
import type { AudioEndReason } from '@rp/companion-protocol';
import type { PhoneEvent } from './gateway.js';

/** How long the phone has to fetch the file of one sound, and of every track in a playlist. */
export const PLAY_OFFER_TTL_MS = 10 * 60_000;
export const PLAYLIST_OFFER_TTL_MS = 3 * 60 * 60_000;
/** `audio.play` and `audio.playlist` answer once the first track plays, which may need a download. */
export const PHONE_AUDIO_CALL_TIMEOUT_MS = 90_000;
/** Most tracks in one playlist (the same as `sdk.media.playPlaylist`). */
export const MAX_PHONE_TRACKS = 200;

export type { AudioEndReason };

/** The part of `CompanionGateway` this needs. */
export interface PhoneAudioGateway {
  resolveDevice(device: string): { id: string; name: string } | undefined;
  call(device: string, ability: string, method: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  offerBlob(file: string, mime: string | undefined, ttlMs: number, device?: string): string;
  withdrawBlob(id: string): boolean;
  onPhoneEvent(listener: (event: PhoneEvent) => void): () => void;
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

export interface PhoneAudioDeps {
  /** The gateway, once there is one. */
  gateway(): PhoneAudioGateway | undefined;
  logger: { warn(message: string, ...rest: unknown[]): void; debug(message: string, ...rest: unknown[]): void };
  /** SHA-256 (hex) and size of a file; injectable for tests. */
  hash?: (file: string) => Promise<{ sha256: string; size: number }>;
}

interface Play {
  device: string;
  deviceId: string;
  blobs: string[];
  listener: PhonePlayListener;
}

const AUDIO_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
};

/** The MIME type the phone gets for an audio file, from its extension. */
export function audioMime(file: string): string | undefined {
  return AUDIO_MIME[path.extname(file).toLowerCase()];
}

/** SHA-256 and size of a file, read as a stream. */
export async function hashFile(file: string): Promise<{ sha256: string; size: number }> {
  const h = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(file)) {
    const b = chunk as Buffer;
    size += b.length;
    h.update(b);
  }
  return { sha256: h.digest('hex'), size };
}

export class PhoneAudio {
  private readonly plays = new Map<string, Play>();
  private readonly hashes = new Map<string, { mtimeMs: number; size: number; sha256: string }>();
  private unsubscribe: (() => void) | undefined;
  private subscribedTo: PhoneAudioGateway | undefined;

  constructor(private readonly deps: PhoneAudioDeps) {}

  private gateway(): PhoneAudioGateway {
    const g = this.deps.gateway();
    if (!g) throw new RpError('CAPABILITY_FAILED', 'The phone companion is not ready yet', { reason: 'device-offline', lastSeen: null });
    if (g !== this.subscribedTo) {
      this.unsubscribe?.();
      this.subscribedTo = g;
      this.unsubscribe = g.onPhoneEvent((e) => this.onEvent(e));
    }
    return g;
  }

  /**
   * Plays one file (`kind: 'play'`) or several in order (`'playlist'`) on `device` (`"phone"`, an
   * id or a name). Resolves once the first track plays on the phone; rejects with the phone's
   * refusal (`PERMISSION_DENIED`, `CAPABILITY_FAILED` with `details.reason`) or `device-offline`.
   */
  async play(device: string, tracks: PhoneTrack[], options: PhonePlayOptions, listener: PhonePlayListener, kind: 'play' | 'playlist'): Promise<PhonePlayResult> {
    if (tracks.length === 0 || tracks.length > MAX_PHONE_TRACKS) throw new RpError('INVALID_ARGUMENT', `A phone playlist has 1 to ${MAX_PHONE_TRACKS} tracks`);
    if (kind === 'play' && tracks.length !== 1) throw new RpError('INVALID_ARGUMENT', 'audio.play takes one track');
    const gateway = this.gateway();
    const target = gateway.resolveDevice(device);
    if (!target) throw new RpError('CAPABILITY_FAILED', 'No phone is paired with rpchat (Settings → Companion)', { reason: 'no-device' });
    const described = await Promise.all(tracks.map((t) => this.describe(t.file)));
    const ttl = kind === 'play' ? PLAY_OFFER_TTL_MS : PLAYLIST_OFFER_TTL_MS;
    const playId = randomUUID();
    const blobs: string[] = [];
    const wire = described.map((d) => {
      const blob = gateway.offerBlob(d.file, d.mime, ttl, target.id);
      blobs.push(blob);
      return { blob, sha256: d.sha256, size: d.size, ...(d.mime ? { mime: d.mime } : {}) };
    });
    // Registered before the call: the phone's first `audio-track` may arrive before its result.
    this.plays.set(playId, { device: target.name, deviceId: target.id, blobs, listener });
    listener.onStart?.({ playId, device: target.name });
    const args: Record<string, unknown> = { playId, ...(options.characterRef ? { characterRef: options.characterRef } : {}), ...phoneOptions(options, kind) };
    if (kind === 'play') args.track = wire[0];
    else args.tracks = wire;
    try {
      const value = (await gateway.call(target.id, 'audio', kind, args, PHONE_AUDIO_CALL_TIMEOUT_MS)) as { volume?: unknown; route?: unknown } | null;
      return {
        playId,
        device: target.name,
        deviceId: target.id,
        ...(typeof value?.volume === 'number' ? { volume: value.volume } : {}),
        ...(typeof value?.route === 'string' ? { route: value.route } : {}),
      };
    } catch (err) {
      this.forget(playId);
      // A phone that answered too late may start anyway: tell it to stop.
      if (err instanceof RpError && err.code === 'SANDBOX_TIMEOUT') void this.sendStop(target.id, playId);
      throw err;
    }
  }

  /** Stops one play. Its `onEnded` is not called. Never throws: the phone may be gone already. */
  async stop(playId: string): Promise<void> {
    const play = this.plays.get(playId);
    if (!play) return;
    this.forget(playId);
    await this.sendStop(play.deviceId, playId);
  }

  /** Whether this play is still going, as far as the desktop knows. */
  has(playId: string): boolean {
    return this.plays.has(playId);
  }

  private async sendStop(deviceId: string, playId: string): Promise<void> {
    try {
      await this.gateway().call(deviceId, 'audio', 'stop', { playId });
    } catch (err) {
      this.deps.logger.debug(`[companion] could not stop phone audio ${playId}`, err);
    }
  }

  private forget(playId: string): void {
    const play = this.plays.get(playId);
    if (!play) return;
    this.plays.delete(playId);
    const g = this.deps.gateway();
    for (const b of play.blobs) g?.withdrawBlob(b);
  }

  private onEvent(e: PhoneEvent): void {
    if (e.name !== 'audio-track' && e.name !== 'audio-ended') return;
    const playId = typeof e.data.playId === 'string' ? e.data.playId : '';
    const play = this.plays.get(playId);
    if (!play || play.deviceId !== e.device.id) return;
    try {
      if (e.name === 'audio-track') {
        play.listener.onTrack?.(Number(e.data.index));
        return;
      }
      this.forget(playId);
      play.listener.onEnded?.(e.data.reason as AudioEndReason);
    } catch (err) {
      this.deps.logger.warn(`[companion] a phone audio listener failed`, err);
    }
  }

  private async describe(file: string): Promise<{ file: string; sha256: string; size: number; mime?: string }> {
    const stat = await fs.promises.stat(file).catch(() => undefined);
    if (!stat?.isFile()) throw new RpError('NOT_FOUND', `${path.basename(file)} is not a file`);
    const mime = audioMime(file);
    const known = this.hashes.get(file);
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return { file, sha256: known.sha256, size: known.size, ...(mime ? { mime } : {}) };
    const h = await (this.deps.hash ?? hashFile)(file);
    this.hashes.set(file, { mtimeMs: stat.mtimeMs, size: h.size, sha256: h.sha256 });
    return { file, sha256: h.sha256, size: h.size, ...(mime ? { mime } : {}) };
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.subscribedTo = undefined;
    this.plays.clear();
  }
}

const MAX_FADE_MS = 30_000;
const MAX_CROSSFADE_MS = 12_000;
const MAX_DURATION_MS = 24 * 60 * 60_000;

/** Pure: the options a phone call carries, clamped to what the phone accepts. */
export function phoneOptions(o: PhonePlayOptions, kind: 'play' | 'playlist'): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const ms = (v: unknown, max: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.round(v), max) : undefined);
  if (typeof o.volume === 'number' && Number.isFinite(o.volume)) out.volume = Math.min(1, Math.max(0, o.volume));
  if (o.loop !== undefined) out.loop = Boolean(o.loop);
  if (kind === 'play') {
    const fadeIn = ms(o.fadeInMs, MAX_FADE_MS);
    const fadeOut = ms(o.fadeOutMs, MAX_FADE_MS);
    const duration = ms(o.durationMs, MAX_DURATION_MS);
    if (fadeIn !== undefined) out.fadeInMs = fadeIn;
    if (fadeOut !== undefined) out.fadeOutMs = fadeOut;
    if (duration !== undefined) out.durationMs = duration;
  } else {
    const crossfade = ms(o.crossfadeMs, MAX_CROSSFADE_MS);
    if (crossfade !== undefined) out.crossfadeMs = crossfade;
  }
  return out;
}
