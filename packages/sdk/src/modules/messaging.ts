import type { CapabilityModuleSpec } from '@rp/shared';

export const messagingModule: CapabilityModuleSpec = {
  id: 'messaging',
  version: '2.2.0',
  title: 'Messaging',
  summary: "Message the user on their paired phone (the companion app), or as a desktop notification when no phone is connected.",
  permission: 'pack',
  apiTypeName: 'MessagingApi',
  typings: `/**
 * Reach the user when they are away from the chat. While their phone companion app is connected, a
 * message shows there as a notification from you (kind: 'companion'); otherwise it is a desktop
 * notification (kind: 'desktop'). There are no other channels: no outside services.
 * When the user writes to you from the phone, it arrives in your chat as a normal user message
 * (event 'message-received') and the phone shows your reply.
 */
interface MessageOptions {
  /**
   * Up to 8 buttons under the message. On the phone all of them are tappable under the message in
   * your chat, and the notification carries the first 2, then Reply. A label (up to 40 characters) wraps rather
   * than being cut. On a desktop notification the labels are listed under the text instead.
   * open { widget, message? }: a tap on the phone opens that widget's phone page at once (as for sdk.chat.say).
   */
  buttons?: Array<{ id: string; label: string; open?: { widget: string; message?: Json } }>;
  /**
   * Which of your chat threads (sdk.chat.threads) this belongs to; null is the main conversation.
   * Default: the conversation this code runs in. A muted thread sends nothing (ok: false, muted: true).
   */
  threadId?: string | null;
  /**
   * Up to 4 files sent with the message: pictures, sounds (a voice note from sdk.voice.render) and
   * short videos. They show in your chat on the phone. Pack assets, AssetRefs from your home
   * ({ source: "home", path }), "home:<path>", or a plain path, looked for in the pack and then in
   * your home. At most 10 MB for a picture and 50 MB for a sound or video. A missing or oversized
   * file, another type, or more than 4 throws INVALID_ARGUMENT and nothing is sent.
   */
  attach?: Array<AssetRef | string>;
}

/** What notify() and send() answer. */
interface MessageResult {
  /** Whether the message was shown. False with reason 'no-connected-client' when neither a phone nor a desktop is connected. */
  ok: boolean;
  /** Where it went: the phone's device name (kind 'companion'), or 'desktop' (kind 'desktop'). */
  channel?: string;
  kind?: 'companion' | 'desktop';
  /** The message's id in your chat on the phone: matches 'message-button' events. */
  messageId?: string;
  /** 'inline' when every button can be tapped, 'text' when they were listed under the text. */
  buttons?: 'inline' | 'text';
  /** How many of the buttons can be tapped (with buttons only): all of them on the phone, 0 on a desktop notification. */
  tappable?: number;
  /** The thread is muted: nothing was sent. */
  muted?: true;
  /** Files delivered with the message (0 without attach). */
  attached: number;
  /**
   * Why the message went without its files, or why it did not go: 'desktop-notification' (a
   * desktop notification cannot carry files), 'phone-needs-server' (only the server keeps files in
   * the phone's chat), 'no-chat', or 'no-connected-client'.
   */
  reason?: string;
}

interface MessagingApi {
  /**
   * Message the user: on their phone while it is connected, else as a desktop notification.
   * @param text Plain text. Keep it short.
   * @param opts buttons: up to 8 { id, label }; a tap on the phone raises 'message-button'
   *   { id, label, messageId, channel, kind: 'companion' } for you (no reply turn runs).
   *   id: 1-48 letters, digits or _ . : -; label: up to 40 characters.
   * @example await sdk.messaging.notify("The laundry is done.");
   * @example const sent = await sdk.messaging.notify("Plug check: still in?", { buttons: [{ id: "in", label: "Still in" }, { id: "stop", label: "Safe stop" }] });
   */
  notify(text: string, opts?: MessageOptions): Promise<MessageResult>;
  /**
   * Send to one channel only: "phone" or "desktop". Fails with NOT_FOUND for any other name, or
   * for one that is not connected right now (see channels()).
   * @param channel "phone" or "desktop".
   * @param text Plain text. Keep it short.
   * @param opts Same as notify().
   * @example await sdk.messaging.send("phone", "Reminder: the laundry is done.");
   */
  send(channel: string, text: string, opts?: MessageOptions): Promise<MessageResult>;
  /** The channels that can take a message right now: "phone" while one is connected, and "desktop". */
  channels(): Promise<Array<{ name: 'phone' | 'desktop'; kind: 'companion' | 'desktop' }>>;
}`,
  docs: `Reach the user when they are away from the chat: a notification from you on their paired phone (the rpchat companion app), or a desktop notification when no phone is connected. Requires the \`messaging\` capability. There are no outside services (no Telegram, Discord, Slack, webhooks or commands).

- Use \`notify(text)\`: the phone while it is connected, else the desktop. \`send("phone" | "desktop", text)\` picks one and throws NOT_FOUND when it is not connected; \`channels()\` lists what is.
- When the user writes to you from the phone, it arrives in your chat like anything they type and the phone shows your reply — answer normally, never \`notify()\` the same words. The \`message-received\` event fires for it too. Photos and voice messages they send are saved under \`companion/\` in your home folder.
- \`notify(text, { threadId })\` sends for one of your threads (\`sdk.chat.threads\`). A thread the user muted sends nothing.
- Buttons: \`notify(text, { buttons: [{ id, label }] })\`. On the phone the message lands in your chat with all its buttons (up to 8) tappable under it, and the notification carries the first 2 plus a Reply field (the user's reply arrives as an ordinary chat message, so a normal reply turn runs). A tap on either raises \`message-button\` \`{ id, label, messageId, channel, kind: 'companion' }\` for you only, and no reply turn runs: handle it in \`onEvent\` or with \`sdk.events.on("message-button", …)\`. Only the first tap on a message counts: the chat then shows that button as "✓ label" (the others go) and the user's line "✓ label" follows the message in the history (a tap on the notification after one in the chat is not marked again). On a desktop notification the labels are listed under the text and the result says \`buttons: 'text', tappable: 0\`. \`messageId\` comes back from the call, so you can match a tap to the message.
- \`attach: [file]\` sends up to 4 pictures, sounds or short videos with the text; on the phone they show in your chat. \`sdk.voice.render(text)\` makes a voice note. \`attached\` says how many went; a desktop notification sends the text alone with \`attached: 0\` and a \`reason\`.
- Typical use is from a timer or event ("user idle 30 min → ping their phone"). One message per occasion.
- \`{ ok: false, reason: 'no-connected-client' }\` means nothing could show it.

\`\`\`ts
// One tap instead of a typed reply; the pack's onEvent gets { event: "message-button", data: { id, messageId, … } }.
const sent = await sdk.messaging.notify("Done with the task?", { buttons: [{ id: "done", label: "Done" }, { id: "later", label: "Can't now" }] });
await sdk.state.set("taskMessage", sent.messageId ?? null);
return { sent: sent.ok };
\`\`\``,
  methods: {
    send: { description: 'Send a message to the phone or as a desktop notification, optionally with buttons.', dangerous: true },
    notify: { description: 'Message the user on their phone, or as a desktop notification without one, optionally with buttons.', dangerous: true },
    channels: { description: 'List the messaging channels connected right now (phone, desktop).' },
  },
};
