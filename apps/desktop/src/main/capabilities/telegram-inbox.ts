/**
 * Replies from the user's phone: the other half of a character's own Telegram thread.
 *
 * For every telegram channel tied to a character (and not switched off with `receive: false`) the
 * app long-polls the bot's `getUpdates` — no server, no open port. A message from the channel's own
 * chat goes into the character's chat as a user message (`via` the channel), the character answers
 * as usual, and the answer is sent back to the thread. A character the user has not started a chat
 * with yet is never started from here: the thread is told to start one in the app first. Anything else that reaches the bot — a
 * stranger who found it, another group — is dropped, so the bot stays usable by the user alone.
 *
 * Several channels may share one bot (one group per character): there is one poller per token, and
 * each message is routed by its chat id. The last update handled is kept per bot id (never the
 * token) in a small JSON file, so after a restart the app catches up on what arrived while it was
 * closed (Telegram keeps undelivered updates for 24 hours) — except the very first time it reads a
 * bot, when whatever is waiting (typically the "hi" sent to find the chat id) is skipped.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatMessage, HostEvent, MessageVia, MessagingChannel, TelegramChat } from '@rp/shared';
import { TELEGRAM_TOKEN_RE, buildMessageRequest, telegramApiUrl, telegramChatsFromUpdates } from './messaging.js';

/** Seconds Telegram holds a `getUpdates` open waiting for a message. */
export const POLL_TIMEOUT_S = 25;
/** Telegram rejects messages over 4096 characters; replies are split below that. */
export const TELEGRAM_CHUNK_CHARS = 4000;
/** "typing…" lasts about five seconds on the phone; refreshed this often while the character thinks. */
const TYPING_REFRESH_MS = 4000;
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

/** The channels the inbox reads: telegram, tied to a character, with a valid token and a chat id. */
export function receivingChannels(channels: MessagingChannel[]): MessagingChannel[] {
  return channels.filter(
    (c) => c.kind === 'telegram' && c.character && c.receive !== false && TELEGRAM_TOKEN_RE.test(c.token?.trim() ?? '') && (c.chatId?.trim() ?? '') !== '',
  );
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

interface TelegramUpdate {
  update_id?: unknown;
  message?: {
    text?: unknown;
    caption?: unknown;
    chat?: { id?: unknown; username?: unknown };
    from?: { is_bot?: unknown; first_name?: unknown; username?: unknown };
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
          if (signal.aborted) break;
          await this.handle(token, channels, update).catch((err: unknown) => this.deps.logger.warn(`[telegram] handling an update for bot ${botId(token)} failed`, err));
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

  private async handle(token: string, channels: MessagingChannel[], update: TelegramUpdate): Promise<void> {
    const message = update.message;
    if (!message || message.from?.is_bot === true) return;
    const channel = channels.find((c) => chatMatches(c, message.chat));
    if (!channel) {
      this.deps.logger.debug(`[telegram] bot ${botId(token)}: ignored a message from a chat no channel sends to`);
      return;
    }
    const characterRef = channel.character!;
    const text = typeof message.text === 'string' ? message.text : '';
    if (!text.trim()) {
      await this.sendText(channel, 'Only text reaches me from here for now.');
      return;
    }
    const sessionId = await this.deps.target.sessionFor(characterRef);
    if (!sessionId) {
      await this.sendText(channel, `${this.deps.target.characterName(characterRef)} hasn't been started yet. Start a chat with them in the app first, then you can reply here.`);
      return;
    }
    const via: MessageVia = { kind: 'telegram', channel: channel.name };
    this.deps.target.emit({ name: 'message-received', data: { characterRef, channel: channel.name, kind: 'telegram', text }, at: new Date().toISOString() });
    const replies: string[] = [];
    const unsubscribe = this.deps.target.onMessage(sessionId, (m) => {
      // The turn's own answer: background text (timers, events) has no turn id and stays in the app.
      if (m.role === 'assistant' && m.turnId && !m.error && m.content.trim()) replies.push(m.content);
    });
    const typing = this.keepTyping(channel);
    try {
      await this.deps.target.send(sessionId, text, via);
    } catch (err) {
      // The details stay in the app (its chat shows the error); the phone only learns it failed.
      this.deps.logger.warn(`[telegram] the reply to a message on "${channel.name}" failed`, err);
      await this.sendText(channel, 'Something went wrong answering that — the app has the details.');
      return;
    } finally {
      unsubscribe();
      typing();
    }
    for (const reply of replies) {
      for (const chunk of splitForTelegram(reply)) await this.sendText(channel, chunk);
    }
  }

  /** Shows "typing…" in the thread until the returned function is called. */
  private keepTyping(channel: MessagingChannel): () => void {
    const token = channel.token!.trim();
    const ping = (): void => {
      void this.fetch(telegramApiUrl(token, 'sendChatAction'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: channel.chatId!.trim(), action: 'typing' }),
      }).catch(() => undefined);
    };
    ping();
    const timer = setInterval(ping, TYPING_REFRESH_MS);
    return () => clearInterval(timer);
  }

  private async sendText(channel: MessagingChannel, text: string): Promise<void> {
    const request = buildMessageRequest(channel, text);
    if (!request) return;
    const res = await this.fetch(request.url, { method: request.method, headers: request.headers, ...(request.body !== undefined ? { body: request.body } : {}) });
    if (!res.ok) this.deps.logger.warn(`[telegram] sending a reply to "${channel.name}" failed: HTTP ${res.status}`);
  }

  private async getUpdates(token: string, offset: number | undefined, timeoutS: number, signal: AbortSignal): Promise<TelegramUpdate[]> {
    const query = new URLSearchParams({ timeout: String(timeoutS) });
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
