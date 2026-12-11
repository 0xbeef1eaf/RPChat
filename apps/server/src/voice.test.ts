import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, CharacterVoice, Json } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SpeechService } from './speech.js';
import { ServerVoiceHandler, wavDurationMs } from './voice.js';

const ctx = { packId: 'pk', characterId: 'luna', sessionId: 's1', trigger: { kind: 'llm' } } as unknown as ActionContext;

/** A 16-bit mono wav of `ms` silence at 24 kHz. */
function wav(ms: number): Buffer {
  const samples = Math.round((24000 * ms) / 1000);
  const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + samples * 2, 4);
  b.write('WAVEfmt ', 8, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(24000, 24);
  b.writeUInt32LE(48000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(samples * 2, 40);
  return b;
}

let dir: string;
let charDir: string;
let home: string;
let voice: CharacterVoice | undefined;
let spoken: Array<{ text: string; out: string; seed?: number; temperature?: number; reference: string }>;
let transcribed: Array<{ file: string; language?: string }>;
let media: Array<{ method: string; args: Json[] }>;
let desktop: Array<{ method: string; args: Json[] }>;
let slept: number[];
let available: boolean;

function handler(): ServerVoiceHandler {
  const speech = {
    get available() {
      return available;
    },
    speak: async (text: string, out: string, o: { reference: string; seed?: number; temperature?: number }) => {
      spoken.push({ text, out, ...o });
      fs.writeFileSync(out, wav(1500));
      return { file: out, durationMs: 1500, sampleRate: 24000 };
    },
    transcribe: async (file: string, o: { language?: string } = {}) => {
      transcribed.push({ file, ...o });
      return { text: 'hello there', language: 'en', durationMs: 800 };
    },
  } as unknown as SpeechService;
  const recorder = (log: Array<{ method: string; args: Json[] }>, answer: (method: string) => Json | void): CapabilityHandler => ({
    moduleId: 'x',
    invoke: async (method: string, args: Json[] = []) => {
      log.push({ method, args });
      return answer(method);
    },
  });
  return new ServerVoiceHandler({
    speech,
    character: (ref) => (ref === 'pk/luna' ? { ...(voice ? { voice } : {}), dir: charDir } : undefined),
    files: { packRoot: () => path.join(dir, 'pack'), homeDir: () => home },
    media: recorder(media, (m) => (m === 'playAudio' ? { id: 'phone-audio:ph1:p', kind: 'audio', device: 'ph1' } : undefined)),
    desktop: recorder(desktop, () => ({ fromDesktop: true })),
    sleep: async (ms) => {
      slept.push(ms);
    },
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-voice-'));
  charDir = path.join(dir, 'pack', 'characters', 'luna');
  home = path.join(dir, 'home');
  fs.mkdirSync(path.join(charDir, 'voice'), { recursive: true });
  fs.writeFileSync(path.join(charDir, 'voice', 'luna.wav'), wav(5000));
  voice = { reference: 'voice/luna.wav' };
  spoken = [];
  transcribed = [];
  media = [];
  desktop = [];
  slept = [];
  available = true;
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('ServerVoiceHandler.speak', () => {
  it("makes the line in the character's voice, saves it in the home and plays it where the user is", async () => {
    const h = handler();
    const r = await h.invoke('speak', ['Oh, that is hilarious! [chuckle]'], ctx);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toMatchObject({ text: 'Oh, that is hilarious! [chuckle]', reference: path.join(charDir, 'voice', 'luna.wav'), seed: 0 });
    expect(spoken[0]!.out.startsWith(path.join(home, 'voice') + path.sep)).toBe(true);
    const rel = path.relative(home, spoken[0]!.out).split(path.sep).join('/');
    expect(media).toEqual([{ method: 'playAudio', args: [{ path: rel, source: 'home' }, {}] }]);
    expect(r).toEqual({ device: 'ph1', file: { path: rel, source: 'home' }, durationMs: 1500 });
    expect(desktop).toEqual([]);
  });

  it('says the same line again from the saved clip, and honours device and wait', async () => {
    const h = handler();
    await h.invoke('speak', ['Again.'], ctx);
    await h.invoke('speak', ['Again.', { device: 'desktop', wait: true }], ctx);
    expect(spoken).toHaveLength(1);
    expect(media[1]!.args[1]).toEqual({ device: 'desktop' });
    expect(slept).toEqual([1750]);
  });

  it("uses the character's seed and temperature; a new seed is a new clip", async () => {
    voice = { reference: 'voice/luna.wav', seed: 42, temperature: 0.6 };
    const h = handler();
    await h.invoke('speak', ['Hi.'], ctx);
    voice = { reference: 'voice/luna.wav', seed: 43 };
    await h.invoke('speak', ['Hi.'], ctx);
    expect(spoken.map((s) => [s.seed, s.temperature])).toEqual([
      [42, 0.6],
      [43, undefined],
    ]);
    expect(spoken[0]!.out).not.toBe(spoken[1]!.out);
  });

  it('goes to a desktop when the server cannot make this voice', async () => {
    const cases: Array<() => void> = [
      () => (voice = undefined),
      () => (voice = { reference: 'voice/luna.qvoice' }),
      () => (voice = { reference: 'voice/missing.wav' }),
      () => (available = false),
    ];
    for (const setUp of cases) {
      setUp();
      expect(await handler().invoke('speak', ['Hi.'], ctx)).toEqual({ fromDesktop: true });
      voice = { reference: 'voice/luna.wav' };
      available = true;
    }
    expect(await handler().invoke('speak', ['Hi.', { voice: 'other-model' }], ctx)).toEqual({ fromDesktop: true });
    expect(spoken).toEqual([]);
    expect(desktop).toHaveLength(5);
  });

  it('refuses empty and overlong text', async () => {
    await expect(handler().invoke('speak', ['  '], ctx)).rejects.toThrow('text to say');
    await expect(handler().invoke('speak', ['x'.repeat(2001)], ctx)).rejects.toThrow('2000');
  });

  it('stop closes what it is saying and tells the desktop', async () => {
    const h = handler();
    await h.invoke('speak', ['Hi.'], ctx);
    await h.invoke('stop', [], ctx);
    expect(media.at(-1)).toEqual({ method: 'close', args: [{ id: 'phone-audio:ph1:p', kind: 'audio', device: 'ph1' }] });
    expect(desktop).toEqual([{ method: 'stop', args: [] }]);
  });

  it('leaves listening to the desktop', async () => {
    await handler().invoke('listenFor', [['yes']], ctx);
    expect(desktop).toEqual([{ method: 'listenFor', args: [['yes']] }]);
  });
});

describe('ServerVoiceHandler.transcribe', () => {
  it('transcribes a home file, as an AssetRef or "home:<path>"', async () => {
    fs.mkdirSync(path.join(home, 'companion'), { recursive: true });
    fs.writeFileSync(path.join(home, 'companion', 'n.m4a'), 'x');
    const h = handler();
    expect(await h.invoke('transcribe', [{ source: 'home', path: 'companion/n.m4a' }], ctx)).toEqual({ text: 'hello there', language: 'en', durationMs: 800 });
    await h.invoke('transcribe', ['home:companion/n.m4a', { language: 'de' }], ctx);
    expect(transcribed).toEqual([{ file: path.join(home, 'companion', 'n.m4a') }, { file: path.join(home, 'companion', 'n.m4a'), language: 'de' }]);
  });

  it('refuses missing files, paths out of the home, and a server without speech', async () => {
    const h = handler();
    await expect(h.invoke('transcribe', ['home:nope.m4a'], ctx)).rejects.toThrow('not a file');
    await expect(h.invoke('transcribe', ['home:../../etc/passwd'], ctx)).rejects.toThrow('leaves the character home');
    available = false;
    await expect(handler().invoke('transcribe', ['home:nope.m4a'], ctx)).rejects.toThrow('no speech engine');
  });
});

it('wavDurationMs reads the header', async () => {
  const f = path.join(dir, 'a.wav');
  fs.writeFileSync(f, wav(2500));
  expect(await wavDurationMs(f)).toBe(2500);
  fs.writeFileSync(f, 'not a wav');
  expect(await wavDurationMs(f)).toBe(0);
});
