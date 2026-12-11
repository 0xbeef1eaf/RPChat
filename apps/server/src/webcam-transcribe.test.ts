/**
 * `sdk.webcam.takeVideo({ transcribe, expect })`: the desktop records the clip, the server
 * transcribes it with its own speech engine (`RemoteDesktopHandler`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, Json } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClientGateway } from './gateway.js';
import { RemoteDesktopHandler } from './remote-handlers.js';

const ctx = { packId: 'pk', characterId: 'luna', sessionId: 's1', trigger: { kind: 'llm' } } as unknown as ActionContext;
const CLIP = { source: 'home', path: 'webcam/clip.mp4', kind: 'video', mime: 'video/mp4', bytes: 4, tags: ['webcam'] };

let home: string;
let calls: Array<{ module: string; method: string; args: Json[] }>;
let transcribed: string[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-webcam-stt-'));
  fs.mkdirSync(path.join(home, 'webcam'));
  fs.writeFileSync(path.join(home, 'webcam', 'clip.mp4'), 'clip');
  calls = [];
  transcribed = [];
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function webcam(transcribe?: (file: string) => Promise<string>): RemoteDesktopHandler {
  const gw = {
    callDesktop: async (module: string, method: string, body: { args: Json[] }) => {
      calls.push({ module, method, args: body.args });
      return CLIP;
    },
  } as unknown as ClientGateway;
  return new RemoteDesktopHandler({ moduleId: 'webcam', gateway: () => gw, homeDir: () => home, ...(transcribe ? { transcribe } : {}) });
}

const hearing = (text: string | Error) => async (file: string) => {
  transcribed.push(file);
  if (text instanceof Error) throw text;
  return text;
};

describe('webcam.takeVideo transcription on the server', () => {
  it('strips transcribe/expect before the desktop, transcribes the home clip and matches the phrase', async () => {
    const r = await webcam(hearing(' Um, I agree to every term. ')).invoke('takeVideo', [5, { expect: 'I agree to every term' }], ctx);
    expect(calls).toEqual([{ module: 'webcam', method: 'takeVideo', args: [5, {}] }]);
    expect(transcribed).toEqual([path.join(home, 'webcam', 'clip.mp4')]);
    expect(r).toEqual({ ...CLIP, transcript: 'Um, I agree to every term.', matched: true, matchScore: 1 });
  });

  it('transcribes without a match when only transcribe is set', async () => {
    const r = (await webcam(hearing('hello')).invoke('takeVideo', [3, { transcribe: true }], ctx)) as Record<string, unknown>;
    expect(r.transcript).toBe('hello');
    expect('matched' in r).toBe(false);
  });

  it('keeps the clip and explains when there is no speech engine or it fails', async () => {
    const none = (await webcam().invoke('takeVideo', [3, { expect: 'hi' }], ctx)) as Record<string, unknown>;
    expect(none).toMatchObject({ source: 'home', path: CLIP.path });
    expect(String(none.transcribeError)).toContain('pnpm build:speech');
    expect('transcript' in none || 'matched' in none).toBe(false);
    const failed = (await webcam(hearing(new Error('model missing'))).invoke('takeVideo', [3, { transcribe: true }], ctx)) as Record<string, unknown>;
    expect(String(failed.transcribeError)).toContain('Transcription failed: model missing');
  });

  it('leaves a plain clip alone and refuses a bad expect', async () => {
    const r = (await webcam(hearing('x')).invoke('takeVideo', [3], ctx)) as Record<string, unknown>;
    expect(r).toEqual(CLIP);
    expect(transcribed).toEqual([]);
    await expect(webcam(hearing('x')).invoke('takeVideo', [3, { expect: 5 }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});
