/**
 * `sdk.messaging` on the server. A character's message goes to the user's phone as a notification
 * from it, or, without a phone, to a connected desktop as a notification. The server has no
 * Telegram or webhook channels of its own (`channels()` is empty).
 *
 * `attach`: up to four pictures, sounds or short videos (`@rp/core` message-attachments.ts),
 * checked before anything is sent. On the phone the message is also kept in the character's chat
 * with its files (`ChatMessage.attachments`), so the phone's chat shows the pictures and plays the
 * sounds; a desktop notification cannot carry them (`attached: 0, reason: 'desktop-notification'`).
 */
import { chatAttachment, resolveAttachments, type MessageAttachment } from '@rp/core';
import type { ActionContext, CapabilityHandler, ChatAttachment, ChatMessage, Json } from '@rp/shared';
import { HOME_ASSET_PREFIX, RpError } from '@rp/shared';
import type { ClientGateway } from './gateway.js';
import { assetFile, type AssetFiles } from './routing.js';

/** A message sent to the phone with files, as the character's chat keeps it. */
export interface RecordedMessage {
  content: string;
  attachments: ChatAttachment[];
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
   * one). Absent: files cannot reach the phone's chat, and go nowhere (`reason: 'no-chat'`).
   */
  record?: (sessionId: string, threadId: unknown, message: RecordedMessage) => Promise<void>;
}

function originOf(context: ActionContext): RecordedMessage['origin'] {
  const kind = context.trigger.kind;
  return kind === 'llm' ? 'llm' : kind === 'timer' ? 'timer' : kind === 'event' ? 'event' : 'behaviour';
}

export class ServerMessagingHandler implements CapabilityHandler {
  readonly moduleId = 'messaging';

  constructor(private readonly deps: ServerMessagingDeps) {}

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json> {
    const ref = `${context.packId}/${context.characterId}`;
    if (method === 'notify' || method === 'send') {
      // notify(text, opts) / send(channel, text, opts); an object first argument is the older { text, title, buttons } form.
      const textArg = method === 'send' && typeof args[1] === 'string' ? args[1] : args[0];
      const optsArg = method === 'send' && typeof args[1] === 'string' ? args[2] : args[1];
      const payload = (textArg && typeof textArg === 'object' ? textArg : { text: String(textArg ?? '') }) as {
        text?: string;
        body?: string;
        title?: string;
        buttons?: Array<{ id: string; label: string }>;
      };
      const opts = (optsArg && typeof optsArg === 'object' && !Array.isArray(optsArg) ? optsArg : {}) as Record<string, unknown>;
      const buttons = payload.buttons ?? (Array.isArray(opts.buttons) ? (opts.buttons as Array<{ id: string; label: string }>) : undefined);
      const text = payload.text ?? payload.body ?? '';
      // Every file is found and checked before anything is sent.
      const files = await resolveAttachments(opts.attach, (asset) => this.locate(asset, context));

      const gw = this.deps.gateway();
      if (gw?.hasPhoneClient('notifications')) {
        const phone = gw.phoneDevice('phone')?.name ?? 'phone';
        // Into the chat first, so a thread that does not exist fails before the phone buzzes.
        const kept = files.length > 0 ? await this.recordOnPhone(context, opts.threadId, text, files, phone) : { attached: 0 };
        const res = await gw.notifyPhone(undefined, {
          characterRef: ref,
          title: payload.title ?? this.deps.characterName(ref),
          body: text,
          ...(buttons && buttons.length > 0 ? { actions: buttons } : {}),
          // A tap on one of its buttons is a `message-button`, like a tap in Telegram.
          message: { threadId: null },
        });
        return { ok: true, id: res.id, via: 'phone', kind: 'companion', channel: phone, messageId: res.id, ...kept };
      }
      if (gw?.hasDesktopClient('ui')) {
        await gw.callDesktop('ui', 'notify', {
          args: [{ title: payload.title ?? this.deps.characterName(ref), body: text }],
          context: { packId: context.packId, characterId: context.characterId, sessionId: context.sessionId, trigger: context.trigger },
        });
        return { ok: true, via: 'desktop', attached: 0, ...(files.length > 0 ? { reason: 'desktop-notification' } : {}) };
      }
      return { ok: false, reason: 'no-connected-client', attached: 0 };
    }
    if (method === 'channels') return [];
    throw new RpError('CAPABILITY_UNKNOWN', `Unknown messaging method "${method}"`);
  }

  /** The file of an attach item the dispatcher normalised: a pack path or `home:<path>`. */
  private locate(asset: string, context: ActionContext): string {
    const home = asset.startsWith(HOME_ASSET_PREFIX);
    return assetFile(home ? { source: 'home', path: asset.slice(HOME_ASSET_PREFIX.length) } : asset, context, this.deps.files).file;
  }

  /** The message with its files in the character's chat, which the phone syncs and shows. */
  private async recordOnPhone(context: ActionContext, threadId: unknown, text: string, files: MessageAttachment[], phone: string): Promise<{ attached: number; reason?: string }> {
    if (!this.deps.record) return { attached: 0, reason: 'no-chat' };
    const ref = `${context.packId}/${context.characterId}`;
    await this.deps.record(context.sessionId, threadId, {
      content: text,
      attachments: files.map((f) => chatAttachment(f, context.packId, ref)),
      sentVia: { kind: 'companion', channel: phone },
      origin: originOf(context),
      ...(context.trigger.kind === 'llm' && context.trigger.turnId !== undefined ? { turnId: context.trigger.turnId } : {}),
    });
    return { attached: files.length };
  }
}
