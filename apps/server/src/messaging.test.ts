import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, ChatMessage, Json } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ClientGateway } from './gateway.js';
import { ServerMessagingHandler, type RecordedMessage } from './messaging.js';
import { wireMessage } from './sync.js';

const ctx = { packId: 'pk', characterId: 'luna', sessionId: 's1', trigger: { kind: 'llm', turnId: 't1' } } as unknown as ActionContext;

let dir: string;
let phone: boolean;
let desktop: boolean;
let notified: Array<Record<string, unknown>>;
let desktopCalls: Json[];
let recorded: Array<{ sessionId: string; threadId: unknown; message: RecordedMessage }>;

function handler(record = true): ServerMessagingHandler {
  const gw = {
    hasPhoneClient: () => phone,
    hasDesktopClient: () => desktop,
    notifyPhone: async (_device: string | undefined, n: Record<string, unknown>) => {
      notified.push(n);
      return { id: 'n1' };
    },
    phoneDevice: () => ({ id: 'ph1', name: 'Pixel', online: true, lastSeen: null }),
    callDesktop: async (_ability: string, _method: string, args: Json) => {
      desktopCalls.push(args);
      return null;
    },
  } as unknown as ClientGateway;
  return new ServerMessagingHandler({
    gateway: () => gw,
    characterName: () => 'Luna',
    files: { packRoot: () => path.join(dir, 'pack'), homeDir: () => path.join(dir, 'home') },
    ...(record
      ? {
          record: async (sessionId: string, threadId: unknown, message: RecordedMessage) => {
            recorded.push({ sessionId, threadId, message });
          },
        }
      : {}),
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-messaging-'));
  fs.mkdirSync(path.join(dir, 'pack', 'media'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'home', 'voice'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pack', 'media', 'wave.png'), 'png');
  fs.writeFileSync(path.join(dir, 'home', 'voice', 'note.wav'), 'wav');
  phone = true;
  desktop = false;
  notified = [];
  desktopCalls = [];
  recorded = [];
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('ServerMessagingHandler attach', () => {
  it('sends a phone notification and keeps the message with its files in the chat', async () => {
    const r = await handler().invoke('notify', ['Morning!', { attach: ['media/wave.png', 'home:voice/note.wav'], threadId: null }], ctx);
    expect(r).toMatchObject({ ok: true, kind: 'companion', channel: 'Pixel', messageId: 'n1', attached: 2 });
    expect(r).not.toHaveProperty('reason');
    expect(notified).toEqual([{ characterRef: 'pk/luna', title: 'Luna', body: 'Morning!', message: { threadId: null } }]);
    expect(recorded).toEqual([
      {
        sessionId: 's1',
        threadId: null,
        message: {
          content: 'Morning!',
          attachments: [
            { kind: 'image', blob: 'pack:pk/media/wave.png', mime: 'image/png', size: 3, name: 'wave.png' },
            { kind: 'audio', blob: 'home:pk%2Fluna/voice/note.wav', mime: 'audio/wav', size: 3, name: 'note.wav' },
          ],
          sentVia: { kind: 'companion', channel: 'Pixel' },
          origin: 'llm',
          turnId: 't1',
        },
      },
    ]);
  });

  it('reads send(channel, text, opts) and says attached: 0 without files', async () => {
    const r = await handler().invoke('send', ['own', 'Hi', { buttons: [{ id: 'y', label: 'Yes' }] }], ctx);
    expect(r).toMatchObject({ ok: true, attached: 0 });
    expect(notified[0]).toMatchObject({ body: 'Hi', actions: [{ id: 'y', label: 'Yes' }] });
    expect(recorded).toEqual([]);
  });

  it('sends the text alone where files cannot go, saying why', async () => {
    phone = false;
    desktop = true;
    expect(await handler().invoke('notify', ['Hi', { attach: ['media/wave.png'] }], ctx)).toEqual({ ok: true, via: 'desktop', attached: 0, reason: 'desktop-notification' });
    expect(desktopCalls).toHaveLength(1);
    phone = true;
    expect(await handler(false).invoke('notify', ['Hi', { attach: ['media/wave.png'] }], ctx)).toMatchObject({ ok: true, attached: 0, reason: 'no-chat' });
  });

  it('refuses missing, oversized, wrong and too many files before sending anything', async () => {
    const bad = (attach: Json) => expect(handler().invoke('notify', ['Hi', { attach }], ctx)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await bad(['media/missing.png']);
    await bad(['home:voice/missing.wav']);
    await bad(['home:../pack/media/wave.png']);
    await bad(['media/wave.png', 'media/wave.png', 'media/wave.png', 'media/wave.png', 'media/wave.png']);
    fs.writeFileSync(path.join(dir, 'pack', 'media', 'notes.txt'), 'x');
    await bad(['media/notes.txt']);
    fs.writeFileSync(path.join(dir, 'pack', 'media', 'huge.jpg'), Buffer.alloc(10 * 1024 * 1024 + 1));
    await bad(['media/huge.jpg']);
    expect(notified).toEqual([]);
    expect(recorded).toEqual([]);
  });
});

describe('wireMessage attachments', () => {
  it('carries a message\'s files to the phone', () => {
    const m: ChatMessage = {
      id: 'm1',
      sessionId: 's1',
      role: 'assistant',
      content: 'Morning!',
      createdAt: '2026-12-12T08:00:00.000Z',
      attachments: [{ kind: 'image', blob: 'pack:pk/media/wave.png', mime: 'image/png', size: 3, name: 'wave.png' }],
    };
    expect(wireMessage(m).attachments).toEqual([{ kind: 'image', blob: 'pack:pk/media/wave.png', mime: 'image/png', size: 3, name: 'wave.png' }]);
    expect(wireMessage({ ...m, attachments: undefined } as ChatMessage)).not.toHaveProperty('attachments');
  });
});
