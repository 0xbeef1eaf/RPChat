import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionContext } from '@rp/shared';
import { RpError } from '@rp/shared';
import type { Recording, RecordRequest } from './recorder.js';
import { RecorderHandler, parseRecordArgs, randomAlnum, recordingName } from './recorder.js';
import { encodeWav } from './wav.js';

const context: ActionContext = {
  packId: 'com.x.p',
  characterId: 'luna',
  sessionId: 's1',
  packRoot: '/nowhere',
  trigger: { kind: 'sandbox', runId: 'r' },
};

const errorOf = async (p: Promise<unknown>): Promise<RpError> => {
  try {
    await p;
  } catch (err) {
    return err as RpError;
  }
  throw new Error('expected a rejection');
};

describe('RecorderHandler', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-recorder-'));
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  const make = (openWindow: (r: RecordRequest) => Promise<Recording | null>, extra: Partial<ConstructorParameters<typeof RecorderHandler>[0]> = {}) => {
    const upload = vi.fn(async () => undefined);
    const handler = new RecorderHandler({
      openWindow,
      homeDir: (charRef) => path.join(home, encodeURIComponent(charRef)),
      upload,
      now: () => new Date('2026-12-11T10:20:30.456Z'),
      randomId: () => 'ab12cd34',
      ...extra,
    });
    return { handler, upload };
  };

  it('saves the recording into the home cache, uploads it and answers an AssetRef', async () => {
    const wav = encodeWav(new Float32Array(16_000), 16_000);
    const openWindow = vi.fn(async () => ({ wav, durationMs: 1000 }));
    const { handler, upload } = make(openWindow);
    const result = await handler.invoke('record', [{ reason: 'Say hi', maxSeconds: 20, who: 'Luna' }], context);
    const rel = 'companion/2026-12-11T10-20-30-456Z-ab12cd34.wav';
    expect(result).toEqual({ source: 'home', path: rel, kind: 'audio', mime: 'audio/wav', durationMs: 1000 });
    expect(openWindow).toHaveBeenCalledWith({ who: 'Luna', reason: 'Say hi', maxSeconds: 20 });
    const local = path.join(home, encodeURIComponent('com.x.p/luna'), rel);
    expect(new Uint8Array(fs.readFileSync(local))).toEqual(wav);
    expect(upload).toHaveBeenCalledWith('com.x.p/luna', rel, wav);
  });

  it('answers { cancelled: true } when the window is cancelled or closed', async () => {
    const { handler, upload } = make(async () => null);
    await expect(handler.invoke('record', [{ reason: 'x', maxSeconds: 5 }], context)).resolves.toEqual({ cancelled: true });
    expect(upload).not.toHaveBeenCalled();
  });

  it('refuses a second recording while one is open, and allows one after', async () => {
    const pending: Array<(r: Recording | null) => void> = [];
    const { handler } = make(() => new Promise((resolve) => pending.push(resolve)));
    const first = handler.invoke('record', [{ reason: 'one', maxSeconds: 5 }], context);
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const err = await errorOf(handler.invoke('record', [{ reason: 'two', maxSeconds: 5 }], context));
    expect(err.code).toBe('CAPABILITY_FAILED');
    expect(err.details).toEqual({ reason: 'busy' });
    pending[0]?.(null);
    await expect(first).resolves.toEqual({ cancelled: true });
    const again = handler.invoke('record', [{ reason: 'three', maxSeconds: 5 }], context);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1]?.(null);
    await expect(again).resolves.toEqual({ cancelled: true });
  });

  it('fails with reason microphone when the OS refuses the microphone', async () => {
    const openWindow = vi.fn(async () => null);
    const { handler } = make(openWindow, { micAccess: async () => false });
    const err = await errorOf(handler.invoke('record', [{ reason: 'x', maxSeconds: 5 }], context));
    expect(err.code).toBe('CAPABILITY_FAILED');
    expect(err.details).toEqual({ reason: 'microphone' });
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('fails with reason upload when the server copy cannot be saved', async () => {
    const { handler } = make(async () => ({ wav: encodeWav(new Float32Array(10), 8000), durationMs: 1 }), {
      upload: async () => {
        throw new Error('offline');
      },
    });
    const err = await errorOf(handler.invoke('record', [{ reason: 'x', maxSeconds: 5 }], context));
    expect(err.code).toBe('CAPABILITY_FAILED');
    expect(err.details).toEqual({ reason: 'upload' });
  });

  it('clamps maxSeconds into 1..120 and rejects bad arguments', async () => {
    const openWindow = vi.fn(async () => null);
    const { handler } = make(openWindow);
    await handler.invoke('record', [{ reason: 'x', maxSeconds: 999 }], context);
    await handler.invoke('record', [{ reason: 'x', maxSeconds: 0 }], context);
    await handler.invoke('record', [{ reason: 'x' }], context);
    expect(openWindow.mock.calls.map((c) => (c as unknown as [RecordRequest])[0].maxSeconds)).toEqual([120, 1, 30]);
    expect((openWindow.mock.calls[0] as unknown as [RecordRequest])[0].who).toBe('luna');
    expect((await errorOf(handler.invoke('record', [{ reason: 'x', maxSeconds: 'ten' }], context))).code).toBe('INVALID_ARGUMENT');
    expect((await errorOf(handler.invoke('record', [{ maxSeconds: 5 }], context))).code).toBe('INVALID_ARGUMENT');
    expect((await errorOf(handler.invoke('record', [], context))).code).toBe('INVALID_ARGUMENT');
  });

  it('rejects unknown methods', async () => {
    const { handler } = make(async () => null);
    expect((await errorOf(handler.invoke('play', [], context))).code).toBe('CAPABILITY_UNKNOWN');
  });
});

describe('names', () => {
  it('stamps recordings under companion/', () => {
    expect(recordingName(new Date('2026-01-02T03:04:05.678Z'), 'zz99yy88')).toBe('companion/2026-01-02T03-04-05-678Z-zz99yy88.wav');
    expect(randomAlnum()).toMatch(/^[a-z0-9]{8}$/);
  });

  it('parses args with who falling back to the character id', () => {
    expect(parseRecordArgs({ reason: '  hi  ', maxSeconds: 12.4, who: '  ' }, context)).toEqual({ who: 'luna', reason: 'hi', maxSeconds: 12 });
  });
});
