/**
 * `startPlayback`: a refused autoplay is retried and never reported; a real failure is reported once.
 * `keepPlaying`: whatever stops a looping avatar video, it is started again.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  KEEP_PLAYING_CHECK_MS,
  KEEP_PLAYING_FROZEN_CHECKS,
  PLAY_RETRY_LIMIT,
  PLAY_RETRY_MS,
  fadedVolume,
  isPlaybackRefusal,
  keepPlaying,
  startPlayback,
  type KeepPlayingTimers,
  type PlaybackTimers,
} from './playback';

/** Runs whatever `startPlayback` schedules, so a test can step through the retries. */
function fakeTimers(): PlaybackTimers & { run(): Promise<void>; pending(): number } {
  let next = 1;
  const queued = new Map<number, () => void>();
  return {
    setTimeout(fn) {
      const handle = next++;
      queued.set(handle, fn);
      return handle;
    },
    clearTimeout(handle) {
      queued.delete(handle);
    },
    pending: () => queued.size,
    async run() {
      for (const [handle, fn] of [...queued]) {
        queued.delete(handle);
        fn();
        await Promise.resolve();
        await Promise.resolve();
      }
    },
  };
}

const refusal = (): DOMException | Error => {
  const err = new Error('play() failed because the user agent did not allow it');
  err.name = 'NotAllowedError';
  return err;
};

/** An element refused `refusals` times, then playing (or failing with `fatal`). */
function element(refusals: number, fatal?: Error): { play: () => Promise<void>; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    play: () => {
      calls += 1;
      if (calls <= refusals) return Promise.reject(refusal());
      return fatal ? Promise.reject(fatal) : Promise.resolve();
    },
  };
}

describe('isPlaybackRefusal', () => {
  it('knows a gesture refusal from a decode failure', () => {
    expect(isPlaybackRefusal(refusal())).toBe(true);
    expect(isPlaybackRefusal(new Error('The media resource was not suitable'))).toBe(false);
    expect(isPlaybackRefusal('nope')).toBe(false);
    expect(isPlaybackRefusal(null)).toBe(false);
  });
});

describe('startPlayback', () => {
  it('retries a refusal until it takes, without reporting anything', async () => {
    const timers = fakeTimers();
    const el = element(2);
    const onFailure = vi.fn();

    startPlayback(el, onFailure, timers);
    await Promise.resolve();
    await Promise.resolve();
    expect(el.calls()).toBe(1);

    await timers.run(); // second attempt: refused again
    await timers.run(); // third: plays
    expect(el.calls()).toBe(3);
    expect(onFailure).not.toHaveBeenCalled();
    expect(timers.pending()).toBe(0);
  });

  it('reports a failure that is not a refusal, once, and stops', async () => {
    const timers = fakeTimers();
    const el = element(0, new Error('Video failed to decode'));
    const onFailure = vi.fn();

    startPlayback(el, onFailure, timers);
    await Promise.resolve();
    await Promise.resolve();

    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith('Video failed to decode');
    expect(timers.pending()).toBe(0);
  });

  it('gives up after the retry limit and still reports nothing: the frame stays, the overlay lives', async () => {
    const timers = fakeTimers();
    const el = element(Number.MAX_SAFE_INTEGER);
    const onFailure = vi.fn();

    startPlayback(el, onFailure, timers);
    await Promise.resolve();
    await Promise.resolve();
    for (let i = 0; i < PLAY_RETRY_LIMIT + 3; i++) await timers.run();

    expect(el.calls()).toBe(PLAY_RETRY_LIMIT + 1);
    expect(onFailure).not.toHaveBeenCalled();
    expect(timers.pending()).toBe(0);
  });

  it('stops retrying once cancelled', async () => {
    const timers = fakeTimers();
    const el = element(Number.MAX_SAFE_INTEGER);
    const onFailure = vi.fn();

    const attempt = startPlayback(el, onFailure, timers);
    await Promise.resolve();
    await Promise.resolve();
    expect(timers.pending()).toBe(1);

    attempt.cancel();
    await timers.run();
    expect(el.calls()).toBe(1);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('reports a play() that throws outright', async () => {
    const onFailure = vi.fn();
    startPlayback(
      {
        play: () => {
          throw new Error('no media element');
        },
      },
      onFailure,
      fakeTimers(),
    );
    expect(onFailure).toHaveBeenCalledWith('no media element');
  });

  it('retries a quarter of a second apart', () => {
    expect(PLAY_RETRY_MS).toBe(250);
  });
});

/** Timers for `keepPlaying`: timeouts run with `run()`, the interval with `tick()`. */
function keepTimers(): KeepPlayingTimers & { run(): Promise<void>; tick(): Promise<void>; pending(): number; intervals(): number } {
  const base = fakeTimers();
  let next = 1000;
  const intervals = new Map<number, { fn: () => void; ms: number }>();
  return {
    ...base,
    setInterval(fn, ms) {
      const handle = next++;
      intervals.set(handle, { fn, ms });
      return handle;
    },
    clearInterval(handle) {
      intervals.delete(handle);
    },
    intervals: () => intervals.size,
    async tick() {
      for (const { fn } of [...intervals.values()]) fn();
      await Promise.resolve();
      await Promise.resolve();
      await base.run();
    },
  };
}

/** A fake looping video: `play()` resumes it (or rejects as told), events fire through `emit`. */
function video(opts: { refuse?: () => boolean; fatal?: Error } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const v = {
    paused: true,
    ended: false,
    currentTime: 0,
    readyState: 4,
    error: null as MediaError | null,
    plays: 0,
    play(): Promise<void> {
      v.plays += 1;
      if (opts.fatal) return Promise.reject(opts.fatal);
      if (opts.refuse?.()) return Promise.reject(refusal());
      v.paused = false;
      v.ended = false;
      return Promise.resolve();
    },
    addEventListener(type: string, fn: () => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    },
    listenerCount: () => [...listeners.values()].reduce((n, l) => n + l.size, 0),
    /** Something outside pauses (or ends) the video. */
    emit(type: 'pause' | 'ended') {
      if (type === 'pause') v.paused = true;
      else v.ended = true;
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    },
  };
  return v;
}

describe('keepPlaying', () => {
  it('starts the video and starts it again after a pause or an end from anywhere', async () => {
    const timers = keepTimers();
    const v = video();
    const onFailure = vi.fn();
    keepPlaying(v, onFailure, timers);
    expect(v.plays).toBe(1);
    expect(v.paused).toBe(false);

    v.emit('pause');
    expect(v.paused).toBe(true);
    await timers.run();
    expect(v.paused).toBe(false);
    expect(v.plays).toBe(2);

    v.emit('ended');
    await timers.run();
    expect(v.ended).toBe(false);
    expect(v.plays).toBe(3);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('answers a burst of pauses with one restart', async () => {
    const timers = keepTimers();
    const v = video();
    keepPlaying(v, vi.fn(), timers);
    v.emit('pause');
    v.emit('pause');
    v.emit('ended');
    expect(timers.pending()).toBe(1);
    await timers.run();
    expect(v.plays).toBe(2);
  });

  it('notices a pause that sent no event on its next check', async () => {
    const timers = keepTimers();
    const v = video();
    keepPlaying(v, vi.fn(), timers);
    v.paused = true; // e.g. stopped while the listener was not attached, or by a path that fires nothing
    await timers.tick();
    expect(v.paused).toBe(false);
    expect(v.plays).toBe(2);
  });

  it('keeps trying past the retry limit of a page that refuses video', async () => {
    const timers = keepTimers();
    let refusing = true;
    const v = video({ refuse: () => refusing });
    const onFailure = vi.fn();
    keepPlaying(v, onFailure, timers);
    for (let i = 0; i <= PLAY_RETRY_LIMIT + 1; i += 1) await timers.run();
    expect(v.paused).toBe(true); // startPlayback has given up by now
    refusing = false;
    await timers.tick();
    expect(v.paused).toBe(false);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('restarts a video whose clock has frozen while it claims to play', async () => {
    const timers = keepTimers();
    const v = video();
    keepPlaying(v, vi.fn(), timers);
    v.currentTime = 1.25;
    for (let i = 0; i < KEEP_PLAYING_FROZEN_CHECKS; i += 1) await timers.tick();
    expect(v.plays).toBe(1); // first check only records the time
    await timers.tick();
    expect(v.currentTime).toBe(0);
    expect(v.plays).toBe(2);
  });

  it('leaves a moving clock alone', async () => {
    const timers = keepTimers();
    const v = video();
    keepPlaying(v, vi.fn(), timers);
    for (let i = 0; i < KEEP_PLAYING_FROZEN_CHECKS * 3; i += 1) {
      v.currentTime = (v.currentTime + KEEP_PLAYING_CHECK_MS / 1000) % 2;
      await timers.tick();
    }
    expect(v.plays).toBe(1);
  });

  it('stops for good on a broken file, reporting a play() failure once', async () => {
    const timers = keepTimers();
    const v = video({ fatal: new Error('The media resource was not suitable') });
    const onFailure = vi.fn();
    keepPlaying(v, onFailure, timers);
    await Promise.resolve();
    await Promise.resolve();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith('The media resource was not suitable');
    expect(timers.intervals()).toBe(0);
    expect(v.listenerCount()).toBe(0);
    v.emit('pause');
    await timers.tick();
    expect(v.plays).toBe(1);
  });

  it('does not restart an element that has a decode error (its error event reports that)', async () => {
    const timers = keepTimers();
    const v = video();
    const onFailure = vi.fn();
    keepPlaying(v, onFailure, timers);
    v.error = { code: 3 } as MediaError;
    v.emit('pause');
    await timers.run();
    expect(v.plays).toBe(1);
    expect(timers.intervals()).toBe(0);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it('cancel() lets go of the element', async () => {
    const timers = keepTimers();
    const v = video();
    const watch = keepPlaying(v, vi.fn(), timers);
    watch.cancel();
    expect(timers.intervals()).toBe(0);
    expect(v.listenerCount()).toBe(0);
    v.paused = true;
    await timers.tick();
    expect(v.plays).toBe(1);
  });
});

describe('fadedVolume', () => {
  it('ramps up over the fade in and down over the fade out', () => {
    expect(fadedVolume(0.8, 0, 60, 2000, 0)).toBe(0);
    expect(fadedVolume(0.8, 1, 60, 2000, 0)).toBeCloseTo(0.4);
    expect(fadedVolume(0.8, 30, 60, 2000, 2000)).toBeCloseTo(0.8);
    expect(fadedVolume(0.8, 59, 60, 2000, 2000)).toBeCloseTo(0.4);
    expect(fadedVolume(0.8, 60, 60, 2000, 2000)).toBe(0);
  });

  it('skips the fade out while the length is unknown, and never leaves 0..1', () => {
    expect(fadedVolume(1, 10, Number.NaN, 0, 2000)).toBe(1);
    expect(fadedVolume(1, 10, Number.POSITIVE_INFINITY, 0, 2000)).toBe(1);
    expect(fadedVolume(2, 10, 60)).toBe(1);
    expect(fadedVolume(1, Number.NaN, 60, 1000)).toBe(0);
  });
});
