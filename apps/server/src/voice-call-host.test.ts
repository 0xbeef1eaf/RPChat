/**
 * The server's side of a call (voice-call-host.ts): lines are made like `sdk.voice.speak` and not
 * kept, turns carry the call notes, and `sdk.voice.call` / `endCall` reach the call service.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SpeechService } from './speech.js';
import { CALL_TURN_NOTE, CALL_VIA, callHostDeps } from './voice-call-host.js';
import { ServerVoiceHandler } from './voice.js';

let dir: string;
let charDir: string;
let home: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-callhost-'));
  charDir = path.join(dir, 'char');
  home = path.join(dir, 'home');
  fs.mkdirSync(charDir, { recursive: true });
  fs.writeFileSync(path.join(charDir, 'voice.wav'), 'RIFF');
  fs.writeFileSync(path.join(charDir, 'avatar.png'), Buffer.from([1, 2, 3]));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function host(withVoice = true) {
  const spoken: string[] = [];
  const turns: Array<{ text: string; opts: unknown }> = [];
  const speech = {
    available: true,
    speak: async (parts: Array<{ text: string }>, out: string) => {
      spoken.push(parts.map((p) => p.text).join(' '));
      fs.writeFileSync(out, Buffer.from('RIFF-made'));
      return { file: out, durationMs: 1200, sampleRate: 24000 };
    },
    transcribe: async () => ({ text: '', durationMs: 0 }),
  } as unknown as SpeechService;
  const deps = callHostDeps({
    speech,
    character: () => ({ dir: charDir, ...(withVoice ? { voice: { reference: 'voice.wav' } } : {}) }),
    characterName: () => 'Luna',
    avatarFile: () => path.join(charDir, 'avatar.png'),
    files: { packRoot: () => dir, homeDir: () => home },
    chat: {
      callTurn: async (_s, text, opts) => {
        turns.push({ text, opts });
        return 'ok';
      },
      callLine: async () => undefined,
    },
  });
  return { deps, spoken, turns };
}

describe('callHostDeps', () => {
  it('makes a line like speak, hands it over and keeps nothing', async () => {
    const { deps, spoken } = host();
    const got = await deps.synthesize('Hello you.', { characterRef: 'pk/luna', sessionId: 's1' });
    expect(spoken).toEqual(['Hello you.']);
    expect(got.wav.toString()).toBe('RIFF-made');
    expect(fs.readdirSync(path.join(home, 'voice'))).toEqual([]);
  });

  it('refuses a character without a voice, and gives name and picture', () => {
    expect(() => host(false).deps.checkVoice('pk/luna', 's1')).toThrow(expect.objectContaining({ details: { reason: 'no-voice' } }));
    expect(host().deps.character('pk/luna')).toEqual({ name: 'Luna', picture: 'data:image/png;base64,AQID' });
  });

  it('runs turns with the call note first and the pack note after', async () => {
    const { deps, turns } = host();
    const signal = new AbortController().signal;
    await deps.turn('s1', 'hi', { note: 'Be sweet.', signal });
    expect(turns).toEqual([{ text: 'hi', opts: { via: CALL_VIA, turnNotes: [CALL_TURN_NOTE, 'Be sweet.'], signal } }]);
  });
});

describe('sdk.voice.call / endCall', () => {
  it('reach the call service with the caller', async () => {
    const seen: unknown[] = [];
    const media: CapabilityHandler = { moduleId: 'media', invoke: async () => undefined };
    const voice = new ServerVoiceHandler({
      character: () => undefined,
      files: { packRoot: () => dir, homeDir: () => home },
      media,
      calls: {
        start: (opts, ref, sessionId) => {
          seen.push({ opts, ref, sessionId });
          return { callId: 'c1', device: 'ph1' };
        },
        end: (ref, id) => ref === 'pk/luna' && id === 'c1',
      },
    });
    const ctx = { packId: 'pk', characterId: 'luna', sessionId: 's1', trigger: { kind: 'llm' } } as unknown as ActionContext;
    expect(await voice.invoke('call', [{ opening: 'Hi', maxMinutes: 50 }] as Json[], ctx)).toEqual({ callId: 'c1', device: 'ph1' });
    expect(seen).toEqual([{ opts: { opening: 'Hi', maxMinutes: 30 }, ref: 'pk/luna', sessionId: 's1' }]);
    expect(await voice.invoke('endCall', ['c1'], ctx)).toBe(true);
    await expect(voice.invoke('endCall', [], ctx)).rejects.toThrow(/callId/);
  });
});
