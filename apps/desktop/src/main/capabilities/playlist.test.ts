import { describe, expect, it } from 'vitest';
import type { Json } from '@rp/shared';
import { Playlist, crossfadeStartMs, nextIndex, parsePlaylistOptions } from './playlist.js';
import type { TrackStart } from './playlist.js';

describe('playlist helpers', () => {
  it('validates options', () => {
    expect(parsePlaylistOptions(undefined)).toEqual({ crossfadeMs: 0, loop: false });
    expect(parsePlaylistOptions({ crossfadeMs: 2500.4, loop: true, volume: 0.5 })).toEqual({ crossfadeMs: 2500, loop: true, volume: 0.5 });
    expect(() => parsePlaylistOptions({ crossfadeMs: -1 })).toThrow(/crossfadeMs/);
    expect(() => parsePlaylistOptions({ crossfadeMs: 60_000 })).toThrow(/crossfadeMs/);
    expect(() => parsePlaylistOptions({ loop: 'yes' })).toThrow(/loop/);
    expect(() => parsePlaylistOptions({ volume: 2 })).toThrow(/volume/);
    expect(() => parsePlaylistOptions([])).toThrow(/object/);
  });

  it('steps through the list, wrapping only with loop', () => {
    expect(nextIndex(0, 3, false)).toBe(1);
    expect(nextIndex(2, 3, false)).toBeNull();
    expect(nextIndex(2, 3, true)).toBe(0);
    expect(nextIndex(0, 1, true)).toBe(0);
    expect(nextIndex(0, 0, true)).toBeNull();
  });

  it('crossfades only tracks with room for a fade in and out', () => {
    expect(crossfadeStartMs(60_000, 3000)).toBe(57_000);
    expect(crossfadeStartMs(5000, 3000)).toBeNull();
    expect(crossfadeStartMs(null, 3000)).toBeNull();
    expect(crossfadeStartMs(60_000, 0)).toBeNull();
  });
});

function harness(assets: string[], options: { crossfadeMs?: number; loop?: boolean; volume?: number } = {}, durations: Record<string, number | null> = {}) {
  const started: Array<{ asset: string; track: TrackStart; id: string }> = [];
  const stopped: string[] = [];
  const events: Array<[string, Record<string, Json>]> = [];
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  let finished = 0;
  const failing = new Set<string>();
  let n = 0;
  const list = new Playlist('pl', 'p/c', assets, { crossfadeMs: 0, loop: false, ...options }, {
    start: async (asset, track) => {
      if (failing.has(asset)) throw new Error('missing');
      const id = `m${++n}`;
      started.push({ asset, track, id });
      return id;
    },
    stop: async (id) => {
      stopped.push(id);
    },
    durationMs: async (asset) => durations[asset] ?? null,
    emit: (name, data) => events.push([name, data]),
    onFinished: () => {
      finished += 1;
    },
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { list, started, stopped, events, timers, failing, flush, finishedCount: () => finished };
}

describe('Playlist', () => {
  it('plays the tracks in order and ends after the last', async () => {
    const h = harness(['a.mp3', 'b.mp3'], { volume: 0.5 });
    await h.list.begin();
    expect(h.started.map((s) => s.asset)).toEqual(['a.mp3']);
    expect(h.started[0]!.track).toEqual({ volume: 0.5 });
    h.list.onClosed('m1', 'ended');
    await h.flush();
    expect(h.started.map((s) => s.asset)).toEqual(['a.mp3', 'b.mp3']);
    h.list.onClosed('m2', 'ended');
    await h.flush();
    expect(h.events).toEqual([
      ['media-track', { playlistId: 'pl', index: 0, asset: 'a.mp3', mediaId: 'm1', count: 2 }],
      ['media-track', { playlistId: 'pl', index: 1, asset: 'b.mp3', mediaId: 'm2', count: 2 }],
      ['media-playlist-ended', { playlistId: 'pl', reason: 'ended' }],
    ]);
    expect(h.list.done).toBe(true);
    expect(h.finishedCount()).toBe(1);
  });

  it('loops back to the first track', async () => {
    const h = harness(['a', 'b'], { loop: true });
    await h.list.begin();
    h.list.onClosed('m1', 'ended');
    await h.flush();
    h.list.onClosed('m2', 'ended');
    await h.flush();
    expect(h.started.map((s) => s.asset)).toEqual(['a', 'b', 'a']);
    expect(h.list.done).toBe(false);
  });

  it('skips a track that fails, and gives up after a whole lap of failures', async () => {
    const h = harness(['a', 'b', 'c'], { loop: true });
    await h.list.begin();
    h.failing.add('b');
    h.list.onClosed('m1', 'ended');
    await h.flush();
    expect(h.started.map((s) => s.asset)).toEqual(['a', 'c']);
    // b failed to start, c fails while playing, a fails to start: a whole lap without a track ending
    h.failing.add('a');
    h.list.onClosed('m2', 'error');
    await h.flush();
    expect(h.list.done).toBe(true);
    expect(h.events.at(-1)).toEqual(['media-playlist-ended', { playlistId: 'pl', reason: 'error' }]);
  });

  it('a first track that cannot start rejects and ends the list', async () => {
    const h = harness(['a']);
    h.failing.add('a');
    await expect(h.list.begin()).rejects.toThrow('missing');
    expect(h.list.done).toBe(true);
  });

  it('stops on any other close of the current track', async () => {
    const h = harness(['a', 'b']);
    await h.list.begin();
    h.list.onClosed('m1', 'api');
    await h.flush();
    expect(h.started).toHaveLength(1);
    expect(h.events.at(-1)).toEqual(['media-playlist-ended', { playlistId: 'pl', reason: 'stopped' }]);
  });

  it('stop() closes every live track', async () => {
    const h = harness(['a', 'b'], { crossfadeMs: 2000 }, { a: 10_000, b: 10_000 });
    await h.list.begin();
    h.timers[0]!.fn();
    await h.flush();
    await h.list.stop();
    expect(h.stopped.sort()).toEqual(['m1', 'm2']);
    expect(h.list.done).toBe(true);
  });

  it('crossfades: the next track starts early with a fade in, the old one fades out and its end is ignored', async () => {
    const h = harness(['a', 'b', 'c'], { crossfadeMs: 3000 }, { a: 60_000, b: 4000, c: 30_000 });
    await h.list.begin();
    expect(h.started[0]!.track).toEqual({ fadeOutMs: 3000 });
    expect(h.timers.map((t) => t.ms)).toEqual([57_000]);
    h.timers[0]!.fn();
    await h.flush();
    // b is too short to fade out: it fades in, then hands over at its end
    expect(h.started[1]).toMatchObject({ asset: 'b', track: { fadeInMs: 3000 } });
    expect(h.started[1]!.track.fadeOutMs).toBeUndefined();
    h.list.onClosed('m1', 'ended'); // the faded-out a finishing: not the current track
    await h.flush();
    expect(h.started).toHaveLength(2);
    h.list.onClosed('m2', 'ended');
    await h.flush();
    // c is the last track without loop: no fade out, no timer
    expect(h.started[2]).toMatchObject({ asset: 'c', track: {} });
    expect(h.timers).toHaveLength(1);
  });

  it('a track that ends before its crossfade timer clears the timer and moves on', async () => {
    const h = harness(['a', 'b'], { crossfadeMs: 1000, loop: true }, { a: 10_000, b: 10_000 });
    await h.list.begin();
    h.list.onClosed('m1', 'ended');
    await h.flush();
    expect(h.timers[0]!.cleared).toBe(true);
    expect(h.started.map((s) => s.asset)).toEqual(['a', 'b']);
    expect(h.started[1]!.track.fadeInMs).toBeUndefined();
  });
});
