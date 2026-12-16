import type { ActionContext, CapabilityHandler, ChatAttachment, ChatButton, ChatMessage, Json, Session, Storage } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';
import type { SessionService } from '../services/sessions.js';
import type { ThreadService } from '../services/threads.js';
import type { EngineEmitter } from '../types.js';

const STATUS_MAX = 120;
const HISTORY_DEFAULT = 20;
const HISTORY_MAX = 100;
/** Longest text `say` posts. */
export const SAY_MAX = 8000;
/** The same limits as `sdk.messaging` buttons, so one set of buttons fits both. */
export const CHAT_BUTTONS_MAX = 8;
export const CHAT_BUTTON_ID_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
export const CHAT_BUTTON_LABEL_MAX = 40;
/** A button's `open.widget`: a widget id (`sdk.widgets.show({ id })`). */
export const CHAT_BUTTON_WIDGET_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** A button's `open.message`, as JSON. */
export const CHAT_BUTTON_OPEN_MESSAGE_MAX = 4096;

/**
 * Pure: a button's `open` (`{ widget, message? }`) checked, for the widget of `owner`;
 * undefined when absent.
 */
export function parseButtonOpen(value: unknown, what: string, owner: string): ChatButton['open'] {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', `${what}.open must be { widget, message? }`);
  const o = value as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'widget' && k !== 'message') throw new RpError('INVALID_ARGUMENT', `${what}.open takes { widget, message? }, not "${k}"`);
  const widget = o['widget'];
  if (typeof widget !== 'string' || !CHAT_BUTTON_WIDGET_RE.test(widget)) throw new RpError('INVALID_ARGUMENT', `${what}.open.widget must be a widget id`);
  const out: NonNullable<ChatButton['open']> = { widget, ...(owner ? { characterRef: owner } : {}) };
  if (o['message'] !== undefined && o['message'] !== null) {
    const json = JSON.stringify(o['message']);
    if (json === undefined || Buffer.byteLength(json, 'utf8') > CHAT_BUTTON_OPEN_MESSAGE_MAX) throw new RpError('INVALID_ARGUMENT', `${what}.open.message must be at most ${CHAT_BUTTON_OPEN_MESSAGE_MAX} bytes of JSON`);
    out.message = JSON.parse(json) as Json;
  }
  return out;
}

/** Pure: `say`'s `buttons` option checked and tidied; undefined when there are none. */
export function parseChatButtons(value: unknown, owner = ''): ChatButton[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new RpError('INVALID_ARGUMENT', 'buttons must be an array of { id, label }');
  if (value.length === 0) return undefined;
  if (value.length > CHAT_BUTTONS_MAX) throw new RpError('INVALID_ARGUMENT', `at most ${CHAT_BUTTONS_MAX} buttons per message`);
  const seen = new Set<string>();
  return value.map((raw) => {
    const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const id = b['id'];
    if (typeof id !== 'string' || !CHAT_BUTTON_ID_RE.test(id)) throw new RpError('INVALID_ARGUMENT', 'each button needs an id of 1-48 letters, digits or _ . : -');
    if (seen.has(id)) throw new RpError('INVALID_ARGUMENT', `button id "${id}" is used twice`);
    seen.add(id);
    const label = typeof b['label'] === 'string' ? b['label'].replace(/\s+/g, ' ').trim() : '';
    if (!label) throw new RpError('INVALID_ARGUMENT', `button "${id}" needs a label`);
    const button: ChatButton = { id, label: label.length > CHAT_BUTTON_LABEL_MAX ? `${label.slice(0, CHAT_BUTTON_LABEL_MAX - 1)}…` : label };
    const open = parseButtonOpen(b['open'], `button "${id}"`, owner);
    if (open) button.open = open;
    return button;
  });
}

function originOf(context: ActionContext): NonNullable<ChatMessage['origin']> {
  switch (context.trigger.kind) {
    case 'llm':
      return 'llm';
    case 'timer':
      return 'timer';
    case 'event':
      return 'event';
    default:
      return 'behaviour';
  }
}

function requireText(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RpError('INVALID_ARGUMENT', `${what} must be a non-empty string`);
  }
  return value;
}

/**
 * Finds and checks the files of `say`'s `attach` option (already normalised by the dispatcher to
 * pack paths or `home:<path>`) and answers them as the message keeps them. Throws
 * INVALID_ARGUMENT naming the first problem, before anything is said.
 */
export type ChatAttachmentResolver = (attach: unknown, context: ActionContext) => Promise<ChatAttachment[]>;

/**
 * Pure: `say`'s `as` option: the id (or name) of a member of the target thread's cast, or
 * undefined for the character (no `as`, null, or the character's own id).
 */
export function parseAs(raw: unknown, target: Session, characterId: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) throw new RpError('INVALID_ARGUMENT', 'as must be the id of a member of the thread\'s cast');
  const key = raw.trim().toLowerCase();
  if (key === characterId.toLowerCase()) return undefined;
  const cast = target.thread?.cast ?? [];
  const member = cast.find((m) => m.id.toLowerCase() === key || m.name.toLowerCase() === key);
  if (!member) {
    throw new RpError('INVALID_ARGUMENT', cast.length > 0 ? `"${raw}" is not in this thread's cast (${cast.map((m) => m.id).join(', ')})` : 'as needs a thread with a cast (threads.create({ cast }))', { as: raw });
  }
  return member.id;
}

/**
 * `sdk.chat`: emote and say append an assistant message (say may carry buttons), history reads the
 * transcript, setStatus emits a status event, and `threads.*` manages the character's extra threads.
 */
export class ChatHandler implements CapabilityHandler {
  readonly moduleId = 'chat';

  constructor(
    private readonly sessions: SessionService,
    private readonly messages: Storage['messages'],
    private readonly emitter: EngineEmitter,
    private readonly threads?: ThreadService,
    private readonly attachments?: ChatAttachmentResolver,
  ) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    switch (method) {
      case 'emote': {
        const text = requireText(args[0], 'text');
        await this.sessions.require(context.sessionId);
        const message: Parameters<SessionService['addMessage']>[0] = {
          sessionId: context.sessionId,
          role: 'assistant',
          content: text,
          origin: originOf(context),
          kind: 'emote',
        };
        // Said as part of a reply, so a retry of that reply takes it with it. Code running in the
        // background (a timer, an event handler) has no turn, and what it says outlives one.
        if (context.trigger.kind === 'llm' && context.trigger.turnId !== undefined) message.turnId = context.trigger.turnId;
        await this.sessions.addMessage(message);
        return;
      }
      case 'say': {
        const opts = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
        const attach = opts['attach'];
        const hasAttach = Array.isArray(attach) && attach.length > 0;
        // A message may be only its files: the text is then empty.
        const text = hasAttach && (args[0] === undefined || args[0] === null || args[0] === '') ? '' : requireText(args[0], 'text');
        if (text.length > SAY_MAX) throw new RpError('INVALID_ARGUMENT', `text must be at most ${SAY_MAX} characters`);
        const buttons = parseChatButtons(opts['buttons'], characterRef(context.packId, context.characterId));
        let files: ChatAttachment[] = [];
        if (attach !== undefined && attach !== null) {
          if (!this.attachments) throw new RpError('CAPABILITY_FAILED', 'This app cannot send files with chat messages', { reason: 'no-attachments' });
          files = await this.attachments(attach, context);
        }
        // `threadId`: say it in one of your threads (null: the main conversation) instead of here.
        const target = opts['threadId'] !== undefined ? await this.requireThreads().resolve(context.sessionId, opts['threadId']) : await this.sessions.require(context.sessionId);
        const message: Parameters<SessionService['addMessage']>[0] = { sessionId: target.id, role: 'assistant', content: text.trim(), origin: originOf(context) };
        // `as`: a member of the thread's cast says it (the character's own id or null: the character).
        const as = parseAs(opts['as'], target, context.characterId);
        if (as) message.as = as;
        if (buttons) message.buttons = buttons;
        if (files.length > 0) message.attachments = files;
        if (target.id === context.sessionId && context.trigger.kind === 'llm' && context.trigger.turnId !== undefined) message.turnId = context.trigger.turnId;
        // `unlockFor`: a question to the user in a read-only thread, open for their answer.
        const unlockFor = opts['unlockFor'];
        if (unlockFor !== undefined && unlockFor !== null && !target.thread) throw new RpError('INVALID_ARGUMENT', 'unlockFor is for a thread (give threadId)');
        const added = await this.sessions.addMessage(message);
        if (unlockFor !== undefined && unlockFor !== null) {
          const o = typeof unlockFor === 'object' && !Array.isArray(unlockFor) ? (unlockFor as Record<string, unknown>) : {};
          await this.requireThreads().open(target.id, { ...o, question: typeof o['question'] === 'string' ? o['question'] : text.trim().slice(0, 200) });
        }
        return { messageId: added.id, ...(target.thread ? { threadId: target.thread.id } : { threadId: null }), ...(attach !== undefined && attach !== null ? { attached: files.length } : {}) };
      }
      case 'threads.create':
        return (await this.requireThreads().create(context.sessionId, await this.withAvatarBlobs(args[0], context))) as unknown as Json;
      case 'threads.list':
        return (await this.requireThreads().list(context.sessionId)) as unknown as Json;
      case 'threads.rename':
        return void (await this.requireThreads().rename(context.sessionId, args[0], args[1]));
      case 'threads.archive':
        return void (await this.requireThreads().archive(context.sessionId, args[0]));
      case 'threads.delete':
        return void (await this.requireThreads().delete(context.sessionId, args[0]));
      case 'threads.lock':
        return (await this.requireThreads().lock(context.sessionId, args[0], args[1], args[2])) as unknown as Json;
      case 'threads.summary':
        return await this.requireThreads().summary(context.sessionId, args[0]);
      case 'threads.current': {
        const session = await this.sessions.require(context.sessionId);
        return session.thread?.id ?? null;
      }
      case 'history': {
        const raw = args[0];
        const limit = raw === undefined || raw === null ? HISTORY_DEFAULT : Number(raw);
        if (!Number.isFinite(limit) || limit < 1) throw new RpError('INVALID_ARGUMENT', 'limit must be a positive number');
        const all = await this.messages.list(context.sessionId);
        return all
          .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.length > 0)
          .slice(-Math.min(Math.floor(limit), HISTORY_MAX))
          .map((m) => ({ role: m.role as 'user' | 'assistant', text: m.kind === 'emote' ? `*${m.content}*` : m.content, at: m.createdAt, ...(m.as ? { as: m.as } : {}) }));
      }
      case 'setStatus': {
        const value = args[0];
        if (value !== null && value !== undefined && typeof value !== 'string') {
          throw new RpError('INVALID_ARGUMENT', 'status must be a string or null');
        }
        const text = typeof value === 'string' ? value.trim().slice(0, STATUS_MAX) : '';
        this.emitter.emit('chat', { type: 'status', sessionId: context.sessionId, text: text.length > 0 ? text : null });
        return;
      }
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.chat.${method}`);
    }
  }

  /** `threads.create` input with each cast avatar (a pack or home path by now) as the blob id clients fetch it by. */
  private async withAvatarBlobs(raw: Json | undefined, context: ActionContext): Promise<Json | undefined> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
    const cast = (raw as Record<string, Json>)['cast'];
    if (!Array.isArray(cast) || !cast.some((m) => m && typeof m === 'object' && !Array.isArray(m) && typeof (m as Record<string, Json>)['avatar'] === 'string')) return raw;
    if (!this.attachments) throw new RpError('CAPABILITY_FAILED', 'This app cannot show cast avatars', { reason: 'no-attachments' });
    const members: Json[] = [];
    for (const m of cast) {
      const avatar = m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, Json>)['avatar'] : undefined;
      if (typeof avatar !== 'string') {
        members.push(m);
        continue;
      }
      const [file] = await this.attachments([avatar], context);
      if (!file || file.kind !== 'image') throw new RpError('INVALID_ARGUMENT', `cast avatar "${avatar}" is not an image`);
      members.push({ ...(m as Record<string, Json>), avatar: file.blob });
    }
    return { ...(raw as Record<string, Json>), cast: members };
  }

  private requireThreads(): ThreadService {
    if (!this.threads) throw new RpError('CAPABILITY_FAILED', 'Threads are not available here');
    return this.threads;
  }
}
