import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HostEvent, MessageVia, Session } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOT_TRANSCRIBED, handleSendMedia, type PhoneMediaDeps } from './phone-media.js';
import type { PairedClient } from './store.js';

let dir: string;
let sent: Array<{ text: string; via: MessageVia }>;
let events: HostEvent[];

const client = { id: 'ph1', name: 'Pixel' } as PairedClient;

function deps(transcribe?: PhoneMediaDeps['transcribe']): PhoneMediaDeps {
  const upload = path.join(dir, 'upload.bin');
  fs.writeFileSync(upload, 'aac');
  return {
    sessions: { get: async (id) => (id === 's1' ? ({ id: 's1', characterRef: 'pk/luna' } as Session) : undefined) },
    takeUpload: (id) => (id === 'u1' ? { id: 'u1', deviceId: 'ph1', purpose: 'voice', mime: 'audio/mp4', size: 3, sha256: 'x', filePath: upload, completedAt: 0 } : undefined),
    homeDir: () => path.join(dir, 'home'),
    send: async (_session, text, via) => {
      sent.push({ text, via });
    },
    emit: (e) => events.push(e),
    logger: { info: () => undefined, warn: () => undefined },
    now: () => Date.parse('2026-12-11T09:00:00Z'),
    ...(transcribe ? { transcribe } : {}),
  };
}

const frame = { sessionId: 's1', upload: 'u1', kind: 'voice', durationMs: 2100 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-phone-media-'));
  sent = [];
  events = [];
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('phone voice messages', () => {
  it('are transcribed into the chat text', async () => {
    const files: string[] = [];
    await handleSendMedia(
      deps(async (file) => {
        files.push(file);
        return '  Hey, I am home.  ';
      }),
      client,
      frame,
    );
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const rel = sent[0]!.via.voice!;
    expect(rel).toMatch(/^companion\/.*\.m4a$/);
    expect(files).toEqual([path.join(dir, 'home', ...rel.split('/'))]);
    expect(fs.existsSync(files[0]!)).toBe(true);
    expect(sent[0]!.text).toBe(`[voice: ${rel}]\nHey, I am home.`);
    expect((events[0]!.data as { text: string }).text).toBe(sent[0]!.text);
  });

  it('say they were not transcribed when nothing can, or it fails, or hears nothing', async () => {
    for (const t of [undefined, async () => Promise.reject(new Error('boom')), async () => '   ']) {
      sent = [];
      await handleSendMedia(deps(t), client, frame);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(sent[0]!.text.endsWith(`\n${NOT_TRANSCRIBED}`)).toBe(true);
    }
  });
});
