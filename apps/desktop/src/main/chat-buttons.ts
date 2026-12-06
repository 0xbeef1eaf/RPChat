/**
 * Buttons under chat messages (`sdk.chat.say(text, { buttons })`): a tap in the app (`kind: 'chat'`)
 * or on the companion phone (`kind: 'companion'`) raises `message-button` for the message's
 * character, with no model turn. The buttons stay, so every tap counts.
 */
import type { ChatMessage, HostEvent, Session } from '@rp/shared';

/**
 * Pure: the `message-button` event for a tap on `buttonId` under `message`, or undefined when the
 * message has no such button (the label always comes from the message, never from the tap).
 */
export function chatButtonEvent(
  session: Pick<Session, 'characterRef' | 'thread'>,
  message: Pick<ChatMessage, 'id' | 'buttons'>,
  buttonId: string,
  from: { kind: 'chat' | 'companion'; channel: string },
  at: string = new Date().toISOString(),
): HostEvent | undefined {
  const button = message.buttons?.find((b) => b.id === buttonId);
  if (!button) return undefined;
  return {
    name: 'message-button',
    data: { characterRef: session.characterRef, channel: from.channel, kind: from.kind, id: button.id, label: button.label, messageId: message.id, threadId: session.thread?.id ?? null },
    at,
  };
}
