/**
 * `sdk.messaging` on the server. A character's message goes to the user's phone as a notification
 * from it, or, without a phone, to a connected desktop as a notification. Those are the only two
 * channels (`phone`, `desktop`); `channels()` lists the ones connected right now, and
 * `send(channel, …)` to any other name fails with NOT_FOUND.
 *
 * On the phone the message is kept in the character's chat (the session, or its thread), which
 * the phone syncs at once and notifies for like any message from the character. Every button
 * (up to 8) is tappable under the message in the chat, and the notification carries the first
 * two, then a Reply the user types into (sent as a chat message); a tap on either raises `message-button` with the chat message's id. Without a chat to
 * keep it in, the phone gets a plain notification: up to three buttons tappable, more listed.
 *
 * `attach`: up to four pictures, sounds or short videos (`@rp/core` message-attachments.ts),
 * checked before anything is sent, kept with the message (`ChatMessage.attachments`), so the
 * phone's chat shows the pictures and plays the sounds; a desktop notification cannot carry them
 * (`attached: 0, reason: 'desktop-notification'`).
 */
import { chatAttachment, parseButtonOpen, resolveAttachments, type MessageAttachment } from '@rp/core';
import type { ActionContext, CapabilityHandler, ChatAttachment, ChatButton, ChatMessage, Json } from '@rp/shared';
import { HOME_ASSET_PREFIX, RpError } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import { assetFile, type AssetFiles } from './routing.js';

/** A message sent to the phone with files, as the character's chat keeps it. */
export interface RecordedMessage {
  content: string;
  attachments?: ChatAttachment[];
  buttons?: ChatButton[];
  sentVia: { kind: string; channel: string };
  origin: NonNullable<ChatMessage['origin']>;
  turnId?: string;
}

export interface ServerMessagingDeps {
  gateway: () => ClientGateway | undefined;
  characterName: (ref: string) => string;
  files: AssetFiles;
  /**
   * Keep a message in the chat of `sessionId` (or its thread `threadId`, as `sdk.chat` resolves
   * one) and answer its id. Absent: the phone gets a plain notification, and files go nowhere
   * (`reason: 'no-chat'`).
   */
  record?: (sessionId: string, threadId: unknown, message: RecordedMessage) => Promise<string>;
}

const PHONE_CHANNEL = 'phone';
const DESKTOP_CHANNEL = 'desktop';
/** Buttons a phone notification can carry (Android's limit); the chat takes them all. */
const PHONE_BUTTONS_MAX = 3;

/** The text with the button labels listed under it, where they cannot be tapped. */
function withButtons(text: string, buttons: Array<{ label: string }>): string {
  return `${text}\n\n${buttons.map((b) => `[${b.label}]`).join('  ')}`;
}

function originOf(context: ActionContext): RecordedMessage['origin'] {
  const kind = context.trigger.kind;
  return kind === 'llm' ? 'llm' : kind === 'timer' ? 'timer' : kind === 'event' ? 'event' : 'behaviour';
}

export class ServerMessagingHandler implements CapabilityHandler {
  readonly moduleId = 'messaging';

  constructor(private readonly deps: ServerMessagingDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    if (method === 'channels') return this.channels().map((name) => ({ name, kind: name === PHONE_CHANNEL ? 'companion' : 'desktop' }));
    if (method === 'notify') return this.deliver(undefined, args[0], args[1], context);
    if (method === 'send') {
      const name = args[0];
      if (typeof name !== 'string' || name.length === 0) throw new RpError('INVALID_ARGUMENT', 'channel must be a non-empty string');
      const names = this.channels();
      if (!names.includes(name)) {
        throw new RpError(
          'NOT_FOUND',
          names.length === 0 ? `No messaging channel named "${name}": nothing can take a message right now` : `No messaging channel named "${name}" (available: ${names.join(', ')})`,
          { channel: name, configured: names },
        );
      }
      return this.deliver(name, args[1], args[2], context);
    }
    throw new RpError('CAPABILITY_UNKNOWN', `Unknown messaging method "${method}"`);
  }

  /** The channels that can take a message right now. */
  private channels(): string[] {
    const gw = this.deps.gateway();
    return [...(gw?.hasPhoneClient('notifications') ? [PHONE_CHANNEL] : []), ...(gw?.hasDesktopClient('ui') ? [DESKTOP_CHANNEL] : [])];
  }

  /** One message: to `only` (the channel `send` named), or to the phone and else the desktop (`notify`). */
  private async deliver(only: string | undefined, textArg: unknown, optsArg: unknown, context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    // An object first argument is the older { text, title, buttons } form.
    const payload = (textArg && typeof textArg === 'object' ? textArg : { text: String(textArg ?? '') }) as {
      text?: string;
      body?: string;
      title?: string;
      buttons?: Array<{ id: string; label: string }>;
    };
    const opts = (optsArg && typeof optsArg === 'object' && !Array.isArray(optsArg) ? optsArg : {}) as Record<string, unknown>;
    const raw = payload.buttons ?? (Array.isArray(opts.buttons) ? (opts.buttons as Array<{ id: string; label: string }>) : undefined);
    // `open` (a widget to open on a tap) stays with the chat message; notifications get { id, label }.
    const buttons: ChatButton[] | undefined =
      raw && raw.length > 0
        ? raw.map((b) => {
            const open = parseButtonOpen((b as { open?: unknown }).open, `button "${b.id}"`, ref);
            return { id: b.id, label: b.label, ...(open ? { open } : {}) };
          })
        : undefined;
    const text = payload.text ?? payload.body ?? '';
    const title = payload.title ?? this.deps.characterName(ref);
    // Every file is found and checked before anything is sent.
    const files = await resolveAttachments(opts.attach, (asset) => this.locate(asset, context));

    const gw = this.deps.gateway();
    if (only !== DESKTOP_CHANNEL && gw?.hasPhoneClient('notifications')) {
      const phone = gw.phoneDevice('phone')?.name ?? 'phone';
      if (this.deps.record) {
        // Into the character's chat: the phone syncs it, notifies, and shows every button.
        const id = await this.recordOnPhone(context, opts.threadId, text, files, buttons, phone);
        return {
          ok: true,
          channel: phone,
          kind: 'companion',
          messageId: id,
          ...(buttons ? { buttons: 'inline', tappable: buttons.length } : {}),
          attached: files.length,
        };
      }
      // Android shows at most three buttons on a notification; more are listed under the text.
      const tappable = buttons !== undefined && buttons.length <= PHONE_BUTTONS_MAX;
      const res = await gw.notifyPhone(undefined, {
        characterRef: ref,
        title,
        body: buttons && !tappable ? withButtons(text, buttons) : text,
        ...(tappable ? { actions: buttons.map((b) => ({ id: b.id, label: b.label })) } : {}),
        // A tap on one of its buttons is a `message-button`, not a `notify-action`.
        message: { threadId: null },
      });
      return { ok: true, channel: phone, kind: 'companion', messageId: res.id, ...(buttons ? { buttons: tappable ? 'inline' : 'text', tappable: tappable ? buttons.length : 0 } : {}), attached: 0, ...(files.length > 0 ? { reason: 'no-chat' } : {}) };
    }
    if (gw?.hasDesktopClient('ui')) {
      await gw.callDesktop('ui', 'notify', {
        args: [{ title, body: buttons ? withButtons(text, buttons) : text }],
        context: { packId: context.packId, characterId: context.characterId, sessionId: context.sessionId, trigger: context.trigger },
      });
      return { ok: true, channel: DESKTOP_CHANNEL, kind: 'desktop', ...(buttons ? { buttons: 'text', tappable: 0 } : {}), attached: 0, ...(files.length > 0 ? { reason: 'desktop-notification' } : {}) };
    }
    return { ok: false, reason: 'no-connected-client', attached: 0 };
  }

  /** The file of an attach item the dispatcher normalised: a pack path or `home:<path>`. */
  private locate(asset: string, context: ActionContext): string {
    const home = asset.startsWith(HOME_ASSET_PREFIX);
    return assetFile(home ? { source: 'home', path: asset.slice(HOME_ASSET_PREFIX.length) } : asset, context, this.deps.files).file;
  }

  /** The message, its buttons and its files in the character's chat; answers its id. */
  private async recordOnPhone(
    context: ActionContext,
    threadId: unknown,
    text: string,
    files: MessageAttachment[],
    buttons: ChatButton[] | undefined,
    phone: string,
  ): Promise<string> {
    const record = this.deps.record!;
    const ref = `${context.packId}/${context.characterId}`;
    return record(context.sessionId, threadId, {
      content: text,
      ...(files.length > 0 ? { attachments: files.map((f) => chatAttachment(f, context.packId, ref)) } : {}),
      ...(buttons ? { buttons: buttons.map((b) => ({ id: b.id, label: b.label, ...(b.open ? { open: b.open } : {}) })) } : {}),
      sentVia: { kind: 'companion', channel: phone },
      origin: originOf(context),
      ...(context.trigger.kind === 'llm' && context.trigger.turnId !== undefined ? { turnId: context.trigger.turnId } : {}),
    });
  }
}
