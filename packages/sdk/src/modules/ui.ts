import type { CapabilityModuleSpec } from '@rp/shared';

export const uiModule: CapabilityModuleSpec = {
  id: 'ui',
  version: '1.6.0',
  title: 'User interface',
  summary: 'OS notifications (with buttons), also on the paired phone; items in the tray menu; ask the user yes/no, multiple-choice or free-text questions; let them pick files or folders.',
  permission: 'pack',
  apiTypeName: 'UiApi',
  typings: `/**
 * Get the user's attention or ask a quick structured question. confirm(), choose() and
 * ask() open a small window in front of the user and block the action until it is
 * answered, so keep such actions small: ask, then act on the answer or return it.
 */
interface UiApi {
  /**
   * Show an operating-system notification (also works when the app is in the background).
   * Keep it short; it is for things worth interrupting the user for.
   * @param title Notification title (max 100 characters).
   * @param body Optional body text (max 300 characters).
   * @param opts urgency: how much of the user's attention this deserves.
   *   "low" is quiet (no sound) and may be shown only in the notification centre - for things
   *   the user can read whenever they like. "normal" (the default) makes a sound and disappears
   *   on its own. "critical" also stays on screen until the user dismisses it and can break
   *   through do-not-disturb - reserve it for things that go wrong if they are missed.
   *   Urgency is a hint: Linux honours all three, other desktops may ignore it.
   *   actions: up to 3 buttons { id, label } on the notification. A click raises 'notify-action'
   *   { id, label, notificationId } for you (no model turn runs). id: 1-48 letters, digits or _ . : -
   *   (not "default"); label: up to 32 characters. Not every desktop can show buttons: then the
   *   notification appears without them and the result says actions: false.
   *   device: 'auto' (default: the device the user is on, else the best one that can), "desktop",
   *   "phone" or a device id or name. On a phone (the rpchat companion app) it shows with your name and
   *   default avatar; a tap on an action raises 'notify-action' with by: "phone". With no device that
   *   can, it fails with CAPABILITY_FAILED, details { reason: "no-device", ability: "notify", devices }:
   *   nothing is queued. sdk.presence.where("notify") says where it would go.
   *   threadId: which of your chat threads (sdk.chat.threads) it is about (null: the main conversation;
   *   default: the conversation this code runs in). The thread's title is added to the title, and a
   *   thread the user muted shows nothing (muted: true).
   * @returns notificationId: matches the 'notify-action' events of this notification; actions: whether
   *   its buttons are shown; device: the device it went to; hushed: true when nothing was
   *   shown because the user pressed Stop in the last 15 minutes.
   * @example await sdk.ui.notify("Luna", "Your tea has steeped long enough!");
   * @example await sdk.ui.notify("Luna", "Your train leaves in 5 minutes.", { urgency: "critical" });
   * @example const n = await sdk.ui.notify("Luna", "Stretch break?", { actions: [{ id: "done", label: "Done" }, { id: "snooze", label: "Snooze 30 min" }] });
   * @example await sdk.ui.notify("Luna", "Home yet?", { device: "phone", actions: [{ id: "yes", label: "Yes" }] });
   */
  notify(title: string, body?: string, opts?: { urgency?: "low" | "normal" | "critical"; actions?: Array<{ id: string; label: string }>; device?: 'auto' | "desktop" | "phone" | string; threadId?: string | null }): Promise<{ notificationId: string; actions: boolean; device?: string; hushed?: true; muted?: true }>;
  /**
   * Ask a yes/no question in a window of its own, in front of whatever the user is doing.
   * @param question The question to show.
   * @returns true for yes, false for no (or when the user dismissed it).
   * @example const ok = await sdk.ui.confirm("Play the song I mentioned?");
   */
  confirm(question: string): Promise<boolean>;
  /**
   * Ask the user to pick one option from a list (in a window of its own).
   * @param question The question to show.
   * @param options 2 to 10 short labels.
   * @returns The chosen option string, or null if the user dismissed the dialog.
   * @example const drink = await sdk.ui.choose("What are you drinking?", ["tea", "coffee", "water"]);
   */
  choose(question: string, options: string[]): Promise<string | null>;
  /**
   * Ask the user to type something (a name, a URL, a longer note), in a window of its own.
   * @param question The question to show.
   * @param opts placeholder, defaultValue, multiline (textarea instead of a single line).
   * @returns The text (trimmed, may be empty), or null if the user dismissed the dialog.
   * @example const name = await sdk.ui.ask("What should I call your cat?", { placeholder: "Miso" });
   */
  ask(question: string, opts?: { placeholder?: string; defaultValue?: string; multiline?: boolean }): Promise<string | null>;
  /**
   * Open the native file picker so the user can hand you a file. You get absolute paths;
   * read them with sdk.system.readFile if the pack has that capability.
   * @param opts title; filters like [{ name: "Images", extensions: ["png","jpg"] }]; multiple to allow several.
   * @returns Absolute paths chosen, or null if the user cancelled.
   * @example const [photo] = (await sdk.ui.pickFile({ title: "Show me a photo", filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }] })) ?? [];
   */
  pickFile(opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }>; multiple?: boolean }): Promise<string[] | null>;
  /**
   * Open the native folder picker.
   * @param opts title.
   * @returns The absolute folder path, or null if the user cancelled.
   * @example const dir = await sdk.ui.pickFolder({ title: "Where do you keep your music?" });
   */
  pickFolder(opts?: { title?: string }): Promise<string | null>;
  /** Your own items in the app's tray menu. */
  tray: {
    /**
     * Set your items in the tray menu (the icon in the system tray). They appear under your name,
     * above Quit, and stay after a restart. Picking one raises 'tray-action' { id, label } for you
     * (no model turn runs). Each call replaces your previous items; an empty array removes them.
     * @param items Up to 8 { id, label, enabled? }. id: 1-48 letters, digits or _ . : -; label: up
     *   to 40 characters; enabled: false greys an item out (default true).
     * @returns shown: whether the app has a tray icon right now (some desktops have no tray).
     * @example await sdk.ui.tray.setMenu([{ id: "task", label: "Give me a task" }, { id: "stop", label: "I need to stop" }]);
     */
    setMenu(items: Array<{ id: string; label: string; enabled?: boolean }>): Promise<{ shown: boolean }>;
  };
}`,
  docs: `Notify the user outside the chat, or ask a quick structured question. Available unless the user switched \`ui\` off under Settings → Permissions.

- \`notify\` is an OS notification — useful when the user may not be looking at the chat (e.g. from a timer). Do not spam it.
- \`notify\` urgency: \`low\` is silent and unobtrusive, \`normal\` (default) makes a sound and times out, \`critical\` stays on screen until dismissed and can pierce do-not-disturb. Choose it from the message, not from how much you want to be noticed: a reminder is \`normal\`, "your build failed" is \`critical\`, "the song changed" is \`low\`. Only Linux is guaranteed to honour all three.
- \`confirm\` / \`choose\` / \`ask\` open a focused window and wait for the answer; the answer comes back into the same action, so you can act on it immediately. Prefer asking in normal conversation unless a structured choice makes the interaction clearer.
- A dismissed dialog (answered, or its window closed) returns \`false\` / \`null\` — handle it gracefully.
- \`notify\` actions put up to 3 buttons on the notification; a click raises \`notify-action\` \`{ id, label, notificationId }\` for you, with no model turn. Handle it in \`onEvent\` or with \`sdk.events.on("notify-action", …)\`. Good for one-tap answers at the desk ("Done", "Snooze 30 min"). Buttons need macOS, Windows, or on Linux \`notify-send\` 0.8 or newer and a notification server that shows actions. Elsewhere the notification still appears, without buttons, and \`actions\` is \`false\` in the result: then ask in the chat or a widget instead. A notification with actions also stays in the conversation as a card with the same buttons; the user can answer there too (the same \`notify-action\`), and the first answer from anywhere is the one that counts.
- \`tray.setMenu(items)\` puts your own items in the app's tray menu, under your name. A pick raises \`tray-action\` \`{ id, label }\` for you, with no model turn. The items stay after a restart and go away when you are reset or your pack is uninstalled. Keep them few and lasting (a safety exit, "Give me a task"); call it again to change them, or with \`[]\` to remove them.
- \`notify\` throws CAPABILITY_FAILED where the OS has no notification service; say it in the chat instead.
- \`notify\` goes to the device the user is on (\`device: 'auto'\`, the default), else the best one that can; pass \`device: "phone"\`, \`"desktop"\`, an id or a name to pin it. On a phone (the rpchat companion app) it shows with your name and default avatar, and a tap on an action raises \`notify-action\` with \`by: "phone"\`. When no device can, it fails with CAPABILITY_FAILED and \`details: { reason: "no-device", ability: "notify", devices }\`; nothing is queued. \`sdk.presence.where("notify")\` says where it would go.
- After the user presses Stop on the phone (\`safe-stop\`), your notifications are dropped for 15 minutes, on the desktop and the phone: \`notify\` returns \`hushed: true\` and shows nothing.

\`\`\`ts
const pick = await sdk.ui.choose("Which one?", ["sunset", "forest", "city"]);
if (pick) await sdk.media.showImage(\`media/images/\${pick}.png\`, { durationMs: 10000 });
return { pick };
\`\`\``,
  methods: {
    notify: { description: 'Show an OS notification (or one on the paired phone), optionally low or critical urgency, optionally with buttons.' },
    confirm: { description: 'Ask the user a yes/no question.' },
    choose: { description: 'Ask the user to pick one of several options.' },
    ask: { description: 'Ask the user to type a text answer.' },
    pickFile: { description: 'Let the user choose one or more files with the native picker.' },
    pickFolder: { description: 'Let the user choose a folder with the native picker.' },
    'tray.setMenu': { description: "Set the character's own items in the app's tray menu." },
  },
};
