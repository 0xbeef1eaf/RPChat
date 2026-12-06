/**
 * Chat threads (`sdk.chat.threads`) on Telegram. When a character's own channel is a forum
 * supergroup (topics switched on), each thread gets a forum topic of its own: created the first
 * time something goes to the thread (`createForumTopic`), stored on the thread, and used as
 * `message_thread_id` from then on. A reply written in that topic goes back into the thread.
 *
 * Anywhere else (a private chat with the bot, a group without topics) messages for a thread go to
 * the main chat, labelled "[Thread title] …". A reply to such a labelled message goes back into
 * the thread too; anything else written there goes to the main conversation.
 */
import type { MessagingChannel } from '@rp/shared';
import { telegramApiUrl } from './messaging.js';

/** A chat thread as the messaging side sees it. */
export interface MessagingThread {
  /** The thread's session. */
  sessionId: string;
  /** The character's id for it. */
  id: string;
  title: string;
  muted?: boolean;
  /** Topics already opened for it, by channel name. */
  topics?: Record<string, { chatId: string; topicId: number }>;
}

/** Where one message for a thread goes in a channel. */
export interface ThreadPlacement {
  /** Telegram's `message_thread_id`: the thread's forum topic. */
  topicId?: number;
  /** Put in front of the text where there is no topic: "[Title] ". */
  prefix?: string;
}

export interface TopicLogger {
  debug(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
}

export interface TelegramTopicsDeps {
  /** Store a topic on the thread (`Session.thread.topics`). */
  saveTopic(sessionId: string, channelName: string, topic: { chatId: string; topicId: number }): Promise<void>;
  logger: TopicLogger;
  fetchImpl?: typeof fetch;
}

/** Telegram allows topic names of up to 128 characters. */
export const TOPIC_NAME_MAX = 128;

/** Pure: the label a thread's message carries in a chat without topics. */
export function threadPrefix(title: string): string {
  return `[${title}] `;
}

/** Pure: the thread a reply to a labelled message belongs to (by the "[Title]" it starts with). */
export function threadFromLabel<T extends { title: string }>(text: string | undefined, threads: T[]): T | undefined {
  if (!text || !text.startsWith('[')) return undefined;
  return [...threads].sort((a, b) => b.title.length - a.title.length).find((t) => text.startsWith(threadPrefix(t.title).trimEnd()));
}

/** Pure: the thread whose topic in this channel (and chat) is `topicId`. */
export function threadFromTopic<T extends Pick<MessagingThread, 'topics'>>(channel: Pick<MessagingChannel, 'name' | 'chatId'>, topicId: number, threads: T[]): T | undefined {
  const chatId = channel.chatId?.trim() ?? '';
  return threads.find((t) => {
    const topic = t.topics?.[channel.name];
    return topic !== undefined && topic.topicId === topicId && topic.chatId === chatId;
  });
}

/** Works out, and opens when needed, where a thread's messages go in a Telegram channel. */
export class TelegramTopics {
  /** Whether a chat is a forum, per `<bot id>:<chat id>`; only answers Telegram gave are kept. */
  private readonly forums = new Map<string, boolean>();
  /** Topics being created right now, so two messages at once do not open two. */
  private readonly creating = new Map<string, Promise<number | undefined>>();

  constructor(private readonly deps: TelegramTopicsDeps) {}

  private get fetch(): typeof fetch {
    return this.deps.fetchImpl ?? fetch;
  }

  /** Whether the channel's chat is a forum supergroup (`getChat` → `is_forum`); false when unknown. */
  async isForum(channel: MessagingChannel): Promise<boolean> {
    const token = channel.token?.trim() ?? '';
    const chatId = channel.chatId?.trim() ?? '';
    if (channel.kind !== 'telegram' || !token || !chatId) return false;
    const key = `${token.split(':')[0]}:${chatId}`;
    const known = this.forums.get(key);
    if (known !== undefined) return known;
    const result = await this.call(token, 'getChat', { chat_id: chatId });
    if (result === undefined) return false;
    const forum = (result as { is_forum?: unknown }).is_forum === true;
    this.forums.set(key, forum);
    return forum;
  }

  /** Forget what is known about chats (the channel settings changed). */
  reset(): void {
    this.forums.clear();
  }

  /**
   * Where a message for `thread` goes in `channel`: its topic in a forum (opened now if it has
   * none), else the "[Title] " label. No thread (the main conversation): nothing special.
   */
  async placement(channel: MessagingChannel, thread: MessagingThread | null | undefined): Promise<ThreadPlacement> {
    if (!thread) return {};
    if (channel.kind !== 'telegram') return { prefix: threadPrefix(thread.title) };
    const chatId = channel.chatId?.trim() ?? '';
    const stored = thread.topics?.[channel.name];
    if (stored && stored.chatId === chatId) return { topicId: stored.topicId };
    if (!(await this.isForum(channel))) return { prefix: threadPrefix(thread.title) };
    const key = `${channel.name}\u0000${thread.sessionId}`;
    let pending = this.creating.get(key);
    if (!pending) {
      pending = this.createTopic(channel, thread).finally(() => this.creating.delete(key));
      this.creating.set(key, pending);
    }
    const topicId = await pending;
    return topicId !== undefined ? { topicId } : { prefix: threadPrefix(thread.title) };
  }

  private async createTopic(channel: MessagingChannel, thread: MessagingThread): Promise<number | undefined> {
    const token = channel.token!.trim();
    const chatId = channel.chatId!.trim();
    const name = thread.title.length > TOPIC_NAME_MAX ? `${thread.title.slice(0, TOPIC_NAME_MAX - 1)}…` : thread.title;
    const result = await this.call(token, 'createForumTopic', { chat_id: chatId, name });
    const topicId = (result as { message_thread_id?: unknown } | undefined)?.message_thread_id;
    if (typeof topicId !== 'number') {
      this.deps.logger.warn(`[telegram] could not open a topic for thread "${thread.title}" on "${channel.name}" (is the bot an admin with "Manage topics"?); using labelled messages`);
      return undefined;
    }
    try {
      await this.deps.saveTopic(thread.sessionId, channel.name, { chatId, topicId });
    } catch (err) {
      this.deps.logger.warn(`[telegram] could not store the topic of thread "${thread.title}"`, err);
    }
    return topicId;
  }

  /** One Bot API call; its `result`, or undefined when Telegram says no or cannot be reached. */
  private async call(token: string, method: string, body: Record<string, unknown>): Promise<unknown> {
    try {
      const res = await this.fetch(telegramApiUrl(token, method), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const payload = (await res.json().catch(() => undefined)) as { ok?: unknown; result?: unknown } | undefined;
      if (!res.ok || payload?.ok === false) {
        this.deps.logger.debug(`[telegram] ${method} failed: HTTP ${res.status}`);
        return undefined;
      }
      return payload?.result;
    } catch (err) {
      this.deps.logger.debug(`[telegram] ${method} failed`, err);
      return undefined;
    }
  }
}
