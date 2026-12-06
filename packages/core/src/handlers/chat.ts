import type { ActionContext, CapabilityHandler, ChatButton, ChatMessage, Json, Storage } from '@rp/shared';
import { RpError } from '@rp/shared';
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

/** Pure: `say`'s `buttons` option checked and tidied; undefined when there are none. */
export function parseChatButtons(value: unknown): ChatButton[] | undefined {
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
    return { id, label: label.length > CHAT_BUTTON_LABEL_MAX ? `${label.slice(0, CHAT_BUTTON_LABEL_MAX - 1)}…` : label };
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
        const text = requireText(args[0], 'text');
        if (text.length > SAY_MAX) throw new RpError('INVALID_ARGUMENT', `text must be at most ${SAY_MAX} characters`);
        const opts = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]) ? args[1] : {}) as Record<string, unknown>;
        const buttons = parseChatButtons(opts['buttons']);
        // `threadId`: say it in one of your threads (null: the main conversation) instead of here.
        const target = opts['threadId'] !== undefined ? await this.requireThreads().resolve(context.sessionId, opts['threadId']) : await this.sessions.require(context.sessionId);
        const message: Parameters<SessionService['addMessage']>[0] = { sessionId: target.id, role: 'assistant', content: text.trim(), origin: originOf(context) };
        if (buttons) message.buttons = buttons;
        if (target.id === context.sessionId && context.trigger.kind === 'llm' && context.trigger.turnId !== undefined) message.turnId = context.trigger.turnId;
        const added = await this.sessions.addMessage(message);
        return { messageId: added.id, ...(target.thread ? { threadId: target.thread.id } : { threadId: null }) };
      }
      case 'threads.create':
        return (await this.requireThreads().create(context.sessionId, args[0])) as unknown as Json;
      case 'threads.list':
        return (await this.requireThreads().list(context.sessionId)) as unknown as Json;
      case 'threads.rename':
        return void (await this.requireThreads().rename(context.sessionId, args[0], args[1]));
      case 'threads.archive':
        return void (await this.requireThreads().archive(context.sessionId, args[0]));
      case 'threads.delete':
        return void (await this.requireThreads().delete(context.sessionId, args[0]));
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
          .map((m) => ({ role: m.role as 'user' | 'assistant', text: m.kind === 'emote' ? `*${m.content}*` : m.content, at: m.createdAt }));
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

  private requireThreads(): ThreadService {
    if (!this.threads) throw new RpError('CAPABILITY_FAILED', 'Threads are not available here');
    return this.threads;
  }
}
