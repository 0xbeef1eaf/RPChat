/**
 * `sdk.voice.listenFor`: phrase matching on transcripts, option checks, and the chunked listening
 * loop with a fake Listen command and a fake clock (no microphone is ever opened).
 */
import { describe, expect, it } from 'vitest';
import type { AppSettings, HostEvent } from '@rp/shared';
import { defaultSettings } from '@rp/core';
import { CommandRunner } from './commands-runner.js';
import { countPhrase, findPhrases, newPhraseHits, normaliseWords } from './transcript-match.js';
import { LISTEN_FOR_DEFAULT_MS, LISTEN_FOR_MAX_MS, PhraseListener, parseListenFor } from './voice-listen.js';

describe('findPhrases', () => {
  it('ignores case, punctuation and accents', () => {
    expect(findPhrases('Yes, VELVET!', ['yes velvet'])).toEqual([{ phrase: 'yes velvet', count: 1 }]);
    expect(findPhrases('merci, Vélvet', ['merci velvet'])).toEqual([{ phrase: 'merci velvet', count: 1 }]);
  });

  it('forgives small recognition mistakes and one filler word', () => {
    expect(findPhrases('yes um velvet', ['yes velvet'])).toHaveLength(1);
    expect(findPhrases('yes velvett', ['yes velvet'])).toHaveLength(1);
  });

  it('does not match words spread far apart or short look-alikes', () => {
    expect(findPhrases('yes I think so and later velvet', ['yes velvet'])).toEqual([]);
    expect(findPhrases('yet velvet', ['yes velvet'])).toEqual([]);
  });

  it('counts each occurrence once', () => {
    expect(findPhrases('thank you thank you, thank you so much', ['thank you'])).toEqual([{ phrase: 'thank you', count: 3 }]);
    expect(countPhrase(normaliseWords('thank thank you'), normaliseWords('thank you'))).toBe(1);
  });

  it('keeps the caller order and spelling', () => {
    expect(findPhrases('deeper and down', ['Down', 'Deeper']).map((h) => h.phrase)).toEqual(['Down', 'Deeper']);
  });
});

describe('newPhraseHits', () => {
  it('catches a phrase cut in half by the chunk boundary', () => {
    expect(newPhraseHits('okay yes', 'velvet', ['yes velvet'])).toEqual([{ phrase: 'yes velvet', count: 1 }]);
  });

  it('does not count again what the previous chunk already had', () => {
    expect(newPhraseHits('thank you', 'and then', ['thank you'])).toEqual([]);
    expect(newPhraseHits('thank you', 'thank you', ['thank you'])).toEqual([{ phrase: 'thank you', count: 1 }]);
  });
});

describe('parseListenFor', () => {
  it('fills in defaults and accepts a single string', () => {
    expect(parseListenFor('yes velvet', undefined)).toEqual({ phrases: ['yes velvet'], timeoutMs: LISTEN_FOR_DEFAULT_MS, chunkSeconds: 3, background: false, once: false });
  });

  it('trims and de-duplicates phrases', () => {
    expect(parseListenFor([' a b ', 'a b', 'c'], {}).phrases).toEqual(['a b', 'c']);
  });

  it('rejects bad phrases and options', () => {
    expect(() => parseListenFor([], {})).toThrow(/non-empty/);
    expect(() => parseListenFor([3], {})).toThrow(/string/);
    expect(() => parseListenFor(['?!'], {})).toThrow(/no words/);
    expect(() => parseListenFor(Array.from({ length: 21 }, (_, i) => `p${i}`), {})).toThrow(/at most/);
    expect(() => parseListenFor(['x'], { timeoutMs: 100 })).toThrow(/timeoutMs/);
    expect(() => parseListenFor(['x'], { timeoutMs: LISTEN_FOR_MAX_MS + 1 })).toThrow(/background: true/);
    expect(() => parseListenFor(['x'], { chunkSeconds: 60 })).toThrow(/chunkSeconds/);
    expect(() => parseListenFor(['x'], { background: 'yes' })).toThrow(/background/);
  });

  it('allows longer timeouts in the background', () => {
    expect(parseListenFor(['x'], { background: true, timeoutMs: 20 * 60_000 }).timeoutMs).toBe(20 * 60_000);
  });
});

const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };

/**
 * A listener whose Listen command prints `chunks` in turn (then '') and whose clock moves forward
 * by the recorded seconds on every run, so the loop's timing is exact and instant.
 */
function listener(chunks: string[], opts: { configured?: boolean; emit?: (e: HostEvent) => void } = {}) {
  let clock = 1_000_000;
  const runs: Array<{ seconds: string }> = [];
  const settings = async (): Promise<AppSettings> => ({
    ...defaultSettings(),
    commandTemplates: { ...defaultSettings().commandTemplates, ...(opts.configured === false ? {} : { stt: { command: 'fake-stt {seconds}' } }) },
  });
  const commands = new CommandRunner({
    settings,
    logger,
    platform: 'linux',
    env: { PATH: '' },
    run: async (_tpl, vars) => {
      runs.push({ seconds: vars.seconds! });
      clock += Number(vars.seconds) * 1000;
      await Promise.resolve();
      return { code: 0, stdout: chunks.shift() ?? '', stderr: '' };
    },
  });
  const l = new PhraseListener({ commands, now: () => clock, sleep: async () => undefined, ...(opts.emit ? { emit: opts.emit } : {}) });
  return { l, runs };
}

describe('PhraseListener', () => {
  it('resolves on the first chunk that has a phrase', async () => {
    const { l, runs } = listener(['hello there', 'okay yes velvet', 'never read']);
    const r = await l.start(parseListenFor(['yes velvet', 'no'], { timeoutMs: 30_000 }), 'p/c');
    expect(r).toMatchObject({ heard: 'yes velvet', text: 'okay yes velvet', hits: [{ phrase: 'yes velvet', count: 1 }], elapsedMs: 6000 });
    expect(runs).toHaveLength(2);
  });

  it('gives up at the timeout with what it heard, and never records past it', async () => {
    const { l, runs } = listener(['one', 'two', 'three']);
    const r = await l.start(parseListenFor(['velvet'], { timeoutMs: 7_000 }), 'p/c');
    expect(r).toMatchObject({ heard: null, text: 'one two three', hits: [] });
    expect(runs.map((x) => x.seconds)).toEqual(['3', '3', '1']);
  });

  it('fails with what to install when no Listen command is set', async () => {
    const { l } = listener([], { configured: false });
    await expect(l.start(parseListenFor(['x'], {}), 'p/c')).rejects.toThrow(/whisper-cli.*Settings → Commands → Listen/);
  });

  it('in the background, returns an id and raises voice-heard per hit until the time is up', async () => {
    const events: HostEvent[] = [];
    const { l } = listener(['thank you', 'nothing', 'thank you thank you'], { emit: (e) => events.push(e) });
    const r = (await l.start(parseListenFor(['thank you'], { background: true, timeoutMs: 12_000 }), 'p/c')) as { id: string };
    expect(typeof r.id).toBe('string');
    await new Promise((res) => setTimeout(res, 10));
    expect(events.map((e) => e.name)).toEqual(['voice-heard', 'voice-heard']);
    expect(events[0]!.data).toMatchObject({ id: r.id, heard: 'thank you', characterRef: 'p/c', hits: [{ phrase: 'thank you', count: 1 }] });
    expect(events[1]!.data).toMatchObject({ hits: [{ phrase: 'thank you', count: 2 }] });
  });

  it('stops a background listen after the first hit with once, and on stop()', async () => {
    const events: HostEvent[] = [];
    const { l, runs } = listener(['go', 'go', 'go'], { emit: (e) => events.push(e) });
    await l.start(parseListenFor(['go'], { background: true, once: true, timeoutMs: 60_000 }), 'p/c');
    await new Promise((res) => setTimeout(res, 10));
    expect(events).toHaveLength(1);
    expect(runs).toHaveLength(1);
    expect(l.stop('p/c')).toBe(false);
  });

  it('replaces a character’s earlier background listen', async () => {
    const { l } = listener([], { emit: () => undefined });
    const a = (await l.start(parseListenFor(['x'], { background: true, timeoutMs: 600_000 }), 'p/c')) as { id: string };
    const b = (await l.start(parseListenFor(['x'], { background: true, timeoutMs: 600_000 }), 'p/c')) as { id: string };
    expect(l.stop('p/c', a.id)).toBe(false);
    expect(l.stop('p/c', b.id)).toBe(true);
  });
});
