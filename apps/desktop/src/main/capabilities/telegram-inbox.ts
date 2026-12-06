/**
 * Replies from the user's phone: the other half of a character's own Telegram thread.
 *
 * For every telegram channel tied to a character (and not switched off with `receive: false`) the
 * app long-polls the bot's `getUpdates` — no server, no open port. A message from the channel's own
 * chat goes into the character's chat as a user message (`via` the channel), the character answers
 * as usual, and the answer is sent back to the thread. A character the user has not started a chat
 * with yet is never started from here: the thread is told to start one in the app first.
 *
 * Photos are saved into the character's home folder under `telegram/` and named in the message as
 * `[photo: telegram/<file>]`, where `sdk.vision.look()` / `meta()` can open them. A photo sent the
 * ordinary way arrives recompressed with its EXIF stripped by Telegram; one sent as a file keeps
 * the original bytes, metadata included. An album arrives as one message. Anything else that reaches the bot — a
 * stranger who found it, another group — is dropped, so the bot stays usable by the user alone.
 *
 * Buttons a character put under its messages (`sdk.messaging.notify(text, { buttons })`) come back
 * as `callback_query` updates: a tap from the channel's own chat raises `message-button` for the
 * character, with no model turn, and the message notes which button was tapped.
 *
 * Chat threads (`sdk.chat.threads`): in a forum group each thread has a topic, and a message
 * written in a thread's topic goes into that thread (`threadFor`); its answer goes back to the topic.
 * In a chat without topics, a reply to a message labelled "[Thread title]" goes into that thread.
 *
 * Several channels may share one bot (one group per character): there is one poller per token, and
 * each message is routed by its chat id. The last update handled is kept per bot id (never the
 * token) in a small JSON file, so after a restart the app catches up on what arrived while it was
 * closed (Telegram keeps undelivered updates for 24 hours) — except the very first time it reads a
 * bot, when whatever is waiting (typically the "hi" sent to find the chat id) is skipped.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatMessage, HostEvent, MessageVia, MessagingChannel, TelegramChat } from '@rp/shared';
import { BUTTON_KEEP_PREFIX, BUTTON_ONCE_PREFIX, buildMessageRequest, readsReplies, telegramApiUrl, telegramChatsFromUpdates } from './messaging.js';

/** Seconds Telegram holds a `getUpdates` open waiting for a message. */
export const POLL_TIMEOUT_S = 25;
/** Telegram rejects messages over 4096 characters; replies are split below that. */
export const TELEGRAM_CHUNK_CHARS = 4000;
/** "typing…" lasts about five seconds on the phone; refreshed this often while the character thinks. */
const TYPING_REFRESH_MS = 4000;
/** Bots may download files up to 20 MB through the Bot API. */
export const PHOTO_MAX_BYTES = 20 * 1024 * 1024;
/** Folder inside the character's home that photos from the thread are saved in. */
export const PHOTO_DIR = 'telegram';
const PHOTO_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/gif': 'gif',
};
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 60_000;

export interface InboxLogger {
  info(message: string, ...rest: unknown[]): void;
  warn(message: string, ...rest: unknown[]): void;
  debug(message: string, ...rest: unknown[]): void;
}

/** What the inbox needs from the engine to hand a message to a character and hear its answer. */
export interface InboundTarget {
  /** The character's chat, or undefined when the user has not started one (it is never created here). */
  sessionFor(characterRef: string): Promise<string | undefined>;
  /** The character's display name, for the note sent when it has no chat yet. */
  characterName(characterRef: string): string;
  /** Deliver a user message; resolves when the turn that answered it has finished. */
  send(sessionId: string, text: string, via: MessageVia): Promise<void>;
  /** Watch the messages added to one session; returns the unsubscribe. */
  onMessage(sessionId: string, listener: (message: ChatMessage) => void): () => void;
  /** Raise a host event (scoped to the character through `data.characterRef`). */
  emit(event: HostEvent): void;
  /** Absolute path of the character's home folder (`sdk.files`), where photos are saved. */
  homeDir(characterRef: string): string;
  /**
   * The chat thread a message belongs to: by its forum topic, or by the "[Title]" label of the
   * message it replies to. Undefined for the main conversation.
   */
  threadFor?(characterRef: string, channel: MessagingChannel, hint: ThreadHint): Promise<InboundThread | undefined>;
}

/** What a Telegram message says about the thread it is in. */
export interface ThreadHint {
  /** `message_thread_id` of a message in a forum topic. */
  topicId?: number;
  /** The text of the message it replies to. */
  replyToText?: string;
}

/** A chat thread a message from the phone goes into. */
export interface InboundThread {
  sessionId: string;
  /** The character's id for the thread. */
  threadId: string;
  title: string;
  /** Its forum topic in this channel, when it has one. */
  topicId?: number;
}

/** Pure: the thread hint of a message (its topic and what it replies to). */
export function threadHintOf(message: { message_thread_id?: unknown; is_topic_message?: unknown; reply_to_message?: { text?: unknown; message_id?: unknown } } | undefined): ThreadHint {
  if (!message) return {};
  const hint: ThreadHint = {};
  if (message.is_topic_message === true && typeof message.message_thread_id === 'number') hint.topicId = message.message_thread_id;
  // In a forum, every message in a topic "replies" to the topic's first message; only a real reply counts.
  const reply = message.reply_to_message;
  if (reply && typeof reply.text === 'string' && reply.message_id !== message.message_thread_id) hint.replyToText = reply.text;
  return hint;
}

export interface TelegramInboxDeps {
  channels(): Promise<MessagingChannel[]>;
  target: InboundTarget;
  /** JSON file holding the last update id handled per bot. */
  stateFile: string;
  logger: InboxLogger;
  fetchImpl?: typeof fetch;
  /** Overridable for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** The channels the inbox reads: telegram, tied to a character, with a valid token and a chat id (`readsReplies`). */
export function receivingChannels(channels: MessagingChannel[]): MessagingChannel[] {
  return channels.filter(readsReplies);
}
/** Pure: whether a Telegram `chat` object is the one a channel sends to (numeric id or `@username`). */
export function chatMatches(channel: MessagingChannel, chat: { id?: unknown; username?: unknown } | undefined): boolean {
  const want = channel.chatId?.trim() ?? '';
  if (!chat || !want) return false;
  if (want.startsWith('@')) return typeof chat.username === 'string' && want.slice(1).toLowerCase() === chat.username.toLowerCase();
  return (typeof chat.id === 'number' || typeof chat.id === 'string') && String(chat.id) === want;
}

/** Pure: a reply cut into Telegram-sized pieces, preferring to break at a newline, then a space. */
export function splitForTelegram(text: string, max = TELEGRAM_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export interface TelegramUpdate {
  update_id?: unknown;
  message?: {
    text?: unknown;
    caption?: unknown;
    media_group_id?: unknown;
    photo?: Array<{ file_id?: unknown; file_size?: unknown; width?: unknown; height?: unknown }>;
    document?: { file_id?: unknown; file_size?: unknown; mime_type?: unknown; file_name?: unknown };
    location?: { latitude?: unknown; longitude?: unknown; horizontal_accuracy?: unknown; live_period?: unknown };
    chat?: { id?: unknown; username?: unknown };
    from?: { is_bot?: unknown; first_name?: unknown; username?: unknown };
    /** The forum topic the message is in (with `is_topic_message`). */
    message_thread_id?: unknown;
    is_topic_message?: unknown;
    reply_to_message?: { text?: unknown; message_id?: unknown };
  };
  /** A tap on one of the inline buttons `sdk.messaging` put under a message. */
  callback_query?: {
    id?: unknown;
    data?: unknown;
    from?: { is_bot?: unknown };
    message?: {
      message_id?: unknown;
      text?: unknown;
      chat?: { id?: unknown; username?: unknown };
      reply_markup?: { inline_keyboard?: unknown };
      message_thread_id?: unknown;
      is_topic_message?: unknown;
    };
  };
}

/**
 * What `getUpdates` asks for. Telegram remembers the last list per bot, so it is always given:
 * the messages the inbox reads, the kinds the Settings chat picker learns chat ids from, and
 * button taps.
 */
export const ALLOWED_UPDATES = ['message', 'edited_message', 'channel_post', 'my_chat_member', 'callback_query'] as const;

/** One button tap, read out of a `callback_query`. */
export interface ButtonTap {
  queryId: string;
  id: string;
  label: string;
  /** The keyboard stays (`keepButtons`): every tap counts, and the message is left as it is. */
  keep: boolean;
  messageId: string;
  /** The message's own text, to mark which button was tapped. */
  text?: string;
  chat: { id?: unknown; username?: unknown } | undefined;
}

/**
 * Pure: a tap on a button rpchat made (its callback data starts with one of our prefixes), with the
 * label read back from the message's own keyboard. Anything else — another bot's data, a tap with
 * no message (an inline-mode one) — is undefined.
 */
export function buttonTapOf(query: TelegramUpdate['callback_query']): ButtonTap | undefined {
  if (!query || typeof query.id !== 'string' || typeof query.data !== 'string' || query.from?.is_bot === true) return undefined;
  const keep = query.data.startsWith(BUTTON_KEEP_PREFIX);
  if (!keep && !query.data.startsWith(BUTTON_ONCE_PREFIX)) return undefined;
  const id = query.data.slice((keep ? BUTTON_KEEP_PREFIX : BUTTON_ONCE_PREFIX).length);
  const message = query.message;
  if (!id || !message || (typeof message.message_id !== 'number' && typeof message.message_id !== 'string')) return undefined;
  const rows = Array.isArray(message.reply_markup?.inline_keyboard) ? (message.reply_markup.inline_keyboard as unknown[]) : [];
  const key = rows
    .flatMap((row) => (Array.isArray(row) ? (row as Array<{ text?: unknown; callback_data?: unknown }>) : []))
    .find((k) => k && k.callback_data === query.data);
  return {
    queryId: query.id,
    id,
    label: typeof key?.text === 'string' ? key.text : id,
    keep,
    messageId: String(message.message_id),
    ...(typeof message.text === 'string' ? { text: message.text } : {}),
    chat: message.chat,
  };
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

export class TelegramInbox {
  private readonly pollers = new Map<string, AbortController>();
  /** Chats each bot has heard from, newest first, for the Settings picker (`chats`). */
  private readonly seen = new Map<string, TelegramChat[]>();
  private offsets: Record<string, number> | undefined;
  private stopped = false;

  constructor(private readonly deps: TelegramInboxDeps) {}

  private get fetch(): typeof fetch {
    return this.deps.fetchImpl ?? fetch;
  }

  /** Start reading the bots the settings now call for and stop the ones they no longer do. */
  async refresh(): Promise<void> {
    if (this.stopped) return;
    const tokens = new Set(receivingChannels(await this.deps.channels()).map((c) => c.token!.trim()));
    for (const [token, controller] of this.pollers) {
      if (!tokens.has(token)) {
        controller.abort();
        this.pollers.delete(token);
        this.deps.logger.info(`[telegram] stopped reading bot ${botId(token)}`);
      }
    }
    for (const token of tokens) {
      if (this.pollers.has(token)) continue;
      const controller = new AbortController();
      this.pollers.set(token, controller);
      this.deps.logger.info(`[telegram] reading bot ${botId(token)} for replies`);
      void this.poll(token, controller.signal);
    }
  }

  /** Whether a bot is being read right now (its pending updates are then consumed here). */
  isReading(token: string): boolean {
    return this.pollers.has(token.trim());
  }

  /**
   * Chats a bot the inbox reads has heard from. Reading consumes the bot's pending updates, so the
   * Settings picker merges these with what `getUpdates` still has.
   */
  chats(token: string): TelegramChat[] {
    return [...(this.seen.get(token.trim()) ?? [])];
  }

  stop(): void {
    this.stopped = true;
    for (const controller of this.pollers.values()) controller.abort();
    this.pollers.clear();
  }

  private async poll(token: string, signal: AbortSignal): Promise<void> {
    const sleep = this.deps.sleep ?? defaultSleep;
    let backoff = RETRY_MIN_MS;
    let offset = await this.loadOffset(token);
    while (!signal.aborted) {
      try {
        if (offset === undefined) {
          // First time this bot is read: skip whatever is already waiting.
          const waiting = await this.getUpdates(token, undefined, 0, signal);
          offset = nextOffset(waiting, 0);
          this.remember(token, waiting);
          await this.saveOffset(token, offset);
          continue;
        }
        const updates = await this.getUpdates(token, offset, POLL_TIMEOUT_S, signal);
        backoff = RETRY_MIN_MS;
        if (updates.length === 0) continue;
        this.remember(token, updates);
        offset = nextOffset(updates, offset);
        // Saved before handling: a crash mid-reply loses that reply rather than repeating the message.
        await this.saveOffset(token, offset);
        const channels = receivingChannels(await this.deps.channels()).filter((c) => c.token!.trim() === token);
        for (const update of updates) {
          if (!update.callback_query) continue;
          await this.handleTap(token, channels, update.callback_query).catch((err: unknown) => this.deps.logger.warn(`[telegram] handling a button tap for bot ${botId(token)} failed`, err));
        }
        for (const group of groupAlbums(updates.filter((u) => !u.callback_query))) {
          if (signal.aborted) break;
          await this.handle(token, channels, group).catch((err: unknown) => this.deps.logger.warn(`[telegram] handling an update for bot ${botId(token)} failed`, err));
        }
      } catch (err) {
        if (signal.aborted) break;
        if (err instanceof HttpError && err.status === 401) {
          this.deps.logger.warn(`[telegram] bot ${botId(token)} refused its token; not reading it until the channel changes`);
          break;
        }
        // 409: another getUpdates (the Settings picker) took over the connection; just come back.
        const wait = err instanceof HttpError && err.status === 409 ? RETRY_MIN_MS : backoff;
        if (!(err instanceof HttpError && err.status === 409)) {
          this.deps.logger.debug(`[telegram] polling bot ${botId(token)} failed; retrying in ${wait} ms`, err);
          backoff = Math.min(backoff * 2, RETRY_MAX_MS);
        }
        await sleep(wait, signal);
      }
    }
  }

  /** One message, or the messages of one album (all from the same chat). */
  private async handle(token: string, channels: MessagingChannel[], group: TelegramUpdate[]): Promise<void> {
    const messages = group.map((u) => u.message).filter((m): m is NonNullable<TelegramUpdate['message']> => Boolean(m) && m!.from?.is_bot !== true);
    const first = messages[0];
    if (!first) return;
    const channel = channels.find((c) => chatMatches(c, first.chat));
    if (!channel) {
      this.deps.logger.debug(`[telegram] bot ${botId(token)}: ignored a message from a chat no channel sends to`);
      return;
    }
    const characterRef = channel.character!;
    const words = messages
      .map((m) => (typeof m.text === 'string' ? m.text : typeof m.caption === 'string' ? m.caption : '').trim())
      .filter(Boolean)
      .join('\n');
    const files = messages.flatMap((m) => {
      const file = photoOf(m);
      if (!file) return [];
      return [typeof m.caption === 'string' && m.caption.trim() ? { ...file, caption: m.caption.trim() } : file];
    });
    const location = messages.map(locationOf).find((l) => l !== undefined);
    if (!words && files.length === 0 && !location) {
      await this.sendText(channel, messages.some((m) => m.document) ? 'Only photos come through as files from here, not other kinds of file.' : 'Only text, photos and locations reach me from here for now.');
      return;
    }
    const hint = threadHintOf(first);
    const thread = this.deps.target.threadFor ? await this.deps.target.threadFor(characterRef, channel, hint).catch(() => undefined) : undefined;
    // Answers go where the message came from: the thread's topic, else the same topic, else labelled.
    const place: Placement = thread
      ? thread.topicId !== undefined ? { topicId: thread.topicId } : { prefix: `[${thread.title}] ` }
      : hint.topicId !== undefined ? { topicId: hint.topicId } : {};
    const sessionId = thread?.sessionId ?? (await this.deps.target.sessionFor(characterRef));
    if (!sessionId) {
      await this.sendText(channel, `${this.deps.target.characterName(characterRef)} hasn't been started yet. Start a chat with them in the app first, then you can reply here.`, place);
      return;
    }
    const photos: SavedPhoto[] = [];
    for (const file of files) {
      try {
        photos.push(await this.savePhoto(token, characterRef, file));
      } catch (err) {
        this.deps.logger.warn(`[telegram] saving a photo from "${channel.name}" failed`, err);
        await this.sendText(channel, err instanceof PhotoError ? err.message : 'A photo could not be downloaded, so it did not reach the app.', place);
      }
    }
    if (!words && photos.length === 0 && !location) return;
    // Coordinates never go in the text: the transcript is sent to the model provider. Pack code gets them from the event.
    const text = [...photos.map((p) => `[photo: ${p.path}]`), ...(location ? ['[location shared]'] : []), words].filter(Boolean).join('\n');
    const via: MessageVia = { kind: 'telegram', channel: channel.name, ...(photos.length > 0 ? { photos: photos.map((p) => p.path) } : {}) };
    // Raised before the message is queued for the chat; its handlers run on their own, so they may
    // finish before or after onUserMessage. Logic that must run before the reply belongs in
    // onUserMessage, whose input carries the same origin as `source`.
    this.deps.target.emit({
      name: 'message-received',
      data: { characterRef, channel: channel.name, kind: 'telegram', text, photos: photos.map((p) => ({ ...p })), ...(location ? { location: { ...location } } : {}), ...(thread ? { threadId: thread.threadId } : {}) },
      at: new Date().toISOString(),
    });
    const replies: string[] = [];
    const unsubscribe = this.deps.target.onMessage(sessionId, (m) => {
      // The turn's own answer: background text (timers, events) has no turn id and stays in the app.
      if (m.role === 'assistant' && m.turnId && !m.error && m.content.trim()) replies.push(m.content);
    });
    const typing = this.keepTyping(channel, place.topicId);
    try {
      await this.deps.target.send(sessionId, text, via);
    } catch (err) {
      // The details stay in the app (its chat shows the error); the phone only learns it failed.
      this.deps.logger.warn(`[telegram] the reply to a message on "${channel.name}" failed`, err);
      await this.sendText(channel, 'Something went wrong answering that — the app has the details.', place);
      return;
    } finally {
      unsubscribe();
      typing();
    }
    for (const reply of replies) {
      for (const chunk of splitForTelegram(place.prefix ? `${place.prefix}${reply}` : reply)) await this.sendText(channel, chunk, place);
    }
  }

  /**
   * A tap on a button under one of the character's messages: the spinner on the phone is stopped
   * at once, the character gets `message-button` (no model turn), and unless the buttons were
   * meant to stay, the keyboard is replaced by a line saying which one was tapped. Taps from any
   * chat but the channel's own are answered (so the phone stops spinning) and otherwise ignored.
   */
  private async handleTap(token: string, channels: MessagingChannel[], query: NonNullable<TelegramUpdate['callback_query']>): Promise<void> {
    const tap = buttonTapOf(query);
    const channel = tap ? channels.find((c) => chatMatches(c, tap.chat)) : undefined;
    if (typeof query.id === 'string') await this.call(token, 'answerCallbackQuery', { callback_query_id: query.id });
    if (!tap || !channel) {
      this.deps.logger.debug(`[telegram] bot ${botId(token)}: ignored a button tap that is not ours or not from a channel's chat`);
      return;
    }
    const hint = threadHintOf(query.message);
    const thread = this.deps.target.threadFor && (hint.topicId !== undefined || tap.text !== undefined)
      ? await this.deps.target.threadFor(channel.character!, channel, hint.topicId !== undefined ? { topicId: hint.topicId } : { replyToText: tap.text! }).catch(() => undefined)
      : undefined;
    this.deps.target.emit({
      name: 'message-button',
      data: { characterRef: channel.character!, channel: channel.name, kind: 'telegram', id: tap.id, label: tap.label, messageId: tap.messageId, ...(thread ? { threadId: thread.threadId } : {}) },
      at: new Date().toISOString(),
    });
    if (tap.keep) return;
    const chatId = channel.chatId!.trim();
    const edited = tap.text !== undefined
      ? await this.call(token, 'editMessageText', { chat_id: chatId, message_id: Number(tap.messageId), text: markTapped(tap.text, tap.label) })
      : false;
    if (!edited) await this.call(token, 'editMessageReplyMarkup', { chat_id: chatId, message_id: Number(tap.messageId), reply_markup: { inline_keyboard: [] } });
  }

  /** One Bot API call with a JSON body; false (logged) when Telegram says no or cannot be reached. */
  private async call(token: string, method: string, body: Record<string, unknown>): Promise<boolean> {
    try {
      const res = await this.fetch(telegramApiUrl(token, method), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!res.ok) this.deps.logger.debug(`[telegram] ${method} for bot ${botId(token)} failed: HTTP ${res.status}`);
      return res.ok;
    } catch (err) {
      this.deps.logger.debug(`[telegram] ${method} for bot ${botId(token)} failed`, err);
      return false;
    }
  }

  /** Shows "typing…" in the thread (or the forum topic) until the returned function is called. */
  private keepTyping(channel: MessagingChannel, topicId?: number): () => void {
    const token = channel.token!.trim();
    const ping = (): void => {
      void this.fetch(telegramApiUrl(token, 'sendChatAction'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: channel.chatId!.trim(), action: 'typing', ...(topicId !== undefined ? { message_thread_id: topicId } : {}) }),
      }).catch(() => undefined);
    };
    ping();
    const timer = setInterval(ping, TYPING_REFRESH_MS);
    return () => clearInterval(timer);
  }

  /** Download one photo into `<home>/telegram/` and return its home-relative path. */
  private async savePhoto(token: string, characterRef: string, file: PhotoFile): Promise<SavedPhoto> {
    if (file.size !== undefined && file.size > PHOTO_MAX_BYTES) throw new PhotoError('That photo is over 20 MB, which bots cannot download.');
    const res = await this.fetch(`${telegramApiUrl(token, 'getFile')}?${new URLSearchParams({ file_id: file.id })}`);
    const payload = (await res.json().catch(() => undefined)) as { result?: { file_path?: unknown; file_size?: unknown } } | undefined;
    const filePath = payload?.result?.file_path;
    if (!res.ok || typeof filePath !== 'string' || filePath.includes('..')) throw new Error(`getFile failed: HTTP ${res.status}`);
    const extension = file.extension ?? extensionFromPath(filePath);
    if (!extension) throw new PhotoError('That file does not look like a photo, so it did not reach the app.');
    const download = await this.fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
    if (!download.ok) throw new Error(`download failed: HTTP ${download.status}`);
    const bytes = Buffer.from(await download.arrayBuffer());
    if (bytes.length > PHOTO_MAX_BYTES) throw new PhotoError('That photo is over 20 MB, which bots cannot download.');
    const relative = `${PHOTO_DIR}/${photoName(extension)}`;
    const absolute = path.join(this.deps.target.homeDir(characterRef), ...relative.split('/'));
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    await fs.writeFile(absolute, bytes);
    return {
      path: relative,
      mime: MIME_BY_PHOTO_EXTENSION[extension] ?? 'application/octet-stream',
      bytes: bytes.length,
      asFile: file.asFile,
      ...(file.caption ? { caption: file.caption } : {}),
    };
  }

  private async sendText(channel: MessagingChannel, text: string, place: Placement = {}): Promise<void> {
    const request = buildMessageRequest(channel, text, undefined, place.topicId);
    if (!request) return;
    const res = await this.fetch(request.url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}) });
    if (!res.ok) this.deps.logger.warn(`[telegram] sending a reply to "${channel.name}" failed: HTTP ${res.status}`);
  }

  private async getUpdates(token: string, offset: number | undefined, timeoutS: number, signal: AbortSignal): Promise<TelegramUpdate[]> {
    const query = new URLSearchParams({ timeout: String(timeoutS), allowed_updates: JSON.stringify(ALLOWED_UPDATES) });
    if (offset !== undefined) query.set('offset', String(offset));
    const res = await this.fetch(`${telegramApiUrl(token, 'getUpdates')}?${query}`, { signal });
    const payload = (await res.json().catch(() => undefined)) as { result?: unknown; description?: unknown } | undefined;
    if (!res.ok) throw new HttpError(res.status, typeof payload?.description === 'string' ? payload.description : `HTTP ${res.status}`);
    return Array.isArray(payload?.result) ? (payload.result as TelegramUpdate[]) : [];
  }

  private remember(token: string, updates: TelegramUpdate[]): void {
    const fresh = telegramChatsFromUpdates({ result: updates });
    if (fresh.length === 0) return;
    const ids = new Set(fresh.map((c) => c.id));
    this.seen.set(token, [...fresh, ...(this.seen.get(token) ?? []).filter((c) => !ids.has(c.id))].slice(0, 50));
  }

  private async loadOffset(token: string): Promise<number | undefined> {
    if (!this.offsets) {
      try {
        const parsed = JSON.parse(await fs.readFile(this.deps.stateFile, 'utf8')) as unknown;
        this.offsets = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, number>) : {};
      } catch {
        this.offsets = {};
      }
    }
    const value = this.offsets[botId(token)];
    return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
  }

  private async saveOffset(token: string, offset: number): Promise<void> {
    this.offsets = { ...(this.offsets ?? {}), [botId(token)]: offset };
    try {
      await fs.mkdir(path.dirname(this.deps.stateFile), { recursive: true });
      await fs.writeFile(this.deps.stateFile, JSON.stringify(this.offsets, null, 2));
    } catch (err) {
      this.deps.logger.warn('[telegram] could not save the read position', err);
    }
  }
}

/** Where the inbox's own messages go: a forum topic, or labelled in the main chat. */
interface Placement {
  topicId?: number;
  prefix?: string;
}

interface PhotoFile {
  id: string;
  size?: number;
  /** The caption of the message it came in (an album's sits on one of its photos). */
  caption?: string;
  /** Sent as a file (original bytes, EXIF kept) rather than as a compressed photo. */
  asFile: boolean;
  /** Known from the document's type; a compressed photo's comes from its file path (always .jpg). */
  extension?: string;
}

/** One saved photo, as `message-received` reports it. */
export interface SavedPhoto {
  /** Relative to the character's home folder: `telegram/<timestamp>-<id>.<ext>`. */
  path: string;
  mime: string;
  bytes: number;
  /** Sent as a file: the original, so EXIF (time, GPS) may be there. A compressed photo never has any. */
  asFile: boolean;
  caption?: string;
}

/** A location the user shared, as `message-received` reports it. Never written into the chat text. */
export interface SharedLocation {
  lat: number;
  lon: number;
  accuracyM?: number;
  /** A live location: this is its first position (later updates are not followed). */
  live: boolean;
}

/** Pure: the location pin (or the start of a live location) in a message. */
export function locationOf(message: NonNullable<TelegramUpdate['message']>): SharedLocation | undefined {
  const loc = message.location;
  if (!loc || typeof loc.latitude !== 'number' || typeof loc.longitude !== 'number') return undefined;
  return {
    lat: loc.latitude,
    lon: loc.longitude,
    ...(typeof loc.horizontal_accuracy === 'number' ? { accuracyM: loc.horizontal_accuracy } : {}),
    live: typeof loc.live_period === 'number' && loc.live_period > 0,
  };
}

const MIME_BY_PHOTO_EXTENSION: Record<string, string> = Object.fromEntries(Object.entries(PHOTO_EXTENSIONS).map(([mime, ext]) => [ext, mime]));

/** A failure worth telling the phone about in these words. */
class PhotoError extends Error {}

/**
 * Pure: the photo in a message — the largest size of a compressed photo, or an image sent as a file
 * (original bytes, EXIF kept). Anything else (a PDF, a video, a sticker) is not a photo.
 */
export function photoOf(message: NonNullable<TelegramUpdate['message']>): PhotoFile | undefined {
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const area = (p: { width?: unknown; height?: unknown }): number => (typeof p.width === 'number' && typeof p.height === 'number' ? p.width * p.height : 0);
    const best = [...message.photo].sort((a, b) => area(b) - area(a))[0]!;
    if (typeof best.file_id !== 'string') return undefined;
    return { id: best.file_id, asFile: false, ...(typeof best.file_size === 'number' ? { size: best.file_size } : {}) };
  }
  const doc = message.document;
  if (doc && typeof doc.file_id === 'string' && typeof doc.mime_type === 'string') {
    const extension = PHOTO_EXTENSIONS[doc.mime_type.toLowerCase()];
    if (!extension) return undefined;
    return { id: doc.file_id, extension, asFile: true, ...(typeof doc.file_size === 'number' ? { size: doc.file_size } : {}) };
  }
  return undefined;
}

/** Pure: updates with their albums (adjacent messages sharing a `media_group_id`) gathered into one entry. */
export function groupAlbums(updates: TelegramUpdate[]): TelegramUpdate[][] {
  const groups: TelegramUpdate[][] = [];
  for (const update of updates) {
    const album = update.message?.media_group_id;
    const last = groups.at(-1);
    if (album !== undefined && last && last[0]!.message?.media_group_id === album) last.push(update);
    else groups.push([update]);
  }
  return groups;
}

/** Pure: a message's text with the tapped button noted under it (within Telegram's 4096 characters). */
export function markTapped(text: string, label: string): string {
  const note = `\n\n✓ ${label}`;
  return text.length + note.length > 4096 ? `${text.slice(0, 4096 - note.length - 1)}…${note}` : `${text}${note}`;
}

function extensionFromPath(filePath: string): string | undefined {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  const normalised = ext === 'jpeg' ? 'jpg' : ext;
  return Object.values(PHOTO_EXTENSIONS).includes(normalised) ? normalised : undefined;
}

/** `2026-12-06T09-30-00-123Z-1a2b3c4d.jpg` — sorts chronologically and never collides. */
function photoName(extension: string): string {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}.${extension}`;
}

/** The bot's public user id: the part of the token before the colon. Never the secret. */
function botId(token: string): string {
  return token.trim().split(':')[0] ?? '';
}

function nextOffset(updates: TelegramUpdate[], current: number): number {
  let next = current;
  for (const u of updates) if (typeof u.update_id === 'number' && u.update_id + 1 > next) next = u.update_id + 1;
  return next;
}

/**
 * Settings picker: chats a bot has heard from. When the inbox is reading that bot its pending
 * updates are consumed there, so the chats it remembers are merged in front of a fresh lookup.
 */
export async function telegramChatsWithInbox(
  token: string,
  inbox: Pick<TelegramInbox, 'chats' | 'isReading'>,
  lookup: (token: string) => Promise<TelegramChat[]>,
): Promise<TelegramChat[]> {
  const remembered = inbox.chats(token);
  const fresh = await lookup(token).catch((err: unknown) => {
    if (inbox.isReading(token) && remembered.length > 0) return [];
    throw err;
  });
  const ids = new Set(remembered.map((c) => c.id));
  return [...remembered, ...fresh.filter((c) => !ids.has(c.id))];
}
