/**
 * Buttons under chat messages (`sdk.chat.say(text, { buttons })`): a tap in the app (`kind: 'chat'`)
 * or on the companion phone (`kind: 'companion'`) raises `message-button` for the message's
 * character, with no model turn. Only the first tap counts: the message keeps it (`tapped`), shows
 * the tapped button as "✓ label" and drops the others (`NotificationCards.buttonTapped`).
 *
 * A notification kept in the conversation (`ChatMessage.notification`) is the exception: its
 * buttons are the notification's, so a tap raises the same `notify-action` a click on the
 * notification would, and only the first one counts (a notification is answered once).
 */
import type { ChatMessage, HostEvent, Session } from '@rp/shared';

/**
 * Pure: the `message-button` event for a tap on `buttonId` under `message`, or undefined when the
 * message has no such button (the label always comes from the message, never from the tap).
 */
export function chatButtonEvent(
  session: Pick<Session, 'characterRef' | 'thread'>,
  message: Pick<ChatMessage, 'id' | 'buttons' | 'notification' | 'tapped'>,
  buttonId: string,
  from: { kind: 'chat' | 'companion'; channel: string; by?: 'desktop' | 'phone'; device?: string; opened?: boolean },
  at: string = new Date().toISOString(),
): HostEvent | undefined {
  const button = message.buttons?.find((b) => b.id === buttonId);
  if (!button || message.tapped) return undefined;
  if (message.notification) {
    if (message.notification.chosen) return undefined;
    return {
      name: 'notify-action',
      data: {
        characterRef: session.characterRef,
        id: button.id,
        label: button.label,
        notificationId: message.notification.notificationId,
        ...(from.kind === 'companion' ? { by: 'phone', device: from.channel } : {}),
        ...(session.thread ? { threadId: session.thread.id } : {}),
      },
      at,
    };
  }
  return {
    name: 'message-button',
    data: {
      characterRef: session.characterRef,
      channel: from.channel,
      kind: from.kind,
      id: button.id,
      label: button.label,
      messageId: message.id,
      threadId: session.thread?.id ?? null,
      ...(from.by ? { by: from.by } : {}),
      ...(from.device ? { device: from.device } : {}),
      // A button that opens a widget: whether the tap already opened it (the phone page), and which.
      ...(button.open ? { open: { widget: button.open.widget, ...(button.open.message !== undefined ? { message: button.open.message } : {}) }, opened: from.opened === true } : {}),
    },
    at,
  };
}
