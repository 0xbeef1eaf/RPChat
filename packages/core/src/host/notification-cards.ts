/**
 * Notifications with buttons (`sdk.ui.notify(..., { actions })`) are questions: "count me in ♡" /
 * "sorry, not this time". A notification is gone a few seconds after it shows, so each one is also
 * kept in the conversation as a card with the same buttons (`ChatMessage.notification`). The card
 * is answered wherever the user answers: a tap on it (chat-buttons.ts turns that into the same
 * `notify-action`), a click on the desktop notification or a tap on the phone's.
 */
import type { ChatMessage, ChatNotification, HostEvent, Session } from '@rp/shared';
import { formatNotificationContent } from '@rp/shared';
import type { Logger } from '../types.js';

/** How far back an answer looks for its card in each of the character's conversations. */
const LOOKBACK = 300;

export interface NotificationCardsDeps {
  sessions: {
    get(id: string): Promise<Session | undefined>;
    list(): Promise<Session[]>;
    messages(sessionId: string): Promise<ChatMessage[]>;
    addMessage(m: Omit<ChatMessage, 'id' | 'createdAt'>): Promise<ChatMessage>;
    persistMessage(m: ChatMessage): Promise<void>;
  };
  /** The session a `threadId` names, seen from `sessionId` (undefined: that session; null: the main one). */
  resolveThread(sessionId: string, threadId: unknown): Promise<Session>;
  /** Tell the windows a message changed (`message-updated`). */
  updated(message: ChatMessage): void;
  logger: Logger;
}

export interface NotificationCard {
  characterRef: string;
  sessionId: string;
  threadId: unknown;
  origin: NonNullable<ChatMessage['origin']>;
  notification: Omit<ChatNotification, 'chosen'>;
}

export class NotificationCards {
  constructor(private readonly deps: NotificationCardsDeps) {}

  /** Put the card in the conversation the notification is about; undefined when there is none. */
  async add(card: NotificationCard): Promise<ChatMessage | undefined> {
    const session = await this.target(card);
    if (!session) return undefined;
    const n = card.notification;
    return this.deps.sessions.addMessage({
      sessionId: session.id,
      role: 'assistant',
      content: formatNotificationContent(n),
      origin: card.origin,
      buttons: n.actions,
      notification: n,
    });
  }

  /** A `notify-action` from anywhere: mark the card answered, with no buttons left to tap. */
  async answered(event: HostEvent): Promise<void> {
    if (event.name !== 'notify-action') return;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const { characterRef, notificationId, id } = data;
    if (typeof characterRef !== 'string' || typeof notificationId !== 'string' || typeof id !== 'string') return;
    const found = await this.find(characterRef, notificationId);
    if (!found?.notification || found.notification.chosen) return;
    const label = found.notification.actions.find((a) => a.id === id)?.label ?? (typeof data['label'] === 'string' ? data['label'] : id);
    const notification: ChatNotification = { ...found.notification, chosen: { id, label, by: data['by'] === 'phone' ? 'phone' : 'desktop' } };
    const { buttons: _gone, ...rest } = found;
    const next: ChatMessage = { ...rest, content: formatNotificationContent(notification), notification };
    await this.deps.sessions.persistMessage(next);
    this.deps.updated(next);
  }

  /**
   * A `message-button` from anywhere (the app, the phone's chat, a phone notification of a chat
   * message): the message keeps the first tap (`tapped`), and the user's short line "✓ label"
   * goes into the history after it, so the model and `sdk.chat.history` see what they did. False
   * when there is nothing to mark (no such message, or already tapped).
   */
  async buttonTapped(event: HostEvent): Promise<boolean> {
    if (event.name !== 'message-button') return false;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const { characterRef, messageId, id } = data;
    if (typeof characterRef !== 'string' || typeof messageId !== 'string' || typeof id !== 'string') return false;
    const found = await this.findBy(characterRef, (m) => m.id === messageId);
    const button = found?.buttons?.find((b) => b.id === id);
    if (!found || !button || found.tapped || found.notification) return false;
    const by = data['kind'] === 'companion' ? 'phone' : 'desktop';
    const next: ChatMessage = { ...found, tapped: { id, label: button.label, by, at: event.at ?? new Date().toISOString() } };
    await this.deps.sessions.persistMessage(next);
    this.deps.updated(next);
    const channel = typeof data['channel'] === 'string' ? data['channel'] : '';
    await this.deps.sessions.addMessage({
      sessionId: found.sessionId,
      role: 'user',
      content: `✓ ${button.label}`,
      ...(by === 'phone' ? { via: { kind: 'companion', channel } } : {}),
    });
    return true;
  }

  private async target(card: NotificationCard): Promise<Session | undefined> {
    try {
      if (card.threadId !== undefined && card.sessionId) return await this.deps.resolveThread(card.sessionId, card.threadId);
    } catch (err) {
      this.deps.logger.debug(`[ui] the thread of a notification is gone: ${(err as Error).message}`);
    }
    const own = card.sessionId ? await this.deps.sessions.get(card.sessionId) : undefined;
    if (own?.characterRef === card.characterRef) return own;
    // Code with no conversation of its own (a behaviour, install-time setup): the character's
    // most recent main conversation.
    return (await this.deps.sessions.list())
      .filter((s) => s.characterRef === card.characterRef && !s.parentId)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
  }

  private find(characterRef: string, notificationId: string): Promise<ChatMessage | undefined> {
    return this.findBy(characterRef, (m) => m.notification?.notificationId === notificationId);
  }

  private async findBy(characterRef: string, match: (m: ChatMessage) => boolean): Promise<ChatMessage | undefined> {
    const sessions = (await this.deps.sessions.list()).filter((s) => s.characterRef === characterRef);
    for (const s of sessions) {
      const messages = await this.deps.sessions.messages(s.id);
      for (let i = messages.length - 1; i >= Math.max(0, messages.length - LOOKBACK); i--) {
        if (messages[i] && match(messages[i]!)) return messages[i];
      }
    }
    return undefined;
  }
}
