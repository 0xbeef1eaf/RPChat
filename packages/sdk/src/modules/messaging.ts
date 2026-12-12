import type { CapabilityModuleSpec } from '@rp/shared';

export const messagingModule: CapabilityModuleSpec = {
  id: 'messaging',
  version: '1.4.0',
  title: 'Messaging',
  summary: 'Send short messages to channels the user configured (Discord/Slack/Telegram webhooks or a command), including your own thread.',
  permission: 'pack',
  apiTypeName: 'MessagingApi',
  typings: `/**
 * Post text to outside channels the user set up in Settings > Messaging (webhooks or a custom
 * command). Channel names are user-defined; look them up with channels(). You cannot read channels,
 * but when the user replies in your own Telegram thread the message reaches your chat as a normal
 * user message and your answer goes back to the thread by itself (event 'message-received').
 * The user can give you a channel of your own (typically a Telegram bot with your name and picture):
 * notify() writes there, and channels() lists it first with own: true.
 * While the user's phone companion app is connected, notify() (and send() to your own channel) shows
 * the message on the phone instead, as a notification from you (kind: 'companion'). It works then
 * even without a channel of your own, and falls back to your channel if the phone cannot take it.
 */
interface MessageOptions {
  /** Up to 8 buttons under the message (see notify()). */
  buttons?: Array<{ id: string; label: string }>;
  /** Keep the buttons after a tap (every tap raises 'message-button'). Default: they go after the first. */
  keepButtons?: boolean;
  /**
   * notify() only: which of your chat threads (sdk.chat.threads) this belongs to; null is the main
   * conversation. Default: the conversation this code runs in. In a Telegram forum group each thread
   * has its own topic; elsewhere the message starts with "[Thread title]". A muted thread sends
   * nothing (ok: false, muted: true).
   */
  threadId?: string | null;
  /**
   * Up to 4 files sent with the message: pictures, sounds (a voice note from sdk.voice.render) and
   * short videos. Pack assets, AssetRefs from your home ({ source: "home", path }), "home:<path>",
   * or a plain path, looked for in the pack and then in your home. At most 10 MB for a picture and
   * 50 MB for a sound or video. A missing or oversized file, another type, or more than 4 throws
   * INVALID_ARGUMENT and nothing is sent.
   */
  attach?: Array<AssetRef | string>;
}

/** What notify() and send() add for attach: how many files went, and why none could. */
interface MessageAttachResult {
  /** Files delivered with the message (0 without attach). */
  attached: number;
  /**
   * Set when the message went without its files: 'channel-cannot-attach' (a Discord, Slack,
   * webhook or command channel), 'desktop-notification' (a desktop notification) or
   * 'no-telegram-on-server' (the server cannot reach Telegram channels yet).
   */
  reason?: string;
}

interface MessagingApi {
  /**
   * Message the user in your own thread: the channel they set up for you alone. Prefer this over
   * send() whenever you are reaching the user personally. Fails with NOT_FOUND when you have none.
   * @param text Plain text (Markdown where the service supports it). Keep it short.
   * @param opts buttons: up to 8 { id, label } shown under the message. In your own Telegram thread
   *   they are tappable, and a tap raises 'message-button' { id, label, messageId, channel } for you
   *   (no reply turn runs). After the first tap the buttons go away and the message notes the choice;
   *   keepButtons: true leaves them, so every tap counts. Elsewhere the labels are listed under the
   *   text. id: 1-48 letters, digits or _ . : -; label: up to 40 characters. On the phone up to 3
   *   buttons are tappable (a tap raises 'message-button' with kind 'companion'); more are listed.
   *   Fails with NOT_FOUND only when there is neither a channel of your own nor a connected phone.
   * @returns ok: whether the service accepted the message; channel: the channel used; messageId: the
   *   Telegram message id (to match 'message-button' events); buttons: 'inline' when they are tappable,
   *   'text' when they were listed in the text instead. On the phone: kind 'companion', channel is
   *   the phone's name and messageId the notification's id (matches 'message-button').
   * @example await sdk.messaging.notify("The laundry is done.");
   * @example const sent = await sdk.messaging.notify("Plug check: still in?", { buttons: [{ id: "in", label: "Still in" }, { id: "stop", label: "Safe stop" }] });
   */
  notify(text: string, opts?: MessageOptions): Promise<{ ok: boolean; channel: string; kind?: 'companion'; messageId?: string; buttons?: 'inline' | 'text'; muted?: true } & MessageAttachResult>;
  /**
   * Send a message to a channel. Fails with NOT_FOUND for unknown channel names.
   * @param channel Channel name from channels().
   * @param text Plain text (Markdown where the service supports it). Keep it short.
   * @returns ok: whether the service accepted the message.
   * @param opts Same as notify(). Buttons are tappable only on your own Telegram channel; on any other
   *   channel their labels are listed under the text.
   * @example await sdk.messaging.send("phone", "Reminder from Luna: the laundry is done.");
   */
  send(channel: string, text: string, opts?: MessageOptions): Promise<{ ok: boolean; messageId?: string; buttons?: 'inline' | 'text' } & MessageAttachResult>;
  /**
   * Channels you may use, with their kind: your own first (own: true), then the ones every character
   * shares. Other characters' own channels are never listed.
   */
  channels(): Promise<Array<{ name: string; kind: 'discord' | 'slack' | 'telegram' | 'generic-json' | 'command'; own: boolean }>>;
}`,
  docs: `Reach the user (or their friends) outside this app: a Telegram nudge when they are away, a note to a Discord channel. Requires the \`messaging\` capability and channels configured by the user.

- Messages leave the machine and cannot be unsent: send only what the user would happily see delivered, never private details from state, files or the screen.
- To reach the user personally, use \`notify(text)\`: it goes to the thread the user set up for you alone (your own Telegram bot, with your name and picture), so your messages never interleave with another character's. Fall back to a shared channel from \`channels()\` only when \`notify\` throws NOT_FOUND.
- When the user writes to you from that thread (their phone), it arrives in your chat like anything they type, and your reply is sent back to the thread automatically — answer normally, never \`notify()\` the same words. The \`message-received\` event fires for it too.
- Photos they send that way are saved in your home folder and appear in their message as \`[photo: telegram/<file>]\`: pass that path to \`sdk.vision.look()\` to see it, or \`sdk.vision.meta()\` for when and where it was taken. Telegram strips EXIF from ordinary photos (\`meta()\` then says \`stripped\`); a photo sent as a file keeps it.
- \`notify(text, { threadId })\` sends for one of your threads (\`sdk.chat.threads\`). In a Telegram forum group each thread has its own topic; elsewhere the message starts with "[Thread title]". What the user writes in that topic, or in reply to such a message, arrives in that thread. A thread the user muted sends nothing.
- A location they share shows up as \`[location shared]\`; its coordinates go only to your \`message-received\` handler (\`data.location\`), never into the chat.
- Buttons: \`notify(text, { buttons: [{ id, label }] })\` puts tappable buttons under the message in your own Telegram thread. A tap raises \`message-button\` \`{ id, label, messageId, channel }\` for you only, and no reply turn runs: handle it in \`onEvent\` or with \`sdk.events.on("message-button", …)\`. The buttons go away after the first tap and the message notes the choice; pass \`keepButtons: true\` to keep them. Where buttons cannot be tapped (any other channel, or a thread whose replies the app does not read) the labels are listed under the text, and the result says \`buttons: 'text'\`. Telegram's \`messageId\` comes back from the call, so you can match a tap to the message.
- \`attach: [file]\` sends up to 4 pictures, sounds or short videos with the text: in Telegram a photo, album, video or voice note with the text as its caption; on the phone they show in the chat. \`sdk.voice.render(text)\` makes a voice note. \`attached\` says how many went; a channel that cannot carry files sends the text alone with \`attached: 0\` and a \`reason\`.
- Typical use is from a timer or event ("user idle 30 min → ping their phone"). Check \`channels()\` once and remember the name. One message per occasion; do not chatter into channels.
- \`send()\` throws NOT_FOUND for an unknown channel (the message lists the configured ones) and CAPABILITY_FAILED when the channel is misconfigured or delivery fails (Settings → Integrations → Messaging channels); \`{ ok: false }\` means the service rejected the message. Tell the user.

\`\`\`ts
const mine = (await sdk.messaging.channels()).some(c => c.own);
// One tap instead of a typed reply; the pack's onEvent gets { event: "message-button", data: { id, messageId, … } }.
const sent = mine ? await sdk.messaging.notify("Done with the task?", { buttons: [{ id: "done", label: "Done" }, { id: "later", label: "Can't now" }] }) : null;
await sdk.state.set("taskMessage", sent?.messageId ?? null);
return { sent: mine };
\`\`\``,
  methods: {
    send: { description: 'Send a message to a configured channel, optionally with buttons.', dangerous: true },
    notify: { description: "Send a message to the character's own channel, optionally with tappable buttons.", dangerous: true },
    channels: { description: 'List configured messaging channels.' },
  },
};
