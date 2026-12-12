/**
 * `sdk.voice.listenFor` on the server: option checks, phrase matching across chunks, and the
 * chunk loop against a fake desktop and a fake speech engine (no microphone, no model).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, HostEvent, Json } from '@rp/shared';
import { RpError } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { countPhrase, findPhrases, newPhraseHits, normaliseWords } from './transcript-match.js';
import { LISTEN_FOR_DEFAULT_MS, LISTEN_FOR_MAX_MS, VoiceListenService, parseListenFor } from './voice-listen.js';
import { ServerVoiceHandler } from './voice.js';

const logger = { info: () => undefined, warn: () => undefined };
const flush = () => new Promise((r) => setImmediate(r));
/** A valid (silent) 16-bit mono WAV of `n` samples, base64. */
const wav = (n = 16): string => {
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0);
  out.write('WAVEfmt ', 8);
  out.write('data', 36);
  return out.toString('base64');
};

describe('findPhrases', () => {
  it('ignores case, punctuation and accents', () => {
    expect(findPhrases('Yes, NYX!', ['yes nyx'])).toEqual([{ phrase: 'yes nyx', count: 1 }]);
    expect(findPhrases('merci, Nÿx', ['merci nyx'])).toEqual([{ phrase: 'merci nyx', count: 1 }]);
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

  it('finds a single word', () => {
    expect(findPhrases('Red. Red!', ['red'])).toEqual([{ phrase: 'red', count: 2 }]);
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
    expect(parseListenFor('red', undefined)).toEqual({ phrases: ['red'], timeoutMs: LISTEN_FOR_DEFAULT_MS, chunkSeconds: 3, background: false, once: false });
  });

  it('trims and de-duplicates phrases, and keeps a named desktop', () => {
    expect(parseListenFor([' a b ', 'a b', 'c'], { device: 'Tower' })).toMatchObject({ phrases: ['a b', 'c'], device: 'Tower' });
    expect(parseListenFor(['a'], { device: 'auto' }).device).toBeUndefined();
  });

  it('rejects bad phrases and options', () => {
    expect(() => parseListenFor([], {})).toThrow(/non-empty/);
    expect(() => parseListenFor([3], {})).toThrow(/string/);
    expect(() => parseListenFor(['...'], {})).toThrow(/no words/);
    expect(() => parseListenFor(['a'], { timeoutMs: LISTEN_FOR_MAX_MS + 1 })).toThrow(/background: true/);
    expect(() => parseListenFor(['a'], { chunkSeconds: 99 })).toThrow(/between/);
    expect(() => parseListenFor(['a'], { device: 'phone' })).toThrow(/desktop/);
  });

  it('allows half an hour in the background', () => {
    expect(parseListenFor(['a'], { background: true, timeoutMs: 1_800_000 }).timeoutMs).toBe(1_800_000);
  });
});

describe('VoiceListenService', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-listen-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function setup(transcripts: string[], opts: { speech?: boolean; noDevice?: boolean } = {}) {
    let clock = 0;
    const calls: Array<{ device: string; module: string; method: string; body: any }> = [];
    let n = 0;
    const gw = {
      call: async (device: string, module: string, method: string, body: any) => {
        calls.push({ device, module, method, body });
        if (method === 'stop') return true;
        clock += (body.args[0].seconds as number) * 1000;
        n++;
        return { wav: wav(), cursor: { epoch: 1, end: n * 100 } };
      },
    };
    const files: string[] = [];
    const speech = {
      available: opts.speech !== false,
      transcribe: async (file: string) => {
        files.push(file);
        expect(fs.existsSync(file)).toBe(true);
        return { text: transcripts.shift() ?? '', language: 'en', durationMs: 3000 };
      },
    };
    const presence = {
      pick: (ability: string, device?: string) => {
        expect(ability).toBe('listen');
        if (opts.noDevice) throw new RpError('CAPABILITY_FAILED', 'none', { reason: 'no-device', ability } as never);
        return { id: device === 'desktop' || device === undefined ? 'pc' : device, name: 'PC', kind: 'desktop' };
      },
    };
    const events: HostEvent[] = [];
    const service = new VoiceListenService({
      gateway: () => gw as never,
      presence: presence as never,
      speech,
      tmpDir: dir,
      emit: (e) => events.push(e),
      logger,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    });
    return { service, calls, events, files };
  }

  it('resolves on the first chunk with a hit, and lets the microphone go', async () => {
    const { service, calls, files } = setup(['hello there', 'okay red please']);
    const r = await service.start(parseListenFor(['red'], { timeoutMs: 20_000 }), 'p/nyx');
    expect(r).toMatchObject({ heard: 'red', text: 'okay red please', hits: [{ phrase: 'red', count: 1 }], device: 'pc' });
    const chunks = calls.filter((c) => c.method === 'chunk');
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.body.args[0]).toEqual({ seconds: 3 });
    // The second chunk starts where the first ended: no gap
    expect(chunks[1]!.body.args[0]).toEqual({ seconds: 3, from: { epoch: 1, end: 100 } });
    expect(chunks[0]!.body.context).toEqual({ packId: 'p', characterId: 'nyx' });
    expect(calls.at(-1)).toMatchObject({ module: 'listen', method: 'stop' });
    // No audio is kept
    expect(files.every((f) => !fs.existsSync(f))).toBe(true);
  });

  it('catches a phrase split across two chunks', async () => {
    const { service } = setup(['i said yes', 'nyx and then']);
    const r = (await service.start(parseListenFor(['yes nyx'], { timeoutMs: 20_000 }), 'p/nyx')) as { heard: string | null };
    expect(r.heard).toBe('yes nyx');
  });

  it('returns heard: null with everything heard at the timeout', async () => {
    const { service, calls } = setup(['one', 'two', 'three', 'four']);
    const r = await service.start(parseListenFor(['red'], { timeoutMs: 7_000 }), 'p/nyx');
    expect(r).toMatchObject({ heard: null, text: 'one two three', hits: [] });
    expect(calls.filter((c) => c.method === 'chunk').map((c) => c.body.args[0].seconds)).toEqual([3, 3, 1]);
  });

  it('fails without a speech engine or a desktop that can listen', async () => {
    await expect(setup([], { speech: false }).service.start(parseListenFor(['red'], {}), 'p/nyx')).rejects.toMatchObject({ details: { reason: 'no-speech' } });
    await expect(setup([], { noDevice: true }).service.start(parseListenFor(['red'], {}), 'p/nyx')).rejects.toMatchObject({ details: { reason: 'no-device' } });
  });

  it('raises voice-heard in the background until once, for that character only', async () => {
    const { service, events } = setup(['nothing', 'red', 'red again']);
    const r = (await service.start(parseListenFor(['red'], { background: true, once: true, timeoutMs: 60_000 }), 'p/nyx')) as { id: string };
    expect(r.id).toEqual(expect.any(String));
    for (let i = 0; i < 200 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 20; i++) await flush();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ name: 'voice-heard', data: { characterRef: 'p/nyx', id: r.id, heard: 'red', text: 'red', device: 'pc' } });
  });

  it('stopAll ends a foreground listen early', async () => {
    const { service } = setup(Array.from({ length: 200 }, () => 'quiet'));
    const pending = service.start(parseListenFor(['red'], { timeoutMs: 300_000 }), 'p/nyx');
    await flush();
    service.stopAll();
    await expect(pending).resolves.toMatchObject({ heard: null });
  });
});

describe('sdk.voice.listenFor through the voice handler', () => {
  const context = { packId: 'p', characterId: 'nyx', sessionId: 's' } as ActionContext;
  it('validates, starts and stops for the calling character', async () => {
    const seen: Array<[unknown, string]> = [];
    const handler = new ServerVoiceHandler({
      character: () => undefined,
      files: { packRoot: () => undefined, homeDir: () => '/tmp' },
      media: { moduleId: 'media', invoke: async () => undefined },
      listen: {
        start: async (opts, ref) => {
          seen.push([opts, ref]);
          return { id: 'x', timeoutMs: 1000, device: 'pc' };
        },
        stop: (ref, id) => ref === 'p/nyx' && id === 'x',
      },
    });
    await expect(handler.invoke('listenFor', [['red'], { background: true }] as Json[], context)).resolves.toMatchObject({ id: 'x' });
    expect(seen[0]![1]).toBe('p/nyx');
    await expect(handler.invoke('listenFor', [[]] as Json[], context)).rejects.toThrow(/non-empty/);
    await expect(handler.invoke('stopListening', ['x'], context)).resolves.toBe(true);
    await expect(handler.invoke('stopListening', [3], context)).rejects.toThrow(/string/);
  });
});
