/**
 * `listen` on the desktop: the sample buffer and the chunk handler against a fake microphone and
 * fake timers (no microphone is ever opened).
 */
import { describe, expect, it } from 'vitest';
import { LISTEN_IDLE_CLOSE_MS, ListenHandler, SampleBuffer, parseChunkArgs } from './listen.js';
import type { MicSource } from './listen.js';

const RATE = 4000;
const flush = () => new Promise((r) => setImmediate(r));

describe('SampleBuffer', () => {
  it('slices across pushed parts by absolute index', () => {
    const b = new SampleBuffer(1, 10, 100);
    b.push(Float32Array.from([0, 1, 2]));
    b.push(Float32Array.from([3, 4, 5, 6]));
    expect(Array.from(b.slice(2, 5))).toEqual([2, 3, 4]);
    expect(b.end).toBe(7);
  });

  it('keeps only the last seconds and starts a chunk at a kept cursor, else now', () => {
    const b = new SampleBuffer(2, 1, 3);
    for (let i = 0; i < 10; i++) b.push(Float32Array.from([i]));
    expect(b.startFor({ epoch: 2, end: 8 })).toBe(8);
    expect(b.startFor({ epoch: 2, end: 2 })).toBe(10); // trimmed away
    expect(b.startFor({ epoch: 1, end: 8 })).toBe(10); // another stream
    expect(b.startFor(undefined)).toBe(10);
  });
});

describe('parseChunkArgs', () => {
  it('clamps seconds and reads a cursor', () => {
    expect(parseChunkArgs({ seconds: 99 })).toEqual({ seconds: 15 });
    expect(parseChunkArgs({ seconds: 3, from: { epoch: 1, end: 5 } })).toEqual({ seconds: 3, from: { epoch: 1, end: 5 } });
    expect(() => parseChunkArgs({})).toThrow(/seconds/);
  });
});

function fakeMic() {
  let push: ((s: Float32Array) => void) | undefined;
  let fail: ((m: string) => void) | undefined;
  const state = { opened: 0, closed: 0 };
  const mic: MicSource = {
    open: async (onSamples, onFail) => {
      state.opened++;
      push = onSamples;
      fail = onFail;
      return { sampleRate: RATE };
    },
    close: () => {
      state.closed++;
    },
  };
  return { mic, state, say: (seconds: number) => push?.(new Float32Array(Math.round(seconds * RATE)).fill(0.1)), fail: (m: string) => fail?.(m) };
}

function fakeTimers() {
  const timers = new Set<{ at: number; fn: () => void }>();
  let now = 0;
  return {
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn };
      timers.add(t);
      return { cancel: () => timers.delete(t) };
    },
    advance: (ms: number) => {
      now += ms;
      for (const t of [...timers]) if (t.at <= now) {
        timers.delete(t);
        t.fn();
      }
    },
  };
}

describe('ListenHandler', () => {
  it('opens the microphone once and hands out back-to-back chunks as WAV with a cursor', async () => {
    const m = fakeMic();
    const t = fakeTimers();
    const h = new ListenHandler({ mic: m.mic, setTimer: t.setTimer });
    const first = h.invoke('chunk', [{ seconds: 1 }]);
    await flush();
    m.say(1.5);
    const a = (await first) as { wav: string; cursor: { epoch: number; end: number }; durationMs: number };
    expect(a.cursor).toEqual({ epoch: 1, end: RATE });
    expect(a.durationMs).toBe(1000);
    expect(Buffer.from(a.wav, 'base64').subarray(0, 4).toString()).toBe('RIFF');
    // The next chunk starts at the cursor: the half second already heard counts
    const second = h.invoke('chunk', [{ seconds: 1, from: a.cursor }]);
    await flush();
    m.say(0.5);
    expect(((await second) as { cursor: { end: number } }).cursor.end).toBe(2 * RATE);
    expect(m.state.opened).toBe(1);
    expect(h.listening).toBe(true);
  });

  it('closes after an idle while and on stop', async () => {
    const m = fakeMic();
    const t = fakeTimers();
    const h = new ListenHandler({ mic: m.mic, setTimer: t.setTimer });
    const c = h.invoke('chunk', [{ seconds: 1 }]);
    await flush();
    m.say(1);
    await c;
    t.advance(LISTEN_IDLE_CLOSE_MS);
    expect(h.listening).toBe(false);
    expect(m.state.closed).toBe(1);
    const again = h.invoke('chunk', [{ seconds: 1 }]);
    await flush();
    m.say(1);
    await again;
    expect(m.state.opened).toBe(2);
    await h.invoke('stop', []);
    expect(h.listening).toBe(false);
  });

  it('fails a waiting chunk when the microphone stops or goes silent', async () => {
    const m = fakeMic();
    const t = fakeTimers();
    const h = new ListenHandler({ mic: m.mic, setTimer: t.setTimer });
    const c = h.invoke('chunk', [{ seconds: 2 }]);
    await flush();
    m.fail('unplugged');
    await expect(c).rejects.toThrow(/unplugged/);
    const d = h.invoke('chunk', [{ seconds: 2 }]);
    await flush();
    t.advance(60_000);
    await expect(d).rejects.toThrow(/no sound/);
  });

  it('refuses when the OS says no to the microphone', async () => {
    const m = fakeMic();
    const h = new ListenHandler({ mic: m.mic, micAccess: async () => false });
    await expect(h.invoke('chunk', [{ seconds: 1 }])).rejects.toThrow(/refused/);
    expect(m.state.opened).toBe(0);
  });
});
