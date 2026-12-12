/**
 * `sdk.messaging` on the desktop's in-process host: a character's message goes to the user's paired
 * phone (the companion app) as a notification from it, or, without a phone, to a desktop
 * notification. There are no outside services: the only channels are `phone` and `desktop`.
 *
 * `attach` files are found and checked here (@rp/core message-attachments.ts), but only the server
 * keeps them in the phone's chat; from this host the text goes alone and the result says why.
 */
import { resolveAttachments, type MessageAttachment } from '@rp/core';
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef } from '@rp/shared';

export const MESSAGE_MAX_CHARS = 4000;

/** The channels `send` takes and `channels()` lists. */
export const PHONE_CHANNEL = 'phone';
export const DESKTOP_CHANNEL = 'desktop';

/** One button under a message (`notify`/`send` `buttons`). */
export interface MessageButton {
  id: string;
  label: string;
}

export const BUTTON_ID_RE = /^[A-Za-z0-9_.:-]{1,48}$/;
export const BUTTON_LABEL_MAX = 40;
export const BUTTONS_MAX = 8;
/** Buttons a phone notification can carry (Android's limit); more are listed under the text. */
export const PHONE_BUTTONS_MAX = 3;

/** Pure: the `buttons` option checked and tidied. Undefined when there are none. Ids must be unique and short; labels are clipped. */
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

/** Pure: the text fallback where buttons cannot be shown: the options listed under the message. */
export function textWithButtons(text: string, buttons: MessageButton[]): string {
  return `${text}\n\n${buttons.map((b) => `[${b.label}]`).join('  ')}`;
}

function clipped(text: string): string {
  return text.length > MESSAGE_MAX_CHARS ? `${text.slice(0, MESSAGE_MAX_CHARS - 1)}…` : text;
}

/** A chat thread as the messaging side sees it (`sdk.chat.threads`). */
export interface MessagingThread {
  /** The thread's session. */
  sessionId: string;
  /** The character's id for it. */
  id: string;
  title: string;
  muted?: boolean;
}

export interface MessagingPhone {
  /** The connected phone that shows notifications, or undefined when there is none right now. */
  device(): { id: string; name: string } | undefined;
  /** Show one message on `device`; a tap on a button raises `message-button` (kind `companion`). */
  show(device: string, m: { characterRef: string; text: string; buttons?: MessageButton[]; thread: MessagingThread | null }): Promise<{ notificationId: string; device: string }>;
}

export interface MessagingHandlerDeps {
  /**
   * `notify(..., { threadId })`: the chat thread seen from the calling session (undefined: that
   * session; null: the main conversation). Null back for the main conversation.
   */
  threadOf?: (sessionId: string, threadId: unknown) => Promise<MessagingThread | null>;
  /** The paired phone (the companion app). While one is connected, messages go there. */
  phone?: MessagingPhone;
  /** A desktop notification from the character: where messages go without a phone. */
  desktop?: (m: { characterRef: string; text: string; thread: MessagingThread | null }, context: ActionContext) => Promise<void>;
  /**
   * The file of an `attach` item as the dispatcher normalised it (a pack path or `home:<path>`),
   * throwing when it leaves its root. Absent: `attach` is refused.
   */
  locate?: (asset: string, context: ActionContext) => string;
}

/** What `notify`/`send` answer. */
type DeliverResult = {
  ok: boolean;
  channel?: string;
  kind?: 'companion' | 'desktop';
  messageId?: string;
  buttons?: 'inline' | 'text';
  tappable?: number;
  muted?: true;
  attached: number;
  reason?: string;
};

export class MessagingHandler implements CapabilityHandler {
  readonly moduleId = 'messaging';

  constructor(private readonly deps: MessagingHandlerDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    const ref = characterRef(context.packId, context.characterId);
    switch (method) {
      case 'channels':
        return this.channels().map((name) => ({ name, kind: name === PHONE_CHANNEL ? 'companion' : 'desktop' }));
      case 'send':
        return await this.send(ref, args[0], args[1], args[2], context);
      case 'notify':
        return await this.deliver(ref, undefined, args[0], args[1], context);
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.messaging.${method}`);
    }
  }

  /** The channels that can take a message right now: the phone while one is connected, and the desktop. */
  private channels(): string[] {
    return [...(this.deps.phone?.device() ? [PHONE_CHANNEL] : []), ...(this.deps.desktop ? [DESKTOP_CHANNEL] : [])];
  }

  private async send(ref: string, nameArg: unknown, textArg: unknown, optsArg: unknown, context: ActionContext): Promise<Json> {
    if (typeof nameArg !== 'string' || nameArg.length === 0) throw new RpError('INVALID_ARGUMENT', 'channel must be a non-empty string');
    const names = this.channels();
    if (!names.includes(nameArg)) {
      throw new RpError(
        'NOT_FOUND',
        names.length === 0 ? `No messaging channel named "${nameArg}": nothing can take a message right now` : `No messaging channel named "${nameArg}" (available: ${names.join(', ')})`,
        { channel: nameArg, configured: names },
      );
    }
    return this.deliver(ref, nameArg, textArg, optsArg, context);
  }

  /** One message: to `only` (a channel `send` named), or to the phone and else the desktop (`notify`). */
  private async deliver(ref: string, only: string | undefined, textArg: unknown, optsArg: unknown, context: ActionContext): Promise<DeliverResult> {
    if (typeof textArg !== 'string' || textArg.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'text must be a non-empty string');
    const opts = (optsArg && typeof optsArg === 'object' && !Array.isArray(optsArg) ? optsArg : {}) as Record<string, unknown>;
    const buttons = parseButtons(opts['buttons']);
    // Every file is found and checked before anything is sent.
    const files = await this.attachments(opts, context);
    const thread = this.deps.threadOf ? await this.deps.threadOf(context.sessionId, opts['threadId']) : null;
    const phone = only === DESKTOP_CHANNEL ? undefined : this.deps.phone?.device();
    if (thread?.muted) return { ok: false, channel: phone ? phone.name : DESKTOP_CHANNEL, kind: phone ? 'companion' : 'desktop', muted: true, attached: 0 };

    if (phone) {
      // Android shows at most three buttons on a notification; more are listed under the text.
      const tappable = buttons !== undefined && buttons.length <= PHONE_BUTTONS_MAX;
      const text = clipped(buttons && !tappable ? textWithButtons(textArg, buttons) : textArg);
      try {
        const shown = await this.deps.phone!.show(phone.id, { characterRef: ref, text, ...(tappable ? { buttons } : {}), thread });
        // Files reach the phone's chat only through the server, which keeps the message in the chat it syncs.
        return {
          ok: true,
          channel: shown.device,
          kind: 'companion',
          messageId: shown.notificationId,
          ...(buttons ? { buttons: tappable ? ('inline' as const) : ('text' as const), tappable: tappable ? buttons.length : 0 } : {}),
          attached: 0,
          ...(files.length > 0 ? { reason: 'phone-needs-server' } : {}),
        };
      } catch (err) {
        // notify() falls back to a desktop notification; send("phone") says the phone failed.
        if (only === PHONE_CHANNEL || !this.deps.desktop) throw err;
      }
    }
    if (!this.deps.desktop) return { ok: false, attached: 0, reason: 'no-connected-client' };
    // A desktop notification has no buttons that come back as `message-button`: they are listed.
    await this.deps.desktop({ characterRef: ref, text: clipped(buttons ? textWithButtons(textArg, buttons) : textArg), thread }, context);
    return {
      ok: true,
      channel: DESKTOP_CHANNEL,
      kind: 'desktop',
      ...(buttons ? { buttons: 'text' as const, tappable: 0 } : {}),
      attached: 0,
      ...(files.length > 0 ? { reason: 'desktop-notification' } : {}),
    };
  }

  /** The `attach` files of a call, found and checked (INVALID_ARGUMENT before anything is sent). */
  private async attachments(opts: Record<string, unknown>, context: ActionContext): Promise<MessageAttachment[]> {
    const raw = opts['attach'];
    if (raw === undefined || raw === null) return [];
    const locate = this.deps.locate;
    if (!locate) throw new RpError('CAPABILITY_FAILED', 'This app cannot send files with messages', { reason: 'no-attachments' });
    return resolveAttachments(raw, (asset) => locate(asset, context));
  }
}
