import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, CharacterVoice, Json } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SpeechService } from './speech.js';
import { cleanDirection, sameWords, ServerVoiceHandler, splitEmotions, wavDurationMs, type DirectorRequest } from './voice.js';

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
let spoken: Array<{ text: string; out: string; seed?: number; temperature?: number; reference: string; parts: Array<{ text: string; reference: string }> }>;
let transcribed: Array<{ file: string; language?: string }>;
let media: Array<{ method: string; args: Json[] }>;
let slept: number[];
let available: boolean;

function handler(complete?: (sessionId: string, request: DirectorRequest) => Promise<string>): ServerVoiceHandler {
  const speech = {
    get available() {
      return available;
    },
    speak: async (parts: Array<{ text: string; reference: string }>, out: string, o: { seed?: number; temperature?: number }) => {
      spoken.push({ text: parts.map((p) => p.text).join(' | '), reference: parts[0]!.reference, parts, out, ...o });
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
    sleep: async (ms) => {
      slept.push(ms);
    },
    ...(complete ? { complete } : {}),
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
    expect(r).toEqual({ device: 'ph1', file: { path: rel, source: 'home' }, durationMs: 1500, text: 'Oh, that is hilarious! [chuckle]', emotions: ['default'] });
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

  it('fails with CAPABILITY_FAILED, saying what is missing, when the server cannot make this voice', async () => {
    const cases: Array<[() => void, string]> = [
      [() => (voice = undefined), 'has no voice'],
      [() => (voice = { reference: 'voice/luna.qvoice' }), 'not an audio recording'],
      [() => (voice = { reference: 'voice/missing.wav' }), 'not in the pack'],
      [() => (available = false), 'pnpm build:speech'],
    ];
    for (const [setUp, message] of cases) {
      setUp();
      await expect(handler().invoke('speak', ['Hi.'], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining(message) });
      voice = { reference: 'voice/luna.wav' };
      available = true;
    }
    await expect(handler().invoke('speak', ['Hi.', { voice: 'other-model' }], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('"other-model"') });
    expect(spoken).toEqual([]);
  });

  it('refuses empty and overlong text', async () => {
    await expect(handler().invoke('speak', ['  '], ctx)).rejects.toThrow('text to say');
    await expect(handler().invoke('speak', ['x'.repeat(2001)], ctx)).rejects.toThrow('2000');
  });

  it('stop closes what it is saying', async () => {
    const h = handler();
    await h.invoke('speak', ['Hi.'], ctx);
    await h.invoke('stop', [], ctx);
    expect(media.at(-1)).toEqual({ method: 'close', args: [{ id: 'phone-audio:ph1:p', kind: 'audio', device: 'ph1' }] });
  });

  it('has no listening: unknown methods fail with CAPABILITY_UNKNOWN', async () => {
    for (const method of ['listen', 'listenFor', 'stopListening']) {
      await expect(handler().invoke(method, [], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_UNKNOWN' });
    }
  });

  it('without a speech engine at all, speak and transcribe say so', async () => {
    const h = new ServerVoiceHandler({ character: () => ({ voice: { reference: 'voice/luna.wav' }, dir: charDir }), files: { packRoot: () => undefined, homeDir: () => home }, media: { moduleId: 'media', invoke: async () => undefined } });
    await expect(h.invoke('speak', ['Hi.'], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('pnpm build:speech') });
    await expect(h.invoke('transcribe', ['home:x.m4a'], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('no speech engine') });
    expect(await h.invoke('emotions', [], ctx)).toEqual([]);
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

describe('voice emotions', () => {
  const clip = (name: string) => path.join(charDir, 'voice', `${name}.wav`);
  beforeEach(() => {
    for (const m of ['happy', 'sad']) fs.writeFileSync(clip(m), wav(4000));
    voice = { reference: 'voice/luna.wav', emotions: { happy: 'voice/happy.wav', sad: 'voice/sad.wav' } };
  });

  it('says each stretch with the clip of its mood, into one line', async () => {
    const r = (await handler().invoke('speak', ['[emotion: sad] I missed you. [emotion: happy] But you are here! [emotion: default] Tea?'], ctx)) as Record<string, unknown>;
    expect(spoken).toHaveLength(1);
    expect(spoken[0]!.parts).toEqual([
      { text: 'I missed you.', reference: clip('sad') },
      { text: 'But you are here!', reference: clip('happy') },
      { text: 'Tea?', reference: clip('luna') },
    ]);
    expect(r.emotions).toEqual(['sad', 'happy', 'default']);
    expect(r.unknownEmotions).toBeUndefined();
  });

  it('starts in opts.emotion, and a new mood is a new clip', async () => {
    const h = handler();
    await h.invoke('speak', ['Hello.', { emotion: 'happy' }], ctx);
    await h.invoke('speak', ['Hello.', { emotion: 'sad' }], ctx);
    await h.invoke('speak', ['Hello.', { emotion: 'Happy' }], ctx);
    expect(spoken.map((s) => s.parts[0]!.reference)).toEqual([clip('happy'), clip('sad')]);
    expect(media).toHaveLength(3);
    expect(media[0]!.args[0]).toEqual(media[2]!.args[0]);
  });

  it('says a mood the character lacks in its own voice and names it', async () => {
    const r = (await handler().invoke('speak', ['[emotion: furious] No. [emotion: sad] Fine.'], ctx)) as Record<string, unknown>;
    expect(spoken[0]!.parts).toEqual([
      { text: 'No.', reference: clip('luna') },
      { text: 'Fine.', reference: clip('sad') },
    ]);
    expect(r.unknownEmotions).toEqual(['furious']);
  });

  it('merges neighbouring stretches in the same voice and refuses a line of markers only', async () => {
    await handler().invoke('speak', ['[emotion: sad] One. [emotion: sad] Two.'], ctx);
    expect(spoken[0]!.parts).toEqual([{ text: 'One. Two.', reference: clip('sad') }]);
    await expect(handler().invoke('speak', ['[emotion: sad]  '], ctx)).rejects.toThrow('text to say');
  });

  it('lists the moods', async () => {
    expect(await handler().invoke('emotions', [], ctx)).toEqual(['happy', 'sad']);
    voice = { reference: 'voice/luna.wav' };
    expect(await handler().invoke('emotions', [], ctx)).toEqual([]);
  });
});

describe('the voice director', () => {
  it('marks a plain line up with the session model before it is spoken', async () => {
    for (const m of ['happy', 'sad']) fs.writeFileSync(path.join(charDir, 'voice', `${m}.wav`), wav(4000));
    voice = { reference: 'voice/luna.wav', emotions: { happy: 'voice/happy.wav', sad: 'voice/sad.wav' } };
    const asked: Array<{ sessionId: string; request: DirectorRequest }> = [];
    const h = handler(async (sessionId, request) => {
      asked.push({ sessionId, request });
      return '"[emotion: sad] I missed you. [emotion: happy] But you\'re here now! [laugh]"';
    });
    const r = (await h.invoke('speak', ["I missed you. But you're here now!", { emotion: 'sad' }], ctx)) as Record<string, unknown>;
    expect(asked).toHaveLength(1);
    expect(asked[0]!.sessionId).toBe('s1');
    expect(asked[0]!.request.text).toBe("I missed you. But you're here now!");
    expect(asked[0]!.request.system).toContain('happy, sad');
    expect(asked[0]!.request.system).toContain('starts in "sad"');
    expect(asked[0]!.request.system).toContain('at least one sound tag');
    expect(spoken[0]!.parts.map((p) => p.text)).toEqual(['I missed you.', "But you're here now! [laugh]"]);
    expect(r.text).toBe("[emotion: sad] I missed you. [emotion: happy] But you're here now! [laugh]");
    expect(r.emotions).toEqual(['sad', 'happy']);
  });

  it('speaks the line as written when it already has tags, when asked not to direct, or when the director fails or rewrites it', async () => {
    let calls = 0;
    const tagged = handler(async () => {
      calls++;
      return 'x';
    });
    await tagged.invoke('speak', ['[sigh] Fine.'], ctx);
    await tagged.invoke('speak', ['Fine.', { direct: false }], ctx);
    expect(calls).toBe(0);
    await handler(async () => {
      throw new Error('offline');
    }).invoke('speak', ['Hello there.'], ctx);
    await handler(async () => 'Hi there [laugh]').invoke('speak', ['Hello again.'], ctx);
    expect(spoken.map((s) => s.text)).toEqual(['[sigh] Fine.', 'Fine.', 'Hello there.', 'Hello again.']);
  });

  it('drops tags the engine or the voice does not have', () => {
    expect(cleanDirection('[giggle] Hi [emotion: sad] there [whispering] you [emotion: smug] [Clear Throat] ok', ['sad'])).toBe(
      'Hi [emotion: sad] there [whispering] you [Clear Throat] ok',
    );
    expect(cleanDirection('```\n  \n```', [])).toBeUndefined();
    expect(sameWords('[laugh] Oh, you did NOT! Show me.', 'Oh you did not show me')).toBe(true);
    expect(sameWords('Oh you did not, show us', 'Oh you did not show me')).toBe(false);
    expect(sameWords('Oh stop [laugh] you are terrible. [sigh] Fine.', 'Oh stop hahaha you are terrible. *sighs* Fine.')).toBe(true);
    expect(sameWords('[chuckle] Come here.', '(laughs) Come here, lol')).toBe(true);
    expect(sameWords('Come here, said.', 'Come here, he said.')).toBe(false);
    expect(sameWords('there.', 'hi there.')).toBe(false);
  });
});

describe('splitEmotions', () => {
  it('cuts where the mood changes', () => {
    expect(splitEmotions('Hi. [emotion: sad]Bye [laugh] now. [ Emotion : HAPPY ] Yay', 'teasing')).toEqual([
      { text: 'Hi.', emotion: 'teasing' },
      { text: 'Bye [laugh] now.', emotion: 'sad' },
      { text: 'Yay', emotion: 'happy' },
    ]);
    expect(splitEmotions('[emotion: default] Plain.', 'sad')).toEqual([{ text: 'Plain.' }]);
    expect(splitEmotions('Just text.')).toEqual([{ text: 'Just text.' }]);
  });
});

describe('ServerVoiceHandler.render', () => {
  it('makes the same directed speech as speak, saves it in the home and plays nothing', async () => {
    for (const m of ['happy', 'sad']) fs.writeFileSync(path.join(charDir, 'voice', `${m}.wav`), wav(4000));
    voice = { reference: 'voice/luna.wav', emotions: { happy: 'voice/happy.wav', sad: 'voice/sad.wav' } };
    const h = handler(async () => '[emotion: sad] I missed you. [emotion: happy] Come home! [laugh]');
    const r = (await h.invoke('render', ['I missed you. Come home!', { emotion: 'sad' }], ctx)) as Record<string, unknown>;
    expect(media).toEqual([]);
    expect(spoken).toHaveLength(1);
    expect(spoken[0]!.parts.map((p) => p.text)).toEqual(['I missed you.', 'Come home! [laugh]']);
    const file = r.file as { path: string; source: string };
    expect(file.source).toBe('home');
    expect(file.path).toMatch(/^voice\/[0-9a-f]{20}\.wav$/);
    expect(fs.existsSync(path.join(home, file.path))).toBe(true);
    expect(r.durationMs).toBe(1500);
    expect(r.emotions).toEqual(['sad', 'happy']);
    expect(r.text).toBe('[emotion: sad] I missed you. [emotion: happy] Come home! [laugh]');
    expect(r).not.toHaveProperty('device');
  });

  it('shares the clip with speak, and fails like speak, naming render', async () => {
    const h = handler();
    const a = (await h.invoke('render', ['Hello.'], ctx)) as Record<string, unknown>;
    const b = (await h.invoke('speak', ['Hello.'], ctx)) as Record<string, unknown>;
    expect(spoken).toHaveLength(1);
    expect(a.file).toEqual(b.file);
    await expect(h.invoke('render', ['  '], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringContaining('sdk.voice.render') });
    voice = undefined;
    await expect(h.invoke('render', ['Hello.'], ctx)).rejects.toMatchObject({ code: 'CAPABILITY_FAILED', message: expect.stringContaining('sdk.voice.render: the character has no voice') });
  });
});
