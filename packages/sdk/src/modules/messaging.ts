import type { CapabilityModuleSpec } from '@rp/shared';

export const messagingModule: CapabilityModuleSpec = {
  id: 'messaging',
  version: '1.0.0',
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
 */
interface MessagingApi {
  /**
   * Message the user in your own thread: the channel they set up for you alone. Prefer this over
   * send() whenever you are reaching the user personally. Fails with NOT_FOUND when you have none.
   * @param text Plain text (Markdown where the service supports it). Keep it short.
   * @returns ok: whether the service accepted the message; channel: the channel used.
   * @example await sdk.messaging.notify("The laundry is done.");
   */
  notify(text: string): Promise<{ ok: boolean; channel: string }>;
  /**
   * Send a message to a channel. Fails with NOT_FOUND for unknown channel names.
   * @param channel Channel name from channels().
   * @param text Plain text (Markdown where the service supports it). Keep it short.
   * @returns ok: whether the service accepted the message.
   * @example await sdk.messaging.send("phone", "Reminder from Luna: the laundry is done.");
   */
  send(channel: string, text: string): Promise<{ ok: boolean }>;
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
- A location they share shows up as \`[location shared]\`; its coordinates go only to your \`message-received\` handler (\`data.location\`), never into the chat.
- Typical use is from a timer or event ("user idle 30 min → ping their phone"). Check \`channels()\` once and remember the name.
- One message per occasion; do not chatter into channels.
- \`send()\` throws NOT_FOUND for an unknown channel (the message lists the configured ones) and CAPABILITY_FAILED when the channel is misconfigured or delivery fails (Settings → Integrations → Messaging channels); \`{ ok: false }\` means the service rejected the message. Tell the user.

\`\`\`ts
const mine = (await sdk.messaging.channels()).some(c => c.own);
if (mine) await sdk.messaging.notify("Tea's getting cold.");
return { sent: mine };
\`\`\``,
  methods: {
    send: { description: 'Send a message to a configured channel.', dangerous: true },
    notify: { description: "Send a message to the character's own channel.", dangerous: true },
    channels: { description: 'List configured messaging channels.' },
  },
};
