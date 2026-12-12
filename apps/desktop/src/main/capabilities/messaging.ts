/**
 * `sdk.messaging`: send text to user-configured channels (webhooks or a command template). Files
 * (`attach`) go to Telegram channels as photos, albums, videos and voice notes (@rp/core
 * message-attachments.ts); other channels send the text alone (`attached: 0`, with a reason).
 */
import { resolveAttachments, sendTelegramMedia, type MessageAttachment, type TelegramTarget, type ToVoiceNote } from '@rp/core';
import type { ActionContext, CapabilityHandler, CommandTemplate, Json, MessagingChannel, TelegramChat } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import type { CommandResult } from '../commands.js';
import type { MessagingThread, TelegramTopics, ThreadPlacement } from './telegram-topics.js';

export const MESSAGING_TIMEOUT_MS = 10_000;
export const MESSAGE_MAX_CHARS = 4000;

export interface MessageRequest {
  url: string;
  method: 'POST' | 'GET';
  headers: Record<string, string>;
  body?: string;
}

/** A bot token from @BotFather: the bot's own user id, a colon, then its secret. */
export const TELEGRAM_TOKEN_RE = /^\d+:[\w-]+$/;

/** The api.telegram.org endpoint for one bot method. `token` must have passed `TELEGRAM_TOKEN_RE`. */
export function telegramApiUrl(token: string, method: string): string {
  return `https://api.telegram.org/bot${token}/${method}`;
}

/**
 * Pure: the chats out of a `getUpdates` response, newest first, one entry per chat. This is how the
 * user finds a chat id — Telegram never tells a bot its chat ids, they only show up once someone
 * writes to the bot (or it is added to a group), so an empty list means "nobody has yet".
 */
export function telegramChatsFromUpdates(payload: unknown): TelegramChat[] {
  const updates = (payload as { result?: unknown } | null)?.result;
  if (!Array.isArray(updates)) return [];
  const seen = new Map<string, TelegramChat>();
  for (const update of [...updates].reverse()) {
    for (const key of ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member']) {
      const chat = (update as Record<string, { chat?: unknown } | undefined>)?.[key]?.chat as
        | { id?: unknown; title?: unknown; username?: unknown; first_name?: unknown; last_name?: unknown; type?: unknown }
        | undefined;
      if (!chat || (typeof chat.id !== 'number' && typeof chat.id !== 'string')) continue;
      const id = String(chat.id);
      if (seen.has(id)) continue;
      const name = typeof chat.title === 'string' && chat.title
        ? chat.title
        : [chat.first_name, chat.last_name].filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ');
      const username = typeof chat.username === 'string' && chat.username ? `@${chat.username}` : '';
      seen.set(id, { id, title: name || username || id, type: typeof chat.type === 'string' ? chat.type : 'unknown' });
    }
  }
  return [...seen.values()];
}

/**
 * Asks Telegram which chats the bot has heard from, so Settings can offer them instead of asking
 * the user to read a chat id out of a raw `getUpdates` response.
 */
export async function fetchTelegramChats(token: string, fetchImpl: typeof fetch = fetch): Promise<TelegramChat[]> {
  const trimmed = token.trim();
  if (!TELEGRAM_TOKEN_RE.test(trimmed)) {
    throw new RpError('INVALID_ARGUMENT', 'That does not look like a bot token; @BotFather gives you `<bot id>:<secret>`');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MESSAGING_TIMEOUT_MS);
  let payload: unknown;
  try {
    const res = await fetchImpl(`${telegramApiUrl(trimmed, 'getUpdates')}?limit=100`, { signal: controller.signal });
    payload = await res.json().catch(() => undefined);
    if (!res.ok) {
      const described = (payload as { description?: unknown } | undefined)?.description;
      throw new RpError('CAPABILITY_FAILED', `Telegram refused the token: ${typeof described === 'string' ? described : `HTTP ${res.status}`}`);
    }
  } catch (err) {
    if (err instanceof RpError) throw err;
    throw new RpError('CAPABILITY_FAILED', `Could not reach Telegram: ${(err as Error).message}`, undefined, { cause: err });
  } finally {
    clearTimeout(timer);
  }
  return telegramChatsFromUpdates(payload);
}

/**
 * Pure: the channels one character may use, its own first, then the shared ones. A channel tied
 * to another character is left out entirely, so it cannot be listed, sent to or even named in an
 * error: each character's thread stays its own.
 */
export function channelsForCharacter(all: MessagingChannel[], ref: string): MessagingChannel[] {
  return [...all.filter((c) => c.character === ref), ...all.filter((c) => !c.character)];
}

/** One button under a message (`notify`/`send` `buttons`). */
export interface MessageButton {
  id: string;
  label: string;
}

/** Telegram allows 64 bytes of callback data; the prefix and the id must fit. */
export const BUTTON_ID_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
export const BUTTON_LABEL_MAX = 40;
export const BUTTONS_MAX = 8;
/** Buttons a phone notification can carry (Android's limit); more are listed under the text. */
export const PHONE_BUTTONS_MAX = 3;
/** Callback data of a button whose keyboard goes away after the first tap. */
export const BUTTON_ONCE_PREFIX = 'rpb:';
/** Callback data of a button that stays (`keepButtons: true`): every tap counts. */
export const BUTTON_KEEP_PREFIX = 'rpk:';

/**
 * Pure: the `buttons` option checked and tidied. Undefined when there are none. Ids must be unique
 * and short (they travel in Telegram's 64-byte callback data); labels are clipped.
 */
export function parseButtons(value: unknown): MessageButton[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', 'buttons must be an array of { id, label }');
  if (value.length === 0) return undefined;
  if (value.length > BUTTONS_MAX) throw new RpError('INVALID_ARGUMENT', `at most ${BUTTONS_MAX} buttons per message`);
  const seen = new Set<string>();
  return value.map((raw) => {
    const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const id = b['id'];
    if (typeof id !== 'string' || !BUTTON_ID_RE.test(id)) throw new RpError('INVALID_ARGUMENT', 'each button needs an id of 1-48 letters, digits or _ . : -');
    if (seen.has(id)) throw new RpError('INVALID_ARGUMENT', `button id "${id}" is used twice`);
    seen.add(id);
    const label = typeof b['label'] === 'string' ? b['label'].replace(/\s+/g, ' ').trim() : '';
    if (!label) throw new RpError('INVALID_ARGUMENT', `button "${id}" needs a label`);
    return { id, label: label.length > BUTTON_LABEL_MAX ? `${label.slice(0, BUTTON_LABEL_MAX - 1)}…` : label };
  });
}

/**
 * Pure: a Telegram inline keyboard for the buttons. Short labels share a row (up to three); as soon
 * as one is long, every button gets a row of its own so none is cut off on a phone.
 */
export function inlineKeyboard(buttons: MessageButton[], keep = false): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  const prefix = keep ? BUTTON_KEEP_PREFIX : BUTTON_ONCE_PREFIX;
  const keys = buttons.map((b) => ({ text: b.label, callback_data: `${prefix}${b.id}` }));
  const perRow = buttons.every((b) => b.label.length <= 14) ? 3 : 1;
  const rows: Array<typeof keys> = [];
  for (let i = 0; i < keys.length; i += perRow) rows.push(keys.slice(i, i + perRow));
  return { inline_keyboard: rows };
}

/** Pure: the text fallback where buttons cannot be shown: the options listed under the message. */
export function textWithButtons(text: string, buttons: MessageButton[]): string {
  return `${text}\n\n${buttons.map((b) => `[${b.label}]`).join('  ')}`;
}

/**
 * Pure: whether the app reads replies (and button taps) from this channel: telegram, tied to a
 * character, not switched off with `receive: false`, with a valid token and a chat id.
 */
export function readsReplies(channel: MessagingChannel): boolean {
  return channel.kind === 'telegram' && Boolean(channel.character) && channel.receive !== false && TELEGRAM_TOKEN_RE.test(channel.token?.trim() ?? '') && (channel.chatId?.trim() ?? '') !== '';
}

/**
 * Pure: the HTTP request for a webhook channel (undefined for `command` channels). `topicId` puts a
 * Telegram message in a forum topic (`message_thread_id`).
 */
export function buildMessageRequest(channel: MessagingChannel, text: string, replyMarkup?: Json, topicId?: number): MessageRequest | undefined {
  const url = channel.url ?? '';
  switch (channel.kind) {
    case 'discord':
      return { url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: text }) };
    case 'slack':
      return { url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) };
    case 'generic-json':
      return { url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, channel: channel.name }) };
    case 'telegram': {
      const token = channel.token?.trim() ?? '';
      const chatId = channel.chatId?.trim() ?? '';
      // Preferred: the token and the chat id as their own fields → POST JSON { chat_id, text }.
      if (token) {
        if (!TELEGRAM_TOKEN_RE.test(token)) return undefined;
        const body: Record<string, Json> = { text };
        if (chatId) body.chat_id = chatId;
        if (topicId !== undefined) body.message_thread_id = topicId;
        if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
        return { url: telegramApiUrl(token, 'sendMessage'), method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
      }
      // Older channels hold the whole endpoint in `url`, with the chat id in its query string.
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return { url, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) };
      }
      const id = chatId || parsed.searchParams.get('chat_id') || '';
      parsed.searchParams.delete('chat_id');
      const body: Record<string, Json> = { text };
      if (id) body.chat_id = id;
      if (topicId !== undefined) body.message_thread_id = topicId;
      if (replyMarkup !== undefined) body.reply_markup = replyMarkup;
      return { url: parsed.toString(), method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
    }
    default:
      return undefined;
  }
}

export interface MessagingHandlerDeps {
  channels(): Promise<MessagingChannel[]>;
  runCommand(tpl: CommandTemplate, vars: Record<string, string>, label: string): Promise<CommandResult>;
  fetchImpl?: typeof fetch;
  /**
   * `notify(..., { threadId })`: the chat thread seen from the calling session (undefined: that
   * session; null: the main conversation). Null back for the main conversation.
   */
  threadOf?: (sessionId: string, threadId: unknown) => Promise<MessagingThread | null>;
  /** Telegram forum topics for threads; without it, thread messages are labelled. */
  topics?: Pick<TelegramTopics, 'placement'>;
  /**
   * The paired phone (the companion app). While one is connected, a character's personal messages
   * (`notify`, and `send` to its own channel) go there as a notification instead of to its own
   * channel. When the phone cannot take one, the channel is used after all.
   */
  phone?: MessagingPhone;
  /**
   * The file of an `attach` item as the dispatcher normalised it (a pack path or `home:<path>`),
   * throwing when it leaves its root. Absent: `attach` is refused.
   */
  locate?: (asset: string, context: ActionContext) => string;
  /** Makes a wav or flac a Telegram voice note (OGG/Opus), e.g. with ffmpeg; absent or failing: it goes with sendAudio. */
  toVoice?: ToVoiceNote;
}

export interface MessagingPhone {
  /** The connected phone that shows notifications, or undefined when there is none right now. */
  device(): { id: string; name: string } | undefined;
  /** Show one message on `device`; a tap on a button raises `message-button` (kind `companion`). */
  show(device: string, m: { characterRef: string; text: string; buttons?: MessageButton[]; thread: MessagingThread | null }): Promise<{ notificationId: string; device: string }>;
}

/** What `notify`/`send` answer. */
type DeliverResult = { ok: boolean; messageId?: string; buttons?: 'inline' | 'text'; kind?: 'companion'; channel?: string; attached: number; reason?: string };

/** Pure: the Bot API base and the chat of a Telegram channel (token and chat id, or an older full sendMessage URL). */
export function telegramTarget(channel: MessagingChannel, topicId?: number): TelegramTarget | undefined {
  const token = channel.token?.trim() ?? '';
  let base: string;
  let chatId = channel.chatId?.trim() ?? '';
  if (token) {
    if (!TELEGRAM_TOKEN_RE.test(token)) return undefined;
    base = `https://api.telegram.org/bot${token}`;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(channel.url ?? '');
    } catch {
      return undefined;
    }
    if (!/^https?:$/.test(parsed.protocol)) return undefined;
    chatId ||= parsed.searchParams.get('chat_id') ?? '';
    base = `${parsed.origin}${parsed.pathname.replace(/\/[^/]*$/, '')}`;
  }
  if (!chatId) return undefined;
  return { base, chatId, ...(topicId !== undefined ? { topicId } : {}) };
}

export class MessagingHandler implements CapabilityHandler {
  readonly moduleId = 'messaging';

  constructor(private readonly deps: MessagingHandlerDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const ref = characterRef(context.packId, context.characterId);
    switch (method) {
      case 'channels':
        return channelsForCharacter(await this.deps.channels(), ref).map((c) => ({ name: c.name, kind: c.kind, own: c.character === ref }));
      case 'send':
        return await this.send(ref, args[0], args[1], args[2], context);
      case 'notify':
        return await this.notify(ref, args[0], args[1], context);
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.messaging.${method}`);
    }
  }

  /** The character's own channel — its own thread — or undefined when the user gave it none. */
  async ownChannel(ref: string): Promise<MessagingChannel | undefined> {
    return (await this.deps.channels()).find((c) => c.character === ref);
  }

  /**
   * Host-side send to the character's own channel (a self-wake's reply with `replyTo`). False without
   * one. With a chat thread, it goes to the thread's topic or carries its label.
   */
  async sendOwn(ref: string, text: string, thread?: MessagingThread | null): Promise<boolean> {
    const own = await this.ownChannel(ref);
    if (!own || text.trim().length === 0) return false;
    return (await this.deliver(own, ref, text, undefined, await this.placement(own, thread))).ok;
  }

  /** Where a thread's message goes in a channel; the main conversation needs nothing special. */
  async placement(channel: MessagingChannel, thread: MessagingThread | null | undefined): Promise<ThreadPlacement> {
    if (!thread) return {};
    return this.deps.topics ? this.deps.topics.placement(channel, thread) : { prefix: `[${thread.title}] ` };
  }

  /** `notify(text)`: deliver to this character's own channel — its own thread — and nowhere else. */
  private async notify(ref: string, textArg: unknown, optsArg: unknown, context: ActionContext): Promise<Json> {
    const sessionId = context.sessionId;
    const own = (await this.deps.channels()).find((c) => c.character === ref);
    const opts = (optsArg && typeof optsArg === 'object' && !Array.isArray(optsArg) ? optsArg : {}) as Record<string, unknown>;
    // Every file is found and checked before anything is sent.
    const files = await this.attachments(opts, context);
    const phone = this.deps.phone?.device();
    if (phone) {
      const thread = this.deps.threadOf ? await this.deps.threadOf(sessionId, opts['threadId']) : null;
      if (thread?.muted) return { ok: false, channel: phone.name, kind: 'companion', muted: true, attached: 0 };
      const shown = await this.onPhone(phone, ref, textArg, optsArg, thread, own !== undefined, files);
      if (shown) return shown;
      return { ...(await this.deliver(own!, ref, textArg, optsArg, await this.placement(own!, thread), files)), channel: own!.name };
    }
    if (!own) {
      throw new RpError(
        'NOT_FOUND',
        'You have no messaging channel of your own yet; the user can add one (for example a Telegram bot just for you) and pick you as its character under Settings → Integrations → Messaging channels',
      );
    }
    const thread = this.deps.threadOf ? await this.deps.threadOf(sessionId, opts['threadId']) : null;
    if (thread?.muted) return { ok: false, channel: own.name, muted: true, attached: 0 };
    return { ...(await this.deliver(own, ref, textArg, optsArg, await this.placement(own, thread), files)), channel: own.name };
  }

  /** The `attach` files of a call, found and checked (INVALID_ARGUMENT before anything is sent). */
  private async attachments(opts: unknown, context: ActionContext): Promise<MessageAttachment[]> {
    const raw = opts && typeof opts === 'object' && !Array.isArray(opts) ? (opts as Record<string, unknown>)['attach'] : undefined;
    if (raw === undefined || raw === null) return [];
    const locate = this.deps.locate;
    if (!locate) throw new RpError('CAPABILITY_FAILED', 'This app cannot send files with messages', { reason: 'no-attachments' });
    return resolveAttachments(raw, (asset) => locate(asset, context));
  }

  private async send(ref: string, nameArg: unknown, textArg: unknown, optsArg: unknown, context: ActionContext): Promise<Json> {
    if (typeof nameArg !== 'string' || nameArg.length === 0) throw new RpError('INVALID_ARGUMENT', 'channel must be a non-empty string');
    const visible = channelsForCharacter(await this.deps.channels(), ref);
    const channel = visible.find((c) => c.name === nameArg);
    if (!channel) {
      const names = visible.map((c) => c.name);
      throw new RpError(
        'NOT_FOUND',
        names.length === 0
          ? `No messaging channels are configured; the user can add one under Settings → Integrations → Messaging channels`
          : `No messaging channel named "${nameArg}" (configured: ${names.join(', ')}); the user manages them under Settings → Integrations → Messaging channels`,
        { channel: nameArg, configured: names },
      );
    }
    const files = await this.attachments(optsArg, context);
    // The character's own channel is personal: a connected phone takes it instead.
    const phone = channel.character === ref ? this.deps.phone?.device() : undefined;
    if (phone) {
      const shown = await this.onPhone(phone, ref, textArg, optsArg, null, true, files);
      if (shown) return shown;
    }
    return this.deliver(channel, ref, textArg, optsArg, {}, files);
  }

  /**
   * Show a personal message on the connected phone. Undefined when the phone could not take it and
   * `fallback` says there is a channel to use instead; without one, the phone's error is thrown.
   */
  private async onPhone(
    phone: { id: string; name: string },
    ref: string,
    textArg: unknown,
    optsArg: unknown,
    thread: MessagingThread | null,
    fallback: boolean,
    files: MessageAttachment[] = [],
  ): Promise<DeliverResult | undefined> {
    if (typeof textArg !== 'string' || textArg.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'text must be a non-empty string');
    const opts = (optsArg && typeof optsArg === 'object' && !Array.isArray(optsArg) ? optsArg : {}) as Record<string, unknown>;
    const buttons = parseButtons(opts['buttons']);
    // Android shows at most three buttons on a notification; more are listed under the text.
    const tappable = buttons !== undefined && buttons.length <= PHONE_BUTTONS_MAX;
    const base = buttons && !tappable ? textWithButtons(textArg, buttons) : textArg;
    const text = base.length > MESSAGE_MAX_CHARS ? `${base.slice(0, MESSAGE_MAX_CHARS - 1)}…` : base;
    try {
      const shown = await this.deps.phone!.show(phone.id, { characterRef: ref, text, ...(tappable ? { buttons } : {}), thread });
      // Files reach the phone's chat only through the server, which keeps the message in the chat it syncs.
      return {
        ok: true,
        channel: shown.device,
        kind: 'companion',
        messageId: shown.notificationId,
        ...(buttons ? { buttons: tappable ? ('inline' as const) : ('text' as const) } : {}),
        attached: 0,
        ...(files.length > 0 ? { reason: 'phone-needs-server' } : {}),
      };
    } catch (err) {
      if (!fallback) throw err;
      return undefined;
    }
  }

  /**
   * Send one message. Buttons become an inline keyboard only on a channel whose taps can come
   * back to this character (its own telegram thread, read by the inbox); anywhere else they are
   * listed under the text. The result says which (`buttons`), and carries Telegram's message id.
   */
  private async deliver(channel: MessagingChannel, ref: string, textArg: unknown, optsArg: unknown, place: ThreadPlacement = {}, files: MessageAttachment[] = []): Promise<DeliverResult> {
    if (typeof textArg !== 'string' || textArg.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'text must be a non-empty string');
    const opts = (optsArg && typeof optsArg === 'object' && !Array.isArray(optsArg) ? optsArg : {}) as Record<string, unknown>;
    const buttons = parseButtons(opts['buttons']);
    const inline = buttons !== undefined && channel.character === ref && readsReplies(channel);
    const labelled = place.prefix ? `${place.prefix}${textArg}` : textArg;
    const base = buttons && !inline ? textWithButtons(labelled, buttons) : labelled;
    const text = base.length > MESSAGE_MAX_CHARS ? `${base.slice(0, MESSAGE_MAX_CHARS - 1)}…` : base;
    const mode = buttons ? { buttons: inline ? ('inline' as const) : ('text' as const) } : {};
    // Only Telegram carries the files; anywhere else the text goes alone and the result says why.
    const unattached = files.length > 0 && channel.kind !== 'telegram' ? { attached: 0, reason: 'channel-cannot-attach' } : { attached: 0 };
    if (files.length > 0 && channel.kind === 'telegram') {
      const target = telegramTarget(channel, place.topicId);
      if (!target) {
        throw new RpError(
          'CAPABILITY_FAILED',
          `Messaging channel "${channel.name}" needs a Telegram bot token (\`<bot id>:<secret>\` from @BotFather) and a chat id; set them under Settings → Integrations → Messaging channels`,
          { channel: channel.name, reason: 'misconfigured' },
        );
      }
      const markup = inline ? inlineKeyboard(buttons!, opts['keepButtons'] === true) : undefined;
      const sent = await sendTelegramMedia(target, text, files, {
        ...(markup !== undefined ? { replyMarkup: markup } : {}),
        sendText: (t, m) => this.post(channel, t, m, place.topicId),
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        ...(this.deps.toVoice ? { toVoice: this.deps.toVoice } : {}),
      });
      return { ok: sent.ok, ...(sent.messageId !== undefined ? { messageId: sent.messageId } : {}), ...mode, attached: sent.attached };
    }
    if (channel.kind === 'command') {
      if (!channel.command || channel.command.command.trim().length === 0) {
        throw new RpError('CAPABILITY_FAILED', `Messaging channel "${channel.name}" has no command; edit it under Settings → Integrations → Messaging channels`, { channel: channel.name });
      }
      const result = await this.deps.runCommand(channel.command, { text, channel: channel.name }, `messaging:${channel.name}`);
      return { ok: result.code === 0, ...mode, ...unattached };
    }
    return { ...(await this.post(channel, text, inline ? inlineKeyboard(buttons!, opts['keepButtons'] === true) : undefined, place.topicId)), ...mode, ...unattached };
  }

  /** One text message to a webhook channel (Telegram's sendMessage), with Telegram's message id. */
  private async post(channel: MessagingChannel, text: string, replyMarkup: Json | undefined, topicId: number | undefined): Promise<{ ok: boolean; messageId?: string }> {
    const request = buildMessageRequest(channel, text, replyMarkup, topicId);
    if (!request || !/^https?:\/\//i.test(request.url)) {
      throw new RpError(
        'CAPABILITY_FAILED',
        channel.kind === 'telegram'
          ? `Messaging channel "${channel.name}" needs a Telegram bot token (\`<bot id>:<secret>\` from @BotFather) and a chat id; set them under Settings → Integrations → Messaging channels`
          : `Messaging channel "${channel.name}" (${channel.kind}) has no valid http(s) webhook URL; edit it under Settings → Integrations → Messaging channels`,
        { channel: channel.name },
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MESSAGING_TIMEOUT_MS);
    try {
      const init: RequestInit = { method: request.method, headers: request.headers, signal: controller.signal };
      if (request.body !== undefined) init.body = request.body;
      const res = await (this.deps.fetchImpl ?? fetch)(request.url, init);
      const ok = res.status >= 200 && res.status < 300;
      const messageId = channel.kind === 'telegram' && ok ? telegramMessageId(await Promise.resolve().then(() => res.json()).catch(() => undefined)) : undefined;
      return { ok, ...(messageId !== undefined ? { messageId } : {}) };
    } catch (err) {
      throw new RpError('CAPABILITY_FAILED', `Sending to "${channel.name}" failed: ${(err as Error).message}`, undefined, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Pure: the id of the message a `sendMessage` response describes, as a string. */
export function telegramMessageId(payload: unknown): string | undefined {
  const id = (payload as { result?: { message_id?: unknown } } | null | undefined)?.result?.message_id;
  return typeof id === 'number' || (typeof id === 'string' && id) ? String(id) : undefined;
}
