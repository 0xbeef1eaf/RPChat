/**
 * `sdk.voice.call` on the server: the call loop against a fake device (rings, streams made-up
 * microphone audio, plays), fake speech and fake timers. No microphone, speaker or model is used.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HostEvent, StatusDevice } from '@rp/shared';
import { RpError } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CALL_DEFAULT_MINUTES,
  CALL_MAX_MINUTES,
  CALL_RING_MS,
  UtteranceDetector,
  VoiceCallService,
  parseCallOptions,
  pcmWav,
  spokenText,
  type VoiceCallDeps,
} from './voice-call.js';

const RATE = 16_000;
const REF = 'pk/luna';
const flush = async (rounds = 20) => {
  // Real time too: the utterances go through the file system.
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 2));
};

/** `ms` of a steady tone loud enough to be speech. */
function voice(ms: number, amp = 0.2): Int16Array {
  const n = Math.round((RATE * ms) / 1000);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(Math.sin(i / 3) * amp * 32767);
  return out;
}
const silence = (ms: number) => new Int16Array(Math.round((RATE * ms) / 1000));
const b64 = (pcm: Int16Array) => Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');

function fakeTimers() {
  const timers = new Set<{ at: number; fn: () => void }>();
  let now = 1_000_000;
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const t = { at: now + ms, fn };
      timers.add(t);
      return { cancel: () => timers.delete(t) };
    },
    advance: (ms: number) => {
      now += ms;
      for (const t of [...timers].sort((a, b) => a.at - b.at)) {
        if (t.at <= now && timers.delete(t)) t.fn();
      }
    },
  };
}

/** A device that rings, hands out queued microphone audio one `listen` at a time and plays. */
function fakeDevice() {
  const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
  let ring: { resolve(v: unknown): void; reject(e: unknown): void } | undefined;
  const audio: Array<Record<string, unknown>> = [];
  let waiting: ((v: unknown) => void) | undefined;
  const give = (answer: Record<string, unknown>) => {
    if (waiting) {
      const w = waiting;
      waiting = undefined;
      w(answer);
    } else audio.push(answer);
  };
  return {
    calls,
    methods: () => calls.map((c) => c.method).filter((m) => m !== 'listen'),
    answer: () => ring?.resolve({ answered: true }),
    decline: () => ring?.resolve({ answered: false }),
    say: (pcm: Int16Array) => give({ pcm: b64(pcm), sampleRate: RATE }),
    hangUp: () => give({ hungUp: true }),
    gateway: {
      call: (_device: string, ability: string, method: string, payload: Record<string, unknown> = {}) => {
        expect(ability).toBe('voice-call');
        calls.push({ method, payload });
        if (method === 'ring') return new Promise((resolve, reject) => (ring = { resolve, reject }));
        if (method === 'listen') {
          const next = audio.shift();
          if (next) return Promise.resolve(next);
          return new Promise((resolve) => (waiting = resolve));
        }
        if (method === 'end') give({});
        return Promise.resolve(true);
      },
    },
  };
}

const phone: StatusDevice = { id: 'ph1', name: 'Pixel', kind: 'phone', online: true, lastSeen: null, active: true, idleMs: 0, screen: 'on', chatOpen: false, can: ['voice-call'] };

let dir: string;
let device: ReturnType<typeof fakeDevice>;
let timers: ReturnType<typeof fakeTimers>;
let events: HostEvent[];
let heardFiles: string[];
let transcripts: string[];
let turns: Array<{ sessionId: string; text: string; note?: string; signal: AbortSignal }>;
let replies: Array<string | 'hang'>;
let said: string[];
let driving: boolean;
let pick: () => StatusDevice;

function service(over: Partial<VoiceCallDeps> = {}): VoiceCallService {
  return new VoiceCallService({
    gateway: () => device.gateway as never,
    presence: {
      pick: () => pick(),
      status: () => ({ user: { driving } }) as never,
    },
    speech: {
      available: true,
      transcribe: async (file: string) => {
        expect(fs.existsSync(file)).toBe(true);
        heardFiles.push(file);
        return { text: transcripts.shift() ?? '', language: 'en', durationMs: 0 };
      },
    },
    checkVoice: () => undefined,
    synthesize: async (text) => ({ wav: Buffer.from(`wav:${text}`), durationMs: 1000 }),
    turn: (sessionId, text, opts) => {
      turns.push({ sessionId, text, ...(opts.note ? { note: opts.note } : {}), signal: opts.signal });
      const r = replies.shift() ?? '';
      if (r === 'hang') return new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(new Error('aborted'))));
      return Promise.resolve(r);
    },
    said: async (_s, text) => {
      said.push(text);
    },
    character: () => ({ name: 'Luna', picture: 'data:image/png;base64,AA==' }),
    tmpDir: path.join(dir, 'tmp'),
    emit: (e) => events.push(e),
    logger: { info: () => undefined, warn: () => undefined },
    now: timers.now,
    setTimer: timers.setTimer,
    ...over,
  });
}

/** The user says something: speech, then the pause that ends it. */
async function utter(ms = 600) {
  device.say(voice(ms));
  device.say(silence(800));
  await flush();
}

const named = (name: string) => events.filter((e) => e.name === name).map((e) => e.data as Record<string, unknown>);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-call-'));
  device = fakeDevice();
  timers = fakeTimers();
  events = [];
  heardFiles = [];
  transcripts = [];
  turns = [];
  replies = [];
  said = [];
  driving = false;
  pick = () => phone;
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseCallOptions', () => {
  it('fills in the defaults and caps maxMinutes', () => {
    expect(parseCallOptions(undefined)).toEqual({ maxMinutes: CALL_DEFAULT_MINUTES });
    expect(parseCallOptions({ maxMinutes: 99, opening: ' Hi ', note: 'n', device: 'auto' })).toEqual({ maxMinutes: CALL_MAX_MINUTES, opening: 'Hi', note: 'n' });
    expect(parseCallOptions({ device: 'phone' })).toMatchObject({ device: 'phone' });
    expect(() => parseCallOptions({ maxMinutes: 0 })).toThrow(/maxMinutes/);
    expect(() => parseCallOptions({ note: 'x'.repeat(1001) })).toThrow(/note/);
    expect(() => parseCallOptions('call me')).toThrow(/options object/);
  });
});

describe('UtteranceDetector', () => {
  it('finds an utterance after its pause, ignores silence and drops a click', () => {
    const d = new UtteranceDetector(RATE);
    expect(d.push(silence(1000))).toEqual([]);
    expect(d.push(voice(40))).toEqual([]); // a click: too short to start
    const ev = [...d.push(voice(500)), ...d.push(silence(800))];
    expect(ev.map((e) => e.kind)).toEqual(['start', 'end']);
    const end = ev[1] as { kind: 'end'; pcm: Int16Array };
    // the pre-roll and the pause are in it
    expect(end.pcm.length / RATE).toBeGreaterThan(1);
    expect(d.inSpeech).toBe(false);
  });

  it('cuts a very long utterance without a pause', () => {
    const d = new UtteranceDetector(RATE);
    const ev = d.push(voice(31_000));
    expect(ev.map((e) => e.kind)).toEqual(['start', 'end', 'start']) // and the talk goes on in a new one;
  });

  it('writes a 16-bit mono wav', () => {
    const wav = pcmWav(new Int16Array([1, -1]), RATE);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(24)).toBe(RATE);
    expect(wav.length).toBe(48);
  });
});

describe('spokenText', () => {
  it('drops markup and cuts a long reply at a sentence', () => {
    expect(spokenText('Hi _there_ ```code``` you.')).toBe('Hi there you.');
    const long = `${'Word word word. '.repeat(200)}`;
    const s = spokenText(long);
    expect(s.length).toBeLessThanOrEqual(2000);
    expect(s.endsWith('.')).toBe(true);
  });
});

describe('VoiceCallService', () => {
  it('rings, opens, hears, answers, and reports the transcript when the user hangs up', async () => {
    const calls = service();
    transcripts = ['hello there'];
    replies = ['Hey you.'];
    const { callId, device: on } = calls.start(parseCallOptions({ opening: 'Hi, it is me.', note: 'Be sweet.' }), REF, 's1');
    expect(on).toBe('ph1');
    await flush();
    expect(device.calls[0]).toMatchObject({ method: 'ring', payload: { callId, characterRef: REF, name: 'Luna', picture: 'data:image/png;base64,AA==', timeoutMs: CALL_RING_MS } });
    expect(calls.active()).toMatchObject({ callId, phase: 'ringing' });

    device.answer();
    await flush();
    expect(named('voice-call-answered')).toEqual([{ characterRef: REF, callId, device: 'ph1' }]);
    expect(said).toEqual(['Hi, it is me.']);
    const play = device.calls.find((c) => c.method === 'play')!;
    expect(Buffer.from(play.payload.wav as string, 'base64').toString()).toBe('wav:Hi, it is me.');
    timers.advance(1300); // the opening has been heard

    await utter();
    expect(turns.map((t) => ({ sessionId: t.sessionId, text: t.text, note: t.note }))).toEqual([{ sessionId: 's1', text: 'hello there', note: 'Be sweet.' }]);
    expect(device.calls.filter((c) => c.method === 'play')).toHaveLength(2);
    // The utterance was written for the speech engine and deleted at once.
    expect(heardFiles).toHaveLength(1);
    expect(fs.existsSync(heardFiles[0]!)).toBe(false);
    expect(fs.readdirSync(path.join(dir, 'tmp'))).toEqual([]);

    timers.advance(30_000);
    device.hangUp();
    await flush();
    const [ended] = named('voice-call-ended');
    expect(ended).toMatchObject({ characterRef: REF, callId, device: 'ph1', reason: 'hung-up', seconds: 31 });
    expect((ended!.transcript as Array<{ who: string; text: string }>).map(({ who, text }) => ({ who, text }))).toEqual([
      { who: 'character', text: 'Hi, it is me.' },
      { who: 'user', text: 'hello there' },
      { who: 'character', text: 'Hey you.' },
    ]);
    expect(calls.active()).toBeUndefined();
    // A phone gets plain arguments with the character; a hung-up call is not told to end again.
    expect(device.calls[0]!.payload).not.toHaveProperty('args');
    expect(device.methods()).toEqual(['ring', 'play', 'play']);
  });

  it('a declined call only raises voice-call-declined and frees the line', async () => {
    const calls = service();
    const { callId } = calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    device.decline();
    await flush();
    expect(named('voice-call-declined')).toEqual([{ characterRef: REF, callId, device: 'ph1', reason: 'declined' }]);
    expect(named('voice-call-answered')).toEqual([]);
    expect(turns).toEqual([]);
    expect(calls.active()).toBeUndefined();
    expect(() => calls.start(parseCallOptions({}), REF, 's1')).not.toThrow();
  });

  it('stops ringing after 45 s and dismisses the incoming call', async () => {
    const calls = service();
    calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    timers.advance(CALL_RING_MS);
    await flush();
    expect(named('voice-call-declined')[0]).toMatchObject({ reason: 'unanswered' });
    expect(device.methods()).toEqual(['ring', 'end']);
  });

  it('refuses a second call, a driving user, a server without speech, and passes no-device on', () => {
    const calls = service();
    calls.start(parseCallOptions({}), REF, 's1');
    expect(() => calls.start(parseCallOptions({}), 'pk/other', 's2')).toThrow(expect.objectContaining({ code: 'CAPABILITY_FAILED', details: { reason: 'busy' } }));

    driving = true;
    expect(() => service().start(parseCallOptions({}), REF, 's1')).toThrow(expect.objectContaining({ details: { reason: 'driving' } }));
    driving = false;
    pick = () => {
      throw new RpError('CAPABILITY_FAILED', 'No device can do "voice-call" right now', { reason: 'no-device', ability: 'voice-call', devices: [{ id: 'ph1', why: 'driving' }] } as never);
    };
    expect(() => service().start(parseCallOptions({}), REF, 's1')).toThrow(expect.objectContaining({ details: { reason: 'driving' } }));
    pick = () => {
      throw new RpError('CAPABILITY_FAILED', 'No device can do "voice-call" right now', { reason: 'no-device', ability: 'voice-call', devices: [] } as never);
    };
    expect(() => service().start(parseCallOptions({}), REF, 's1')).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: 'no-device' }) }));
    expect(() => service({ speech: { available: false, transcribe: async () => ({ text: '', durationMs: 0 }) } }).start(parseCallOptions({}), REF, 's1')).toThrow(
      expect.objectContaining({ details: { reason: 'no-speech' } }),
    );
  });

  it('cancels a reply being written when the user talks over it, and answers the new words', async () => {
    const calls = service();
    transcripts = ['first', 'actually wait'];
    replies = ['hang', 'Okay.'];
    calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    device.answer();
    await flush();
    await utter();
    expect(turns).toHaveLength(1);
    expect(calls.active()?.phase).toBe('thinking');
    await utter();
    expect(turns[0]!.signal.aborted).toBe(true);
    expect(turns.map((t) => t.text)).toEqual(['first', 'actually wait']);
    expect(device.calls.filter((c) => c.method === 'play').map((c) => Buffer.from(c.payload.wav as string, 'base64').toString())).toEqual(['wav:Okay.']);
  });

  it('stops playback when the user talks while she speaks', async () => {
    const calls = service();
    transcripts = ['hi', 'shh'];
    replies = ['A long story about my day.', ''];
    calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    device.answer();
    await flush();
    await utter();
    expect(calls.active()?.phase).toBe('speaking');
    device.say(voice(300));
    await flush();
    expect(device.methods()).toEqual(['ring', 'play', 'stop']);
    expect(calls.active()?.phase).toBe('listening');
  });

  it("ends on the user's Stop, on endCall by the caller only, and at the time limit", async () => {
    let calls = service();
    let { callId } = calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    device.answer();
    await flush();
    calls.stopAll();
    await flush();
    expect(named('voice-call-ended')[0]).toMatchObject({ callId, reason: 'stopped' });
    expect(device.methods()).toContain('end');

    device = fakeDevice();
    calls = service();
    ({ callId } = calls.start(parseCallOptions({}), REF, 's1'));
    await flush();
    device.answer();
    await flush();
    expect(calls.end('pk/other', callId)).toBe(false);
    expect(calls.end(REF, callId)).toBe(true);
    await flush();
    expect(named('voice-call-ended')[1]).toMatchObject({ callId, reason: 'ended' });

    device = fakeDevice();
    calls = service();
    ({ callId } = calls.start(parseCallOptions({ maxMinutes: 2 }), REF, 's1'));
    await flush();
    device.answer();
    await flush();
    timers.advance(2 * 60_000);
    await flush();
    expect(named('voice-call-ended')[2]).toMatchObject({ callId, reason: 'time-limit', seconds: 120 });
  });

  it('a Stop while it rings declines it as stopped', async () => {
    const calls = service();
    calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    calls.stopAll();
    await flush();
    device.answer();
    await flush();
    expect(named('voice-call-declined')[0]).toMatchObject({ reason: 'stopped' });
    expect(named('voice-call-answered')).toEqual([]);
  });

  it('ends when the user starts driving', async () => {
    const calls = service();
    calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    device.answer();
    await flush();
    driving = true;
    for (let i = 0; i < 10; i++) device.say(silence(300));
    await flush();
    expect(named('voice-call-ended')[0]).toMatchObject({ reason: 'driving' });
  });

  it('wraps a desktop call in args and context', async () => {
    pick = () => ({ ...phone, id: 'pc', kind: 'desktop' });
    const calls = service();
    calls.start(parseCallOptions({}), REF, 's1');
    await flush();
    expect(device.calls[0]!.payload).toMatchObject({ args: [{ characterRef: REF, name: 'Luna' }], context: { packId: 'pk', characterId: 'luna', sessionId: 's1' } });
  });
});
