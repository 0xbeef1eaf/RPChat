import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SpeechService } from './speech.js';

/** A stand-in for rp-speech that speaks the same protocol. */
const FAKE = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const version = Number(process.env.FAKE_VERSION || 2);
console.log(JSON.stringify({ ready: true, version }));
console.error('[speech] fake engine up, models in ' + process.env.RP_SPEECH_MODELS);
rl.on('line', (line) => {
  const req = JSON.parse(line);
  const answer = (body) => console.log(JSON.stringify({ id: req.id, ...body }));
  if (req.op === 'crash') process.exit(3);
  if (req.op === 'transcribe') {
    if (req.file.endsWith('.bad')) return answer({ ok: false, error: 'cannot decode ' + req.file });
    return answer({ ok: true, text: 'heard ' + require('node:path').basename(req.file), language: req.language ?? null, durationMs: 1200 });
  }
  if (req.op === 'speak') {
    require('node:fs').writeFileSync(req.out, 'wav:' + req.parts.map((p) => p.text + '@' + p.reference).join('|') + ':' + req.seed);
    return answer({ ok: true, file: req.out, durationMs: 900, sampleRate: 24000 });
  }
  if (req.op === 'hang') return;
  answer({ ok: true });
});
`;

let dir: string;
let script: string;
const services: SpeechService[] = [];

function service(extra: Partial<ConstructorParameters<typeof SpeechService>[0]> = {}): SpeechService {
  const s = new SpeechService({ modelsDir: path.join(dir, 'models'), command: [process.execPath, script], ...extra });
  services.push(s);
  return s;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-speech-'));
  script = path.join(dir, 'fake.cjs');
  fs.writeFileSync(script, FAKE);
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.stop()));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('SpeechService', () => {
  it('transcribes and speaks through the engine, one process for both', async () => {
    const lines: string[] = [];
    const s = service({ logger: { info: (m) => lines.push(m), warn: (m) => lines.push(m) } });
    expect(s.available).toBe(true);
    const t = await s.transcribe('/x/note.m4a', { language: 'en' });
    expect(t).toEqual({ text: 'heard note.m4a', language: 'en', durationMs: 1200 });
    const out = path.join(dir, 'line.wav');
    const spoken = await s.speak([{ text: 'Hello [chuckle]', reference: '/x/ref.wav' }, { text: 'Bye.', reference: '/x/sad.wav' }], out, { seed: 7 });
    expect(spoken).toEqual({ file: out, durationMs: 900, sampleRate: 24000 });
    expect(fs.readFileSync(out, 'utf8')).toBe('wav:Hello [chuckle]@/x/ref.wav|Bye.@/x/sad.wav:7');
    expect(lines.filter((l) => l.includes('fake engine up'))).toHaveLength(1);
    expect(lines.join('\n')).toContain(path.join(dir, 'models'));
  });

  it("passes the engine's errors on", async () => {
    await expect(service().transcribe('/x/a.bad')).rejects.toThrow('cannot decode /x/a.bad');
  });

  it('fails what is in flight when the engine dies, and starts it again', async () => {
    const s = service();
    await expect((s as unknown as { request(b: object): Promise<unknown> }).request({ op: 'crash' })).rejects.toThrow('stopped');
    await expect(s.transcribe('/x/again.wav')).resolves.toMatchObject({ text: 'heard again.wav' });
  });

  it('refuses an engine of another protocol version', async () => {
    const s = service({ env: { FAKE_VERSION: '1' } });
    await expect(s.transcribe('/x/a.wav')).rejects.toThrow('protocol 1');
  });

  it('times a stuck request out and recovers', async () => {
    const s = service({ requestTimeoutMs: 300 });
    await expect((s as unknown as { request(b: object): Promise<unknown> }).request({ op: 'hang' })).rejects.toThrow('timed out');
    await expect(s.transcribe('/x/b.wav')).resolves.toMatchObject({ text: 'heard b.wav' });
  });

  it('stops when idle and comes back on the next request', async () => {
    const s = service({ idleMs: 50 });
    await s.transcribe('/x/1.wav');
    await new Promise((r) => setTimeout(r, 300));
    expect((s as unknown as { child?: unknown }).child).toBeUndefined();
    await expect(s.transcribe('/x/2.wav')).resolves.toMatchObject({ text: 'heard 2.wav' });
  });

  it('says what is missing without a binary', async () => {
    const s = new SpeechService({ modelsDir: dir, binary: path.join(dir, 'nope') });
    if (s.available) return; // an rp-speech elsewhere (RP_SPEECH_BIN, PATH) is found instead
    await expect(s.transcribe('/x/a.wav')).rejects.toThrow('pnpm build:speech');
  });
});
