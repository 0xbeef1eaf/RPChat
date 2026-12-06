/**
 * Starting video/audio playback, where being refused is not the same as failing.
 *
 * The layer-shell helper's pages are WebKit, which will not start a *video* until the page has seen
 * a user gesture — `media-playback-requires-user-gesture: false`, which the helper sets, does not
 * lift it, and sound plays either way. The helper therefore synthesises a click into the view as
 * the page loads (docs/spec/overlay-helper.md), and `play()` is only refused while that is still in
 * flight, so a refusal is retried rather than reported.
 *
 * Reporting it would be worse than useless: main closes an item the moment its page reports an
 * error, so a refused `play()` took the whole overlay down — an empty player that vanished a
 * heartbeat after it appeared, whatever `loop` or `closeOnEnd` asked for. Anything that is not a
 * refusal is a real failure (a file the page cannot decode) and goes straight back to main, which
 * still closes the item as it always has. If every retry is refused the element simply stays on its
 * first frame: visible and closable, rather than gone.
 */

/** Gap between attempts. */
export const PLAY_RETRY_MS = 250;
/** Attempts after the first, i.e. ~5s of trying before the frame is left as it is. */
export const PLAY_RETRY_LIMIT = 20;

/** A `play()` rejection that means "not without a user gesture", not "this file is broken". */
export function isPlaybackRefusal(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'NotAllowedError';
}

export function playbackErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface PlaybackAttempt {
  /** Stop retrying (the item went away, or its URL changed). */
  cancel(): void;
}

export interface PlaybackTimers {
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(handle: number): void;
}

const windowTimers: PlaybackTimers = {
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (handle) => window.clearTimeout(handle),
};

/**
 * Play `element`, retrying while the page is refused a gesture. `onFailure` is called only for a
 * genuine failure, at most once.
 */
export function startPlayback(
  element: Pick<HTMLMediaElement, 'play'>,
  onFailure: (message: string) => void,
  timers: PlaybackTimers = windowTimers,
): PlaybackAttempt {
  let cancelled = false;
  let retries = 0;
  let handle: number | undefined;

  const attempt = (): void => {
    let started: Promise<void> | undefined;
    try {
      started = element.play() as Promise<void> | undefined;
    } catch (err) {
      if (!cancelled) onFailure(playbackErrorMessage(err));
      return;
    }
    if (!started) return; // a browser old enough not to return a promise has already started or not
    void started.catch((err: unknown) => {
      if (cancelled) return;
      if (!isPlaybackRefusal(err)) {
        onFailure(playbackErrorMessage(err));
        return;
      }
      if (retries >= PLAY_RETRY_LIMIT) return;
      retries += 1;
      handle = timers.setTimeout(attempt, PLAY_RETRY_MS);
    });
  };

  attempt();
  return {
    cancel() {
      cancelled = true;
      if (handle !== undefined) timers.clearTimeout(handle);
    },
  };
}

/** How often `keepPlaying` looks at an element that should be playing. */
export const KEEP_PLAYING_CHECK_MS = 1000;
/** Checks in a row with `currentTime` standing still (while not paused) before a video counts as frozen. */
export const KEEP_PLAYING_FROZEN_CHECKS = 3;
/** Delay before a `pause`/`ended` is answered, so nothing can turn pause → play → pause into a busy loop. */
export const KEEP_PLAYING_RESUME_MS = 50;

export interface KeepPlayingTimers extends PlaybackTimers {
  setInterval(fn: () => void, ms: number): number;
  clearInterval(handle: number): void;
}

const windowKeepTimers: KeepPlayingTimers = {
  ...windowTimers,
  setInterval: (fn, ms) => window.setInterval(fn, ms),
  clearInterval: (handle) => window.clearInterval(handle),
};

/** What `keepPlaying` needs of a media element. */
export type KeepPlayingElement = Pick<HTMLMediaElement, 'play' | 'paused' | 'ended' | 'currentTime' | 'readyState' | 'error'> & {
  addEventListener(type: 'pause' | 'ended', listener: () => void): void;
  removeEventListener(type: 'pause' | 'ended', listener: () => void): void;
};

/** `HTMLMediaElement.HAVE_METADATA`: duration and dimensions are known, so time is expected to move. */
const HAVE_METADATA = 1;

/**
 * Keep a looping, muted element playing for as long as it is shown, whatever stops it: a `pause`
 * from anywhere (the context menu, a media key, the browser parking an off-screen or hidden
 * video, a compositor suspending the surface), an `ended` that `loop` should have prevented, a
 * gesture refusal that outlasted `startPlayback`'s retries, or a decoder that stalls with the
 * clock stuck. Each is met by starting playback again — `pause`/`ended` at once, the rest on the
 * next check — and a page coming back into view is checked straight away.
 *
 * The one thing it does not fight is a broken file: once the element has an `error`, or `play()`
 * fails for a reason other than a refusal (reported through `onFailure`, at most once), it stops.
 */
export function keepPlaying(element: KeepPlayingElement, onFailure: (message: string) => void, timers: KeepPlayingTimers = windowKeepTimers): PlaybackAttempt {
  let stopped = false;
  let attempt: PlaybackAttempt | undefined;
  let pendingResume: number | undefined;
  let lastTime: number | undefined;
  let stillChecks = 0;

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    attempt?.cancel();
    if (pendingResume !== undefined) timers.clearTimeout(pendingResume);
    timers.clearInterval(interval);
    element.removeEventListener('pause', onStopped);
    element.removeEventListener('ended', onStopped);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', check);
  };

  const resume = (): void => {
    if (stopped) return;
    if (element.error) {
      // The element's own `error` event already says what went wrong; there is nothing to restart.
      stop();
      return;
    }
    attempt?.cancel();
    attempt = startPlayback(
      element,
      (message) => {
        if (stopped) return;
        stop();
        onFailure(message);
      },
      timers,
    );
  };

  function onStopped(): void {
    if (stopped || pendingResume !== undefined) return;
    pendingResume = timers.setTimeout(() => {
      pendingResume = undefined;
      resume();
    }, KEEP_PLAYING_RESUME_MS);
  }

  function check(): void {
    if (stopped) return;
    // Not skipped while the page says it is hidden: an overlay surface can claim that and still be on screen.
    if (element.error) {
      stop();
      return;
    }
    if (element.paused || element.ended) {
      stillChecks = 0;
      lastTime = undefined;
      resume();
      return;
    }
    const time = element.currentTime;
    if (element.readyState >= HAVE_METADATA && time === lastTime) {
      stillChecks += 1;
      if (stillChecks >= KEEP_PLAYING_FROZEN_CHECKS) {
        // Playing on paper, frozen on screen: start the loop over and ask for playback again.
        stillChecks = 0;
        lastTime = undefined;
        try {
          element.currentTime = 0;
        } catch {
          // a seek that is refused leaves the clock where it was; play() below still nudges it
        }
        resume();
        return;
      }
    } else {
      stillChecks = 0;
    }
    lastTime = time;
  }

  element.addEventListener('pause', onStopped);
  element.addEventListener('ended', onStopped);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', check);
  const interval = timers.setInterval(check, KEEP_PLAYING_CHECK_MS);
  resume();
  return { cancel: stop };
}

/** How often a fading sound has its volume recomputed. */
export const FADE_TICK_MS = 50;

/**
 * The volume a sound with a fade in and/or a fade out should have at `currentTimeS` of
 * `durationS` (seconds, as the media element reports them): `base` scaled down near the start
 * over `fadeInMs` and near the end over `fadeOutMs`. An unknown duration skips the fade out.
 */
export function fadedVolume(base: number, currentTimeS: number, durationS: number, fadeInMs = 0, fadeOutMs = 0): number {
  let factor = 1;
  const t = Number.isFinite(currentTimeS) && currentTimeS > 0 ? currentTimeS * 1000 : 0;
  if (fadeInMs > 0) factor = Math.min(factor, t / fadeInMs);
  if (fadeOutMs > 0 && Number.isFinite(durationS) && durationS > 0) factor = Math.min(factor, (durationS * 1000 - t) / fadeOutMs);
  return Math.min(1, Math.max(0, base * Math.min(1, Math.max(0, factor))));
}
