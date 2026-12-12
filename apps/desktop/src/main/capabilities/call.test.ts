/**
 * `voice-call` on the desktop: ringing, the microphone buffer handed out by `listen`, playback
 * and hanging up, against a fake call window and fake timers (no microphone is ever opened).
 */
import { describe, expect, it } from 'vitest';
import { CALL_BUFFER_SECONDS, CallHandler, toInt16 } from './call.js';
import type { CallScreen, CallScreenEvents, CallScreenInfo } from './call.js';

const RATE = 16_000;
const flush = () => new Promise((r) => setImmediate(r));

function fakeScreen() {
  let events: CallScreenEvents | undefined;
  const log: string[] = [];
  const shown: CallScreenInfo[] = [];
  const screen: CallScreen = {
    open: (info, ev) => {
      shown.push(info);
      events = ev;
      log.push('open');
    },
    play: (wav) => log.push(`play:${wav.length}`),
    stopPlayback: () => log.push('stop'),
    ended: (reason) => log.push(`ended:${reason}`),
  };
  return { screen, log, shown, ev: () => events! };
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
      for (const t of [...timers]) if (t.at <= now && timers.delete(t)) t.fn();
    },
  };
}

const ring = (h: CallHandler, extra: Record<string, unknown> = {}) => h.invoke('ring', [{ callId: 'c1', name: 'Luna', picture: 'data:image/png;base64,AA==', timeoutMs: 45000, ...extra }]);

describe('CallHandler', () => {
  it('shows the call, answers once picked up, streams the microphone and plays lines', async () => {
    const s = fakeScreen();
    const t = fakeTimers();
    const h = new CallHandler({ screen: s.screen, setTimer: t.setTimer });
    const ringing = ring(h);
    expect(s.shown).toEqual([{ callId: 'c1', name: 'Luna', picture: 'data:image/png;base64,AA==' }]);
    // Nothing is heard before the answer.
    s.ev().samples(new Float32Array(RATE).fill(0.5), RATE);
    s.ev().answer();
    expect(await ringing).toEqual({ answered: true });

    const first = h.invoke('listen', [{ callId: 'c1', ms: 300 }]);
    await flush();
    s.ev().samples(new Float32Array(RATE / 10).fill(0.5), RATE); // 100 ms: not enough yet
    s.ev().samples(new Float32Array(RATE / 4).fill(-0.5), RATE); // 350 ms in all
    const got = (await first) as { pcm: string; sampleRate: number };
    expect(got.sampleRate).toBe(RATE);
    const pcm = Buffer.from(got.pcm, 'base64');
    expect(pcm.length).toBe(2 * (RATE / 10 + RATE / 4));
    expect(pcm.readInt16LE(0)).toBe(16384);

    // A listen with too little audio answers what there is after a while.
    const short = h.invoke('listen', [{ callId: 'c1', ms: 300 }]);
    await flush();
    t.advance(2000);
    expect(await short).toEqual({ pcm: '', sampleRate: RATE });

    expect(await h.invoke('play', [{ callId: 'c1', wav: Buffer.alloc(100).toString('base64') }])).toBe(true);
    await h.invoke('stop', [{ callId: 'c1' }]);
    expect(await h.invoke('play', [{ callId: 'other', wav: Buffer.alloc(100).toString('base64') }])).toBe(false);
    expect(s.log).toEqual(['open', 'play:100', 'stop']);

    // Hanging up answers the next listen and closes the window.
    const waiting = h.invoke('listen', [{ callId: 'c1', ms: 300 }]);
    await flush();
    s.ev().hangUp();
    expect(await waiting).toEqual({ hungUp: true, reason: 'hung-up' });
    expect(s.log.at(-1)).toBe('ended:hung-up');
    expect(h.inCall).toBe(false);
  });

  it('declines, times out, and refuses a second call', async () => {
    const s = fakeScreen();
    const t = fakeTimers();
    const h = new CallHandler({ screen: s.screen, setTimer: t.setTimer });
    const a = ring(h);
    await expect(ring(h, { callId: 'c2' })).rejects.toThrow(/already/);
    s.ev().decline();
    expect(await a).toEqual({ answered: false, reason: 'declined' });
    const b = ring(h);
    t.advance(45_000);
    expect(await b).toEqual({ answered: false, reason: 'timeout' });
    expect(s.log).toEqual(['open', 'ended:declined', 'open', 'ended:unanswered']);
  });

  it('refuses the answer when the OS refuses the microphone', async () => {
    const s = fakeScreen();
    const h = new CallHandler({ screen: s.screen, micAccess: async () => false });
    const a = ring(h);
    s.ev().answer();
    expect(await a).toEqual({ answered: false, reason: 'microphone' });
  });

  it('closes when the server ends the call and keeps only the last seconds of audio', async () => {
    const s = fakeScreen();
    const h = new CallHandler({ screen: s.screen });
    const a = ring(h);
    s.ev().answer();
    await a;
    for (let i = 0; i < CALL_BUFFER_SECONDS + 5; i++) s.ev().samples(new Float32Array(RATE).fill(0.1), RATE);
    const got = (await h.invoke('listen', [{ callId: 'c1', ms: 300 }])) as { pcm: string };
    expect(Buffer.from(got.pcm, 'base64').length).toBe(2 * CALL_BUFFER_SECONDS * RATE);
    expect(await h.invoke('end', [{ callId: 'c1', reason: 'stopped' }])).toBe(true);
    expect(s.log.at(-1)).toBe('ended:stopped');
    expect(await h.invoke('listen', [{ callId: 'c1', ms: 300 }])).toEqual({ hungUp: true });
  });

  it('converts floats to 16-bit samples', () => {
    expect(Array.from(toInt16(Float32Array.from([0, 1, -1, 2])))).toEqual([0, 32767, -32768, 32767]);
  });
});
