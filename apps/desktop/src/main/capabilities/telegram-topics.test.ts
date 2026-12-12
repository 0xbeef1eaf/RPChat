import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ActionContext, ChatMessage, HostEvent, MessageVia, MessagingChannel } from '@rp/shared';
import { MessagingHandler } from './messaging.js';
import { TelegramInbox, threadHintOf } from './telegram-inbox.js';
import type { InboundThread, ThreadHint } from './telegram-inbox.js';
import { TelegramTopics, threadFromLabel, threadFromTopic, threadPrefix } from './telegram-topics.js';
import type { MessagingThread } from './telegram-topics.js';

const LUNA = 'com.x.p/luna';
const GROUP = '-1001';
const logger = { info: () => undefined, warn: () => undefined, debug: () => undefined };
const lunaGroup: MessagingChannel = { name: 'luna', kind: 'telegram', token: '111:aaa', chatId: GROUP, character: LUNA };

/** A fake Bot API: forum or not, topic creation, and every call recorded. Long polls hang until aborted. */
class FakeBotApi {
  forum = true;
  canCreate = true;
  nextTopic = 77;
  calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  batches: unknown[][] = [];

  readonly fetch = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = u.pathname.split('/').pop()!;
    if (method === 'getUpdates') {
      const batch = this.batches.shift();
      if (batch) return Response.json({ ok: true, result: batch });
      if (u.searchParams.get('timeout') === '0') return Response.json({ ok: true, result: [] });
      await new Promise<void>((_r, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    this.calls.push({ method, body });
    if (method === 'getChat') return Response.json({ ok: true, result: { id: Number(GROUP), type: 'supergroup', is_forum: this.forum } });
    if (method === 'createForumTopic') {
      return this.canCreate ? Response.json({ ok: true, result: { message_thread_id: this.nextTopic++, name: body.name } }) : Response.json({ ok: false, description: 'not enough rights' }, { status: 400 });
    }
    if (method === 'sendMessage') return Response.json({ ok: true, result: { message_id: 500 + this.calls.length } });
    return Response.json({ ok: true, result: true });
  }) as unknown as typeof fetch;

  sent(): Array<Record<string, unknown>> {
    return this.calls.filter((c) => c.method === 'sendMessage').map((c) => c.body);
  }
  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
}

function thread(over: Partial<MessagingThread> = {}): MessagingThread {
  return { sessionId: 's-practice', id: 'practice', title: 'Practice', ...over };
}

describe('TelegramTopics', () => {
  it('opens one topic per thread in a forum group, stores it and reuses it', async () => {
    const api = new FakeBotApi();
    const saved: Array<[string, string, unknown]> = [];
    const topics = new TelegramTopics({ saveTopic: async (s, c, t) => void saved.push([s, c, t]), logger, fetchImpl: api.fetch });
    const t = thread();
    const [a, b] = await Promise.all([topics.placement(lunaGroup, t), topics.placement(lunaGroup, t)]);
    expect(a).toEqual({ topicId: 77 });
    expect(b).toEqual({ topicId: 77 });
    expect(api.count('createForumTopic')).toBe(1);
    expect(api.calls.find((c) => c.method === 'createForumTopic')!.body).toEqual({ chat_id: GROUP, name: 'Practice' });
    expect(saved).toEqual([['s-practice', 'luna', { chatId: GROUP, topicId: 77 }]]);
    // Stored on the thread: used as is, no Telegram call at all.
    api.calls = [];
    expect(await topics.placement(lunaGroup, thread({ topics: { luna: { chatId: GROUP, topicId: 77 } } }))).toEqual({ topicId: 77 });
    expect(api.calls).toEqual([]);
    // The main conversation needs nothing.
    expect(await topics.placement(lunaGroup, null)).toEqual({});
  });

  it('labels messages in a chat without topics, and when the bot may not open one', async () => {
    const api = new FakeBotApi();
    api.forum = false;
    const topics = new TelegramTopics({ saveTopic: async () => undefined, logger, fetchImpl: api.fetch });
    expect(await topics.placement(lunaGroup, thread())).toEqual({ prefix: '[Practice] ' });
    expect(api.count('getChat')).toBe(1);
    await topics.placement(lunaGroup, thread());
    expect(api.count('getChat')).toBe(1); // remembered

    const api2 = new FakeBotApi();
    api2.canCreate = false;
    const topics2 = new TelegramTopics({ saveTopic: async () => undefined, logger, fetchImpl: api2.fetch });
    expect(await topics2.placement(lunaGroup, thread())).toEqual({ prefix: '[Practice] ' });
    // A topic stored for another chat (the channel moved) is not used.
    expect(await topics.placement(lunaGroup, thread({ topics: { luna: { chatId: '-999', topicId: 5 } } }))).toEqual({ prefix: '[Practice] ' });
  });

  it('finds the thread of a topic or of a labelled message', () => {
    const threads = [thread(), thread({ sessionId: 's2', id: 'pr', title: 'Pr', topics: { luna: { chatId: GROUP, topicId: 9 } } })];
    expect(threadFromTopic(lunaGroup, 9, threads)?.id).toBe('pr');
    expect(threadFromTopic({ ...lunaGroup, chatId: '-5' }, 9, threads)).toBeUndefined();
    expect(threadFromTopic(lunaGroup, 10, threads)).toBeUndefined();
    // The longest matching title wins ("[Practice]" is not "[Pr]").
    expect(threadFromLabel(`${threadPrefix('Practice')}say it again`, threads)?.id).toBe('practice');
    expect(threadFromLabel('[Pr] go', threads)?.id).toBe('pr');
    expect(threadFromLabel('no label', threads)).toBeUndefined();
  });

  it('reads the hint of a message: its topic, and a real reply only', () => {
    expect(threadHintOf({ message_thread_id: 77, is_topic_message: true, reply_to_message: { message_id: 77, text: 'topic created' } })).toEqual({ topicId: 77 });
    expect(threadHintOf({ reply_to_message: { message_id: 5, text: '[Practice] line?' } })).toEqual({ replyToText: '[Practice] line?' });
    expect(threadHintOf({ message_thread_id: 3 })).toEqual({});
  });
});

describe('sdk.messaging.notify with threadId', () => {
  const ctx: ActionContext = { packId: 'com.x.p', characterId: 'luna', sessionId: 's-main', packRoot: '/tmp', trigger: { kind: 'llm', actionId: 'a', messageId: 'm' } };

  function handler(api: FakeBotApi, threads: Record<string, MessagingThread | null>) {
    const topics = new TelegramTopics({ saveTopic: async () => undefined, logger, fetchImpl: api.fetch });
    return new MessagingHandler({
      channels: async () => [lunaGroup],
      runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
      fetchImpl: api.fetch,
      topics,
      threadOf: async (_sessionId, threadId) => {
        if (threadId === undefined || threadId === null) return null;
        const found = threads[String(threadId)];
        if (found === undefined) throw new Error('no such thread');
        return found;
      },
    });
  }

  it("sends to the thread's topic in a forum, labelled elsewhere, and nothing for a muted thread", async () => {
    const api = new FakeBotApi();
    const h = handler(api, { practice: thread(), quiet: thread({ sessionId: 's-q', id: 'quiet', title: 'Quiet', muted: true }) });
    expect(await h.invoke('notify', ['Line 3?', { threadId: 'practice', buttons: [{ id: 'ok', label: 'OK' }] }], ctx)).toMatchObject({ ok: true, channel: 'luna', buttons: 'inline' });
    expect(api.sent().at(-1)).toMatchObject({ chat_id: GROUP, text: 'Line 3?', message_thread_id: 77 });
    expect(await h.invoke('notify', ['Main.'], ctx)).toMatchObject({ ok: true });
    expect(api.sent().at(-1)).toEqual({ chat_id: GROUP, text: 'Main.' });
    expect(await h.invoke('notify', ['Shh'], { ...ctx })).toMatchObject({ ok: true });
    const before = api.sent().length;
    expect(await h.invoke('notify', ['Shh', { threadId: 'quiet' }], ctx)).toEqual({ ok: false, channel: 'luna', muted: true, attached: 0 });
    expect(api.sent()).toHaveLength(before);

    const flat = new FakeBotApi();
    flat.forum = false;
    await handler(flat, { practice: thread() }).invoke('notify', ['Line 3?', { threadId: 'practice' }], ctx);
    expect(flat.sent().at(-1)).toEqual({ chat_id: GROUP, text: '[Practice] Line 3?' });
  });
});

describe('TelegramInbox with threads', () => {
  let dir: string;
  let inbox: TelegramInbox | undefined;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-topics-'));
    fs.writeFileSync(path.join(dir, 'inbox.json'), JSON.stringify({ '111': 1 }));
  });
  afterEach(() => {
    inbox?.stop();
    inbox = undefined;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('routes a message in a topic to its thread and answers in that topic; a labelled reply goes to its thread', async () => {
    const api = new FakeBotApi();
    const delivered: Array<{ sessionId: string; text: string; via: MessageVia }> = [];
    const events: HostEvent[] = [];
    const listeners = new Set<{ sessionId: string; fn: (m: ChatMessage) => void }>();
    const hints: ThreadHint[] = [];
    const practice: InboundThread = { sessionId: 's-practice', threadId: 'practice', title: 'Practice', topicId: 77 };
    const labelled: InboundThread = { sessionId: 's-shop', threadId: 'shop', title: 'Shopping' };
    const target = {
      sessionFor: async () => 's-main',
      characterName: () => 'Luna',
      send: async (sessionId: string, text: string, via: MessageVia) => {
        delivered.push({ sessionId, text, via });
        for (const l of listeners) if (l.sessionId === sessionId) l.fn({ id: 'r', sessionId, role: 'assistant', content: `re: ${text}`, createdAt: '', turnId: 't' });
      },
      onMessage: (sessionId: string, fn: (m: ChatMessage) => void) => {
        const e = { sessionId, fn };
        listeners.add(e);
        return () => void listeners.delete(e);
      },
      emit: (e: HostEvent) => void events.push(e),
      homeDir: () => dir,
      threadFor: async (_ref: string, _channel: MessagingChannel, hint: ThreadHint) => {
        hints.push(hint);
        if (hint.topicId === 77) return practice;
        if (hint.replyToText?.startsWith('[Shopping]')) return labelled;
        return undefined;
      },
    };
    const chat = { id: Number(GROUP), type: 'supergroup', title: 'Luna' };
    api.batches.push([
      { update_id: 1, message: { message_id: 10, text: 'my line', chat, from: { id: 5, is_bot: false }, message_thread_id: 77, is_topic_message: true } },
      { update_id: 2, message: { message_id: 11, text: 'got milk', chat, from: { id: 5, is_bot: false }, reply_to_message: { message_id: 9, text: '[Shopping] Milk?' } } },
      { update_id: 3, message: { message_id: 12, text: 'hello', chat, from: { id: 5, is_bot: false } } },
    ]);
    inbox = new TelegramInbox({ channels: async () => [lunaGroup], target, stateFile: path.join(dir, 'inbox.json'), logger, fetchImpl: api.fetch, sleep: async () => undefined });
    void inbox.refresh();
    const start = Date.now();
    while (api.sent().length < 3 && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 5));

    expect(delivered.map((d) => [d.sessionId, d.text])).toEqual([['s-practice', 'my line'], ['s-shop', 'got milk'], ['s-main', 'hello']]);
    expect(api.sent()).toEqual([
      { chat_id: GROUP, text: 're: my line', message_thread_id: 77 },
      { chat_id: GROUP, text: '[Shopping] re: got milk' },
      { chat_id: GROUP, text: 're: hello' },
    ]);
    expect(api.calls.find((c) => c.method === 'sendChatAction')!.body).toMatchObject({ message_thread_id: 77 });
    expect(events.map((e) => (e.data as { threadId?: string }).threadId)).toEqual(['practice', 'shop', undefined]);
    expect(hints[0]).toEqual({ topicId: 77 });
  });
});
