import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ActionContext, ChatMessage, Json } from '@rp/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { blobIdFromWire } from '@rp/companion-protocol';
import type { ClientGateway } from './gateway.js';
import { ServerMessagingHandler, type RecordedMessage } from './messaging.js';
import { syncPage, wireMessage, wireSession } from './sync.js';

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
            return `m${recorded.length}`;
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
  it('keeps the message with its files in the chat, which the phone syncs and notifies for', async () => {
    const r = await handler().invoke('notify', ['Morning!', { attach: ['media/wave.png', 'home:voice/note.wav'], threadId: null }], ctx);
    expect(r).toEqual({ ok: true, kind: 'companion', channel: 'Pixel', messageId: 'm1', attached: 2 });
    // No second, separate notification: the synced chat message is the one the phone shows.
    expect(notified).toEqual([]);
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
    const r = await handler().invoke('send', ['phone', 'Hi', { buttons: [{ id: 'y', label: 'Yes' }] }], ctx);
    expect(r).toEqual({ ok: true, channel: 'Pixel', kind: 'companion', messageId: 'm1', buttons: 'inline', tappable: 1, attached: 0 });
    expect(recorded[0]?.message).toEqual({ content: 'Hi', buttons: [{ id: 'y', label: 'Yes' }], sentVia: { kind: 'companion', channel: 'Pixel' }, origin: 'llm', turnId: 't1' });
    expect(notified).toEqual([]);
  });

  it('sends the text alone where files cannot go, saying why', async () => {
    phone = false;
    desktop = true;
    expect(await handler().invoke('notify', ['Hi', { attach: ['media/wave.png'] }], ctx)).toEqual({ ok: true, channel: 'desktop', kind: 'desktop', attached: 0, reason: 'desktop-notification' });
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

describe('ServerMessagingHandler channels', () => {
  it('lists the connected channels and sends only to those', async () => {
    expect(await handler().invoke('channels', [], ctx)).toEqual([{ name: 'phone', kind: 'companion' }]);
    desktop = true;
    expect(await handler().invoke('channels', [], ctx)).toEqual([{ name: 'phone', kind: 'companion' }, { name: 'desktop', kind: 'desktop' }]);
    expect(await handler().invoke('send', ['desktop', 'Hi', { buttons: [{ id: 'y', label: 'Yes' }] }], ctx)).toEqual({ ok: true, channel: 'desktop', kind: 'desktop', buttons: 'text', tappable: 0, attached: 0 });
    expect(desktopCalls).toEqual([expect.objectContaining({ args: [{ title: 'Luna', body: 'Hi\n\n[Yes]' }] })]);
    await expect(handler().invoke('send', ['pager', 'Hi'], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'No messaging channel named "pager" (available: phone, desktop)' });
    phone = false;
    desktop = false;
    expect(await handler().invoke('channels', [], ctx)).toEqual([]);
    await expect(handler().invoke('send', ['phone', 'Hi'], ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await handler().invoke('notify', ['Hi'], ctx)).toEqual({ ok: false, reason: 'no-connected-client', attached: 0 });
  });

  it('makes all eight buttons tappable in the phone\'s chat', async () => {
    const buttons = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ id: `b${i}`, label: `Button number ${i}` }));
    expect(await handler().invoke('notify', ['Pick', { buttons }], ctx)).toEqual({ ok: true, channel: 'Pixel', kind: 'companion', messageId: 'm1', buttons: 'inline', tappable: 8, attached: 0 });
    expect(recorded[0]?.message.buttons).toEqual(buttons);
    expect(recorded[0]?.message.content).toBe('Pick');
  });

  it('without a chat to keep it in, the phone gets a notification: three tappable, more listed', async () => {
    const r = await handler(false).invoke('send', ['phone', 'Hi', { buttons: [{ id: 'y', label: 'Yes' }] }], ctx);
    expect(r).toEqual({ ok: true, channel: 'Pixel', kind: 'companion', messageId: 'n1', buttons: 'inline', tappable: 1, attached: 0 });
    expect(notified[0]).toMatchObject({ body: 'Hi', actions: [{ id: 'y', label: 'Yes' }], message: { threadId: null } });
    const buttons = [1, 2, 3, 4].map((i) => ({ id: `b${i}`, label: `B${i}` }));
    expect(await handler(false).invoke('notify', ['Pick', { buttons }], ctx)).toMatchObject({ ok: true, buttons: 'text', tappable: 0 });
    expect(notified[1]).toEqual({ characterRef: 'pk/luna', title: 'Luna', body: 'Pick\n\n[B1]  [B2]  [B3]  [B4]', message: { threadId: null } });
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
    // A home file's id holds `%2F`: it goes out as its b64: wire id, which every phone app reads.
    const home = 'home:pk%2Fluna/images/a.png';
    const wired = wireMessage({ ...m, attachments: [{ kind: 'image', blob: home, mime: 'image/png', size: 3 }] }).attachments![0]!.blob;
    expect(wired).toMatch(/^b64:[A-Za-z0-9_-]+$/);
    expect(blobIdFromWire(wired)).toBe(home);
  });
});

describe('wireMessage buttons', () => {
  it('after a tap the phone gets only the tapped button, as "✓ label"', () => {
    const m = { id: 'm1', sessionId: 's1', role: 'assistant', content: 'kneel', createdAt: 'x', buttons: [{ id: 'done', label: 'done ♡' }, { id: 'no', label: 'not yet' }] } as ChatMessage;
    expect(wireMessage(m).buttons).toHaveLength(2);
    expect(wireMessage({ ...m, tapped: { id: 'done', label: 'done ♡', by: 'phone', at: 'x' } }).buttons).toEqual([{ id: 'done', label: '✓ done ♡' }]);
  });
});

describe('wireMessage widget links', () => {
  it('sends a button\'s open only to apps that offer widget-links, and only for a widget with a phone page', () => {
    const m = { id: 'm1', sessionId: 's1', role: 'assistant', content: 'papers', createdAt: 'x', buttons: [{ id: 'customs', label: 'open customs', open: { widget: 'feed', message: { tab: 'customs' }, characterRef: 'p/nyx' } }, { id: 'x', label: 'other', open: { widget: 'none', characterRef: 'p/nyx' } }] } as ChatMessage;
    expect(wireMessage(m).buttons).toEqual([{ id: 'customs', label: 'open customs' }, { id: 'x', label: 'other' }]);
    const pages = (ref: string, widget: string) => (ref === 'p/nyx' && widget === 'feed' ? 'pw:abc' : undefined);
    expect(wireMessage(m, undefined, pages).buttons).toEqual([{ id: 'customs', label: 'open customs', open: { id: 'pw:abc', message: { tab: 'customs' } } }, { id: 'x', label: 'other' }]);
  });
});

describe('syncPage sessions', () => {
  it('brings every session on an incremental sync too, so a phone that missed a lock gets it', async () => {
    const thread = { id: 's2', characterRef: 'p/nyx', title: 'the girls', createdAt: 'x', updatedAt: '2026-12-16T12:57:27.171Z', messageCount: 1, parentId: 's1', thread: { id: 'girls', title: 'the girls', locked: true } } as never;
    const page = await syncPage({
      requestId: 'r1',
      cursor: { t: Date.parse('2026-12-16T13:00:00.000Z'), u: 0, o: 0 } as never,
      sessions: [thread],
      messagesOf: async () => [],
      journal: { changedAt: () => undefined, removedSince: () => [], sessionsRemovedSince: () => [] },
      now: Date.parse('2026-12-16T13:05:00.000Z'),
      threadLocks: true,
    });
    expect(page.sessions.map((x) => x.thread)).toEqual([{ id: 'girls', title: 'the girls', locked: true }]);
  });
});

describe('wireSession thread locks', () => {
  it('sends the lock only to apps that offer read-only-threads (older apps reject unknown fields)', () => {
    const s = { id: 's2', characterRef: 'p/nyx', title: 'the girls', createdAt: 'x', updatedAt: 'x', messageCount: 1, parentId: 's1', thread: { id: 'girls', title: 'the girls', locked: true, openReplies: 1 } } as never;
    expect(wireSession(s).thread).toEqual({ id: 'girls', title: 'the girls' });
    expect(wireSession(s, { threadLocks: true }).thread).toEqual({ id: 'girls', title: 'the girls', locked: true, openReplies: 1 });
  });
});

describe('group-chat casts on the wire', () => {
  const s = {
    id: 's2',
    characterRef: 'p/nyx',
    title: 'the girls ♡',
    createdAt: 'x',
    updatedAt: '2026-12-16T12:57:27.171Z',
    messageCount: 1,
    parentId: 's1',
    thread: { id: 'girls', title: 'the girls ♡', cast: [{ id: 'mika', name: 'Mika', avatar: 'pack:p/characters/nyx/friends/mika.png', color: '#e86fa8' }, { id: 'juno', name: 'Juno' }] },
  } as never;
  const m = { id: 'm1', sessionId: 's2', role: 'assistant', content: 'omg hi', createdAt: '2026-12-16T12:57:27.171Z', as: 'mika' } as ChatMessage;

  it('sends the cast and as only to apps that offer thread-cast; others get "Name: " before the text', () => {
    expect(wireSession(s).thread).toEqual({ id: 'girls', title: 'the girls ♡' });
    const cast = wireSession(s, { cast: true }).thread!.cast!;
    expect(cast.map((c) => c.id)).toEqual(['mika', 'juno']);
    expect(blobIdFromWire(cast[0]!.avatar!)).toBe('pack:p/characters/nyx/friends/mika.png');
    expect(cast[0]!.color).toBe('#e86fa8');
    expect(cast[1]).toEqual({ id: 'juno', name: 'Juno' });

    expect(wireMessage(m, undefined, undefined, { marker: true })).toMatchObject({ content: 'omg hi', as: 'mika' });
    const legacy = wireMessage(m, undefined, undefined, { marker: false, nameOf: (sid, as) => (sid === 's2' && as === 'mika' ? 'Mika' : undefined) });
    expect(legacy.content).toBe('Mika: omg hi');
    expect(legacy).not.toHaveProperty('as');
    // No name known: the id.
    expect(wireMessage(m).content).toBe('mika: omg hi');
  });

  it('syncPage names the speaker from the session it has', async () => {
    const page = (cast: boolean) =>
      syncPage({
        requestId: 'r1',
        cursor: null,
        sessions: [s],
        messagesOf: async () => [m],
        journal: { changedAt: () => undefined, removedSince: () => [], sessionsRemovedSince: () => [] },
        now: Date.parse('2026-12-16T13:05:00.000Z'),
        cast,
      });
    expect((await page(false)).messages[0]).toMatchObject({ content: 'Mika: omg hi' });
    expect((await page(true)).messages[0]).toMatchObject({ content: 'omg hi', as: 'mika' });
  });
});
