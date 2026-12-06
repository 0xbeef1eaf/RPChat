import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage, HostEvent, MessageVia, MessagingChannel } from '@rp/shared';
import { TelegramInbox, buttonTapOf, chatMatches, markTapped, receivingChannels, splitForTelegram, telegramChatsWithInbox } from './telegram-inbox.js';

const LUNA = 'com.x.p/luna';
const NOVA = 'com.x.p/nova';
const ME = 1001;

const logger = { info: () => undefined, warn: () => undefined, debug: () => undefined };

/** A fake api.telegram.org: queued getUpdates batches (long polls hang until aborted) and every send recorded. */
class FakeTelegram {
  batches: unknown[][] = [];
  status = 200;
  sent: Array<{ method: string; body: Record<string, unknown> }> = [];
  getUpdatesCalls: URLSearchParams[] = [];
  /** file_id → where getFile says it is and what downloading it returns. */
  files = new Map<string, { path: string; bytes: string }>();

  push(...updates: unknown[]): void {
    this.batches.push(updates);
  }

  readonly fetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname.startsWith('/file/bot')) {
      const file = [...this.files.values()].find((f) => u.pathname.endsWith(`/${f.path}`));
      return file ? new Response(file.bytes) : new Response('', { status: 404 });
    }
    const method = u.pathname.split('/').pop()!;
    if (method === 'getFile') {
      const file = this.files.get(u.searchParams.get('file_id') ?? '');
      return file ? new Response(JSON.stringify({ ok: true, result: { file_path: file.path } })) : new Response('{"ok":false}', { status: 400 });
    }
    if (method === 'getUpdates') {
      this.getUpdatesCalls.push(u.searchParams);
      if (this.status !== 200) return new Response(JSON.stringify({ ok: false, description: 'Unauthorized' }), { status: this.status });
      const offset = Number(u.searchParams.get('offset') ?? 0);
      const batch = this.batches.shift();
      if (batch) return new Response(JSON.stringify({ ok: true, result: batch.filter((x) => (x as { update_id: number }).update_id >= offset) }));
      if (u.searchParams.get('timeout') === '0') return new Response(JSON.stringify({ ok: true, result: [] }));
      // Long poll: hold until the inbox stops.
      await new Promise<void>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
    this.sent.push({ method, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    return new Response(JSON.stringify({ ok: true, result: {} }));
  }) as unknown as typeof fetch;

  messages(): Array<Record<string, unknown>> {
    return this.sent.filter((s) => s.method === 'sendMessage').map((s) => s.body);
  }
}

function update(id: number, chatId: number, text: string | undefined, extra: Record<string, unknown> = {}): unknown {
  return { update_id: id, message: { ...(text !== undefined ? { text } : {}), chat: { id: chatId, type: 'private', first_name: 'Me' }, from: { id: chatId, is_bot: false }, ...extra } };
}

/** An engine stand-in: every message gets a reply "re: <text>" with a turn id. */
class FakeTarget {
  delivered: Array<{ sessionId: string; text: string; via: MessageVia }> = [];
  events: HostEvent[] = [];
  private listeners = new Set<{ sessionId: string; fn: (m: ChatMessage) => void }>();

  started = new Set([LUNA, NOVA]);
  sessionFor = async (ref: string): Promise<string | undefined> => (this.started.has(ref) ? `session-of-${ref}` : undefined);
  characterName = (ref: string): string => (ref === LUNA ? 'Luna' : ref);
  send = async (sessionId: string, text: string, via: MessageVia): Promise<void> => {
    this.delivered.push({ sessionId, text, via });
    const reply: ChatMessage = { id: 'r', sessionId, role: 'assistant', content: `re: ${text}`, createdAt: '', turnId: 't1' };
    const background: ChatMessage = { id: 'b', sessionId, role: 'assistant', content: 'a timer said this', createdAt: '' };
    const elsewhere: ChatMessage = { ...reply, sessionId: 'other' };
    for (const l of this.listeners) for (const m of [reply, background, elsewhere]) if (l.sessionId === m.sessionId) l.fn(m);
  };
  onMessage = (sessionId: string, fn: (m: ChatMessage) => void): (() => void) => {
    const entry = { sessionId, fn };
    this.listeners.add(entry);
    return () => this.listeners.delete(entry);
  };
  homeDir = (ref: string): string => path.join(dir, 'homes', encodeURIComponent(ref));
  emit = (event: HostEvent): void => {
    this.events.push(event);
  };
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

let dir: string;
let inbox: TelegramInbox | undefined;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-inbox-'));
});
afterEach(() => {
  inbox?.stop();
  inbox = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

function start(channels: MessagingChannel[], tg: FakeTelegram, target: FakeTarget): TelegramInbox {
  inbox = new TelegramInbox({ channels: async () => channels, target, stateFile: path.join(dir, 'inbox.json'), logger, fetchImpl: tg.fetch, sleep: async () => undefined });
  void inbox.refresh();
  return inbox;
}

const lunaBot: MessagingChannel = { name: 'luna', kind: 'telegram', token: '111:aaa', chatId: String(ME), character: LUNA };

describe('TelegramInbox', () => {
  it('skips the backlog the first time, then answers messages from the own chat only', async () => {
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.push(update(5, ME, 'hi (sent to find the chat id)'));
    tg.push(update(6, ME, 'are you there?'), update(7, 666, 'stranger danger'), update(8, ME, 'bot echo', { from: { id: 9, is_bot: true } }));
    start([lunaBot], tg, target);

    await until(() => tg.messages().length === 1);
    expect(target.delivered).toEqual([{ sessionId: `session-of-${LUNA}`, text: 'are you there?', via: { kind: 'telegram', channel: 'luna' } }]);
    // The turn's answer only: not the background message, not another session's.
    expect(tg.messages()).toEqual([{ chat_id: String(ME), text: 're: are you there?' }]);
    expect(tg.sent.some((s) => s.method === 'sendChatAction' && s.body.action === 'typing')).toBe(true);
    expect(target.events).toMatchObject([{ name: 'message-received', data: { characterRef: LUNA, channel: 'luna', kind: 'telegram', text: 'are you there?' } }]);
    // Never the token on disk: the position is kept under the bot id.
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'inbox.json'), 'utf8'))).toEqual({ '111': 9 });
  });

  it('catches up on what arrived while the app was closed', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 6 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.push(update(6, ME, 'sent while you were away'));
    start([lunaBot], tg, target);
    await until(() => target.delivered.length === 1);
    expect(target.delivered[0]!.text).toBe('sent while you were away');
    expect(tg.getUpdatesCalls[0]!.get('offset')).toBe('6');
  });

  it('routes one shared bot by group to the right character', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    const shared = { kind: 'telegram' as const, token: '111:aaa' };
    tg.push(update(1, -200, 'for nova'), update(2, -100, 'for luna'));
    start([{ ...shared, name: 'luna-group', chatId: '-100', character: LUNA }, { ...shared, name: 'nova-group', chatId: '-200', character: NOVA }], tg, target);
    await until(() => target.delivered.length === 2);
    expect(target.delivered.map((d) => [d.sessionId, d.text])).toEqual([
      [`session-of-${NOVA}`, 'for nova'],
      [`session-of-${LUNA}`, 'for luna'],
    ]);
    expect(tg.getUpdatesCalls.length).toBeGreaterThan(0);
  });

  it('answers a sticker or a PDF with a note instead of passing it on', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.push(update(1, ME, undefined, { sticker: { file_id: 's' } }), update(2, ME, undefined, { document: { file_id: 'd', mime_type: 'application/pdf' } }));
    start([lunaBot], tg, target);
    await until(() => tg.messages().length === 2);
    expect(target.delivered).toEqual([]);
    expect(tg.messages().map((m) => m.text)).toEqual(['Only text, photos and locations reach me from here for now.', 'Only photos come through as files from here, not other kinds of file.']);
  });

  it('saves a photo into the home folder and names it in the message, caption included', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.files.set('big', { path: 'photos/file_7.jpg', bytes: 'JPEGBYTES' });
    tg.push(update(1, ME, undefined, { caption: 'proof', photo: [{ file_id: 'small', width: 90, height: 90 }, { file_id: 'big', width: 1280, height: 960 }] }));
    start([lunaBot], tg, target);
    await until(() => target.delivered.length === 1);
    const { text, via } = target.delivered[0]!;
    expect(text).toMatch(/^\[photo: telegram\/[\w-]+\.jpg\]\nproof$/);
    const saved = text.slice('[photo: '.length, text.indexOf(']'));
    expect(via).toEqual({ kind: 'telegram', channel: 'luna', photos: [saved] });
    expect(fs.readFileSync(path.join(target.homeDir(LUNA), ...saved.split('/')), 'utf8')).toBe('JPEGBYTES');
    expect(target.events[0]!.data).toEqual({ characterRef: LUNA, channel: 'luna', kind: 'telegram', text, photos: [{ path: saved, mime: 'image/jpeg', bytes: 9, asFile: false, caption: 'proof' }] });
  });

  it('keeps an image sent as a file (original, EXIF and all) and gathers an album into one message', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.files.set('orig', { path: 'documents/file_1.HEIC', bytes: 'HEIC' });
    tg.files.set('a', { path: 'photos/a.jpg', bytes: 'A' });
    tg.files.set('b', { path: 'photos/b.jpg', bytes: 'B' });
    tg.push(
      update(1, ME, undefined, { document: { file_id: 'orig', mime_type: 'image/heic', file_name: 'IMG_1.HEIC' } }),
      update(2, ME, undefined, { media_group_id: 'g', caption: 'two of them', photo: [{ file_id: 'a', width: 1, height: 1 }] }),
      update(3, ME, undefined, { media_group_id: 'g', photo: [{ file_id: 'b', width: 1, height: 1 }] }),
    );
    start([lunaBot], tg, target);
    await until(() => target.delivered.length === 2);
    expect(target.delivered[0]!.via.photos).toEqual([expect.stringMatching(/^telegram\/.+\.heic$/)]);
    expect((target.events[0]!.data as { photos: unknown[] }).photos).toEqual([expect.objectContaining({ mime: 'image/heic', bytes: 4, asFile: true })]);
    expect(target.delivered[1]!.via.photos).toHaveLength(2);
    expect(target.delivered[1]!.text.split('\n')).toEqual([expect.stringMatching(/^\[photo: /), expect.stringMatching(/^\[photo: /), 'two of them']);
  });

  it('passes a shared location to pack code but keeps the coordinates out of the chat text', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.push(update(1, ME, undefined, { location: { latitude: 51.5, longitude: -0.12, horizontal_accuracy: 12, live_period: 900 } }), update(2, ME, undefined, { location: { latitude: 1, longitude: 2 } }));
    start([lunaBot], tg, target);
    await until(() => target.delivered.length === 2);
    expect(target.delivered.map((d) => d.text)).toEqual(['[location shared]', '[location shared]']);
    expect(target.events.map((e) => (e.data as { location: unknown }).location)).toEqual([
      { lat: 51.5, lon: -0.12, accuracyM: 12, live: true },
      { lat: 1, lon: 2, live: false },
    ]);
  });

    it('refuses a photo over 20 MB with a note, and still delivers its caption', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.push(update(1, ME, undefined, { caption: 'huge one', document: { file_id: 'x', mime_type: 'image/png', file_size: 25 * 1024 * 1024 } }));
    start([lunaBot], tg, target);
    await until(() => target.delivered.length === 1);
    expect(tg.messages()[0]!.text).toBe('That photo is over 20 MB, which bots cannot download.');
    expect(target.delivered[0]).toMatchObject({ text: 'huge one', via: { kind: 'telegram', channel: 'luna' } });
    expect(target.delivered[0]!.via.photos).toBeUndefined();
  });

  it('tells the phone when the answer failed, without the details', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    target.send = async () => Promise.reject(new Error('No LLM provider configured at /home/me/secret'));
    tg.push(update(1, ME, 'hello?'));
    start([lunaBot], tg, target);
    await until(() => tg.messages().length === 1);
    expect(tg.messages()[0]!.text).toBe('Something went wrong answering that — the app has the details.');
  });

  it('never starts a character the user has not started a chat with', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    target.started.delete(LUNA);
    tg.push(update(1, ME, 'hello?'));
    start([lunaBot], tg, target);
    await until(() => tg.messages().length === 1);
    expect(tg.messages()[0]!.text).toBe("Luna hasn't been started yet. Start a chat with them in the app first, then you can reply here.");
    expect(target.delivered).toEqual([]);
    expect(target.events).toEqual([]);
  });

  it('stops reading a bot whose token is refused, and a channel switched off is never read', async () => {
    const tg = new FakeTelegram();
    tg.status = 401;
    const box = start([lunaBot], tg, new FakeTarget());
    await until(() => tg.getUpdatesCalls.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(tg.getUpdatesCalls.length).toBe(1);
    expect(box.isReading('111:aaa')).toBe(true); // until the settings change and refresh() runs again

    const quiet = new FakeTelegram();
    const off = start([{ ...lunaBot, receive: false }], quiet, new FakeTarget());
    await new Promise((r) => setTimeout(r, 20));
    expect(quiet.getUpdatesCalls).toEqual([]);
    expect(off.isReading('111:aaa')).toBe(false);
  });

  it('remembers the chats it has read for the Settings picker', async () => {
    const tg = new FakeTelegram();
    tg.push(update(5, ME, 'hi'));
    const box = start([lunaBot], tg, new FakeTarget());
    await until(() => box.chats('111:aaa').length === 1);
    const merged = await telegramChatsWithInbox('111:aaa', box, async () => [{ id: '42', title: 'Group', type: 'group' }, { id: String(ME), title: 'Me', type: 'private' }]);
    expect(merged.map((c) => c.id)).toEqual([String(ME), '42']);
    // The live lookup failing (the inbox holds the connection) still shows what was remembered.
    expect(await telegramChatsWithInbox('111:aaa', box, async () => Promise.reject(new Error('Conflict')))).toHaveLength(1);
  });
});

describe('pure helpers', () => {
  it('receivingChannels keeps telegram channels tied to a character with a token and chat id', () => {
    const ok = lunaBot;
    expect(receivingChannels([ok, { ...ok, character: undefined }, { ...ok, receive: false }, { ...ok, chatId: ' ' }, { ...ok, token: 'nope' }, { ...ok, kind: 'discord' }])).toEqual([ok]);
  });

  it('chatMatches compares ids and @usernames', () => {
    expect(chatMatches({ ...lunaBot, chatId: '-100' }, { id: -100 })).toBe(true);
    expect(chatMatches({ ...lunaBot, chatId: '-100' }, { id: -101 })).toBe(false);
    expect(chatMatches({ ...lunaBot, chatId: '@News' }, { id: 1, username: 'news' })).toBe(true);
    expect(chatMatches({ ...lunaBot, chatId: '' }, { id: 1 })).toBe(false);
  });

  it('splitForTelegram breaks long replies at newlines, then spaces', () => {
    expect(splitForTelegram('short')).toEqual(['short']);
    expect(splitForTelegram('aaaaaa\nbbb cccc', 10)).toEqual(['aaaaaa', 'bbb cccc']);
    expect(splitForTelegram('aaaaaa bbbbbb', 10)).toEqual(['aaaaaa', 'bbbbbb']);
    expect(splitForTelegram('x'.repeat(25), 10)).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)]);
  });
});

function tap(id: number, chatId: number, data: string, extra: Record<string, unknown> = {}): unknown {
  return {
    update_id: id,
    callback_query: {
      id: `q${id}`,
      data,
      from: { id: chatId, is_bot: false },
      message: {
        message_id: 42,
        text: 'Plug check: still in?',
        chat: { id: chatId, type: 'private' },
        reply_markup: { inline_keyboard: [[{ text: 'Still in', callback_data: 'rpb:in' }, { text: 'Safe stop', callback_data: 'rpb:stop' }], [{ text: 'Again', callback_data: 'rpk:again' }]] },
      },
      ...extra,
    },
  };
}

describe('button taps', () => {
  it('reads our taps with the label from the keyboard, and nothing else', () => {
    const q = (tap(1, ME, 'rpb:stop') as { callback_query: Parameters<typeof buttonTapOf>[0] }).callback_query;
    expect(buttonTapOf(q)).toEqual({ queryId: 'q1', id: 'stop', label: 'Safe stop', keep: false, messageId: '42', text: 'Plug check: still in?', chat: { id: ME, type: 'private' } });
    const keep = (tap(1, ME, 'rpk:again') as { callback_query: Parameters<typeof buttonTapOf>[0] }).callback_query;
    expect(buttonTapOf(keep)).toMatchObject({ id: 'again', label: 'Again', keep: true });
    const foreign = (tap(1, ME, 'other-bot-data') as { callback_query: Parameters<typeof buttonTapOf>[0] }).callback_query;
    expect(buttonTapOf(foreign)).toBeUndefined();
    expect(buttonTapOf({ id: 'q', data: 'rpb:x', from: { is_bot: true }, message: { message_id: 1 } })).toBeUndefined();
    expect(buttonTapOf({ id: 'q', data: 'rpb:x' })).toBeUndefined();
  });

  it('notes the choice under the text, within Telegram’s limit', () => {
    expect(markTapped('Done?', 'Yes')).toBe('Done?\n\n✓ Yes');
    const long = markTapped('x'.repeat(5000), 'Yes');
    expect(long.length).toBe(4096);
    expect(long.endsWith('…\n\n✓ Yes')).toBe(true);
  });

  it('asks Telegram for callback queries', async () => {
    const tg = new FakeTelegram();
    start([lunaBot], tg, new FakeTarget());
    await until(() => tg.getUpdatesCalls.length >= 2);
    expect(JSON.parse(tg.getUpdatesCalls[0]!.get('allowed_updates')!)).toContain('callback_query');
  });

  it('raises message-button for the channel’s character, stops the spinner and marks the message; ignores other chats', async () => {
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
    const tg = new FakeTelegram();
    const target = new FakeTarget();
    tg.push(tap(1, 666, 'rpb:in'), tap(2, ME, 'rpb:in'), tap(3, ME, 'rpk:again'));
    start([lunaBot], tg, target);
    await until(() => tg.sent.filter((s) => s.method === 'answerCallbackQuery').length === 3);
    await until(() => tg.sent.some((s) => s.method === 'editMessageText'));
    expect(target.events.map((e) => e.data)).toEqual([
      { characterRef: LUNA, channel: 'luna', kind: 'telegram', id: 'in', label: 'Still in', messageId: '42' },
      { characterRef: LUNA, channel: 'luna', kind: 'telegram', id: 'again', label: 'Again', messageId: '42' },
    ]);
    expect(target.events.every((e) => e.name === 'message-button')).toBe(true);
    // Only the one-shot tap edits the message; the kept keyboard stays.
    expect(tg.sent.filter((s) => s.method === 'editMessageText')).toEqual([
      { method: 'editMessageText', body: { chat_id: String(ME), message_id: 42, text: 'Plug check: still in?\n\n✓ Still in' } },
    ]);
    expect(target.delivered).toEqual([]);
  });
});
