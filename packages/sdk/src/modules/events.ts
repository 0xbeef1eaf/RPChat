import type { CapabilityModuleSpec } from '@rp/shared';

export const eventsModule: CapabilityModuleSpec = {
  id: 'events',
  version: '1.6.0',
  title: 'Events',
  summary: 'React to things happening on the PC (idle, window/song changes, time, files, widget messages, media clicks, buttons on your phone messages and notifications, your tray items, the chat window coming and going, the user switching virtual terminal, calls and screen sharing starting and ending) with a handler that runs when they occur.',
  permission: 'trusted',
  apiTypeName: 'EventsApi',
  typings: `/**
 * Subscribe a handler to host events. When the event fires, your code runs as an action (same sdk, same
 * permissions) with a global input = { event, data, ...opts.input }; from there you can act
 * directly or wake yourself with sdk.llm.wake(). Handlers run on their own, alongside the
 * conversation rather than in front of it, so a slow one never keeps you from replying; each
 * subscription still handles its own events one at a time, in order. Subscriptions belong to this
 * session (max 30) and survive app restarts. Nothing polls: this is the right way to "wait for" something.
 */
interface EventsApi {
  /**
   * Run a handler whenever an event occurs.
   * @param event A host event (see HostEventName) or 'custom:<name>' raised by sdk.events.emit().
   * @param handler Write it as a function taking input: it is checked like the rest of your code.
   *   It runs later in a fresh run, so it cannot use anything from around it — no variables from this
   *   action, no imports, no closures. Put what it needs in opts.input and read it from input.
   *   (A string with the body of an async function still works.)
   * @param opts filter: event-specific match, e.g. { idleMs: 600000 } for 'user-idle', { hour: 22, minute: 30 } for 'time',
   *   { app: "steam" } for 'window-changed', { percent: 15 } for 'battery-low', { widgetId } for 'widget-message',
   *   { url: "wikipedia.org" } for 'browser-navigated' (data: { tabId, url, title }; needs the browser extension),
   *   { kind: "solved" } (message.kind, exact) or { url } (substring) for 'browser-message' (data: { tabId, url, message };
   *   sent by code you injected with the browser eval() calling window.__rpchat.post(message)),
   *   { mediaId } or { asset } for 'media-clicked' / 'media-closed' (data: { mediaId, asset, packId, kind } plus reason for closed);
   *   { id } or { messageId } for 'message-button' (data: { id, label, messageId, channel, kind }; a tap on a button you put
   *   under a messaging notify()/send()), { id } or { notificationId } for 'notify-action' (data: { id, label, notificationId };
   *   a click on a ui.notify() action), { id } for 'tray-action' (data: { id, label }; one of your ui.tray.setMenu() items);
   *   { id } for 'web-callback' (data: { id, method, path, query, headers, body }; requests to a sdk.web.callbackUrl(id) URL);
   *   { id } or { transition } for 'geofence' (data: { id, transition, at, device }; the phone crossed one of your sdk.location fences);
   *   { app?, packageName?, title?, text? } (substrings) or { id?, category?, device? } (exact) for 'phone-notification' (data: { id?, packageName, app?, title?, text?, subText?, category?, postedAt, device }; a notification from another app on a paired phone);
   *   { app?, packageName?, title?, text? } (substrings) or { id?, reason?, category?, device? } (exact) for 'phone-notification-removed' (data: { id, packageName, app?, title?, text?, category?, reason, postedAt?, removedAt, device }; a phone notification was tapped, dismissed, or cleared by its app);
   *   input: extra Json merged into input; once: remove after the first firing; label: shown in the UI.
   * @returns The subscription (keep the id if you want to remove it later).
   * @example await sdk.events.on("user-back", async (input) => {
   *   await sdk.llm.wake({ reason: "user is back after " + Math.round(Number(input.data.idleMs) / 60000) + " min" });
   * }, { filter: { idleMs: 900000 }, label: "welcome back" });
   */
  on(event: EventName, handler: Handler, opts?: { filter?: Record<string, Json>; input?: Json; once?: boolean; label?: string }): Promise<EventSubscriptionInfo>;
  /**
   * Remove a subscription.
   * @param id Subscription id from on() or list().
   * @returns true if it existed.
   */
  off(id: string): Promise<boolean>;
  /** All live subscriptions of this session. Check it before adding one, to avoid duplicates. */
  list(): Promise<EventSubscriptionInfo[]>;
  /**
   * Raise a custom event 'custom:<name>' for your own subscriptions (e.g. from a widget handler or a timer).
   * @param name Event name without the 'custom:' prefix.
   * @param data Json handed to the subscribers as input.data.
   * @example await sdk.events.emit("tea-ready", { cup: 2 });
   */
  emit(name: string, data?: Json): Promise<void>;
}`,
  docs: `React to what happens on the PC instead of polling. Always available (the events themselves need the matching senses to exist on the host).

- Write the handler as a **function**: \`sdk.events.on("time", async (input) => { ... })\`. It is part of your code, so it is checked like the rest of it, instead of hiding in a string.
- It runs later as its own action with \`input = { event, data, ...opts.input }\`, in a fresh run: **nothing around it is in scope** — no variable you just computed, no helper you defined above. Pass those through \`opts.input\`. Keep it small: usually store something, show something, or \`sdk.llm.wake({...})\` so you can respond in words.
- Check \`list()\` first and reuse/replace rather than stacking duplicates (30 per session). Use \`once: true\` for one-shot reactions.
- Filters: \`time\` \`{ hour, minute?, weekday? }\`; \`user-idle\` \`{ idleMs }\` (without it, as soon as the host counts the user as idle; with it, once they have been away that long); \`app-idle\` \`{ appIdleMs }\` — the second idle timer: the user stopped using **rpchat** (no typing, clicking or scrolling in it, no avatar or widget click), which is not the same as leaving the machine; they may be hard at work in another window, and \`user-idle\` would never fire. \`app-back\` is their first interaction after that (both \`{ appIdleMs }\`, thresholds in Settings → Senses); \`window-changed\`/\`app-launched\` \`{ app?, title? }\` (substring) — \`window-changed\` also matches \`{ own?, kind? }\` exactly, and its data says whose window it is: \`own\` (true for rpchat's own windows) and \`kind\`: \`'chat'\` (the main window), \`'dialog'\` (a question window it opened), \`'widget'\` (a widget window — focus moving into one fires this too — with \`widgetId\`, \`packId\` and \`characterId\`) or \`'other'\`, plus \`workspace\` on Hyprland; media, avatars and drawings are overlays that never take focus, so they never appear here; \`battery-low\` \`{ percent }\`; \`file-added\` \`{ dir?, ext? }\`; \`widget-message\` \`{ widgetId }\`; \`browser-navigated\` \`{ url?, title? }\` (substring; data \`{ tabId, url, title }\`, only while the browser extension is connected); \`browser-message\` \`{ kind?, url? }\` (kind matches \`message.kind\` exactly, url is a substring; data \`{ tabId, url, message }\`) — code you injected with the browser module's \`eval()\` called \`window.__rpchat.post(message)\`; only you get it, but the page could have sent it too; \`media-clicked\` / \`media-closed\` \`{ mediaId?, asset?, reason? }\` (exact; data \`{ mediaId, asset, packId, kind }\`, closed adds \`reason\`: 'click' | 'timeout' | 'ended' | 'api' | 'error') — the clicks on images you showed with \`sdk.media\`. \`guard-attempt\` \`{ kind?, target?, command?, blocked? }\` (kind/blocked exact, target/command substring; data \`{ kind: 'ipc' | 'config' | 'signal' | 'ptrace' | 'exec', target, command, pid, blocked }\`) — the session guard (Linux, rpchatd) saw the user's own terminal, keybind or picker try to reach the compositor/shell IPC, edit the wallpaper config or kill/trace rpchat; \`blocked\` is true only in enforce mode, and one event per target reaches you at most every 10 s. \`vt-changed\` \`{ ours?, vt? }\` (exact; data \`{ vt, previous, ourVt, ours }\`) — the user pressed ctrl+alt+F<n> and the machine switched to another virtual terminal (a text console); \`ours\` says whether the one rpchat is on is in front now, so \`{ ours: false }\` is "they left" and \`{ ours: true }\` is "they are back". Linux; \`sdk.system.vtSwitchBack()\` is how you pull them back. \`chat-shown\` / \`chat-hidden\` (no filter; data \`{ hiddenMs? }\` / \`{ shownMs?, reason }\`) — the rpchat window itself became visible or went away (the tray, closing it to the tray, minimising and restoring it, a notification click), with how long it had been away or up; \`reason\` is \`'hidden'\`, \`'minimized'\` or \`'closed'\`. \`call-started\` \`{ apps, mic, camera }\` / \`call-ended\` \`{ durationMs? }\`, \`screen-share-started\` \`{ apps }\` / \`screen-share-ended\` \`{ durationMs? }\` and \`camera-started\` \`{ app, previous? }\` / \`camera-ended\` \`{ app, durationMs? }\` (filters match exactly, e.g. \`{ camera: true }\`) — another app took the microphone or camera (a call), shared or recorded the screen, or took the camera; rpchat's own captures never count. An end needs two quiet samples in a row, so a call that blips is not over. Use them to hold back widgets, media and the webcam while someone else may be watching; \`sdk.presence.status()\` has the same as \`inCall\`, \`screenSharing\` and \`cameraInUseBy\`. \`app-started\` (no filter; data \`{ downSince, downMs }\`) — the app has just started; \`downSince\` is when it was last seen running (null the very first time), so you can settle what should have happened while it was off. \`message-button\` \`{ id?, channel?, messageId? }\` (exact; data \`{ id, label, messageId, channel, kind }\`) — the user tapped a button you put under a phone message with \`sdk.messaging.notify(text, { buttons })\`; \`notify-action\` \`{ id?, notificationId? }\` (exact; data \`{ id, label, notificationId }\`) — a click on a button of a notification from \`sdk.ui.notify(title, body, { actions })\`; \`tray-action\` \`{ id? }\` (exact; data \`{ id, label }\`) — the user picked one of your items in the tray menu (\`sdk.ui.tray.setMenu\`). These three reach only you, run no model turn, and reach your \`onEvent\` behaviour too when no subscription handles them. \`todo-done\` / \`todo-snoozed\` / \`todo-declined\` / \`todo-opened\` \`{ id?, by? }\` (exact; data \`{ id, by: 'desktop' | 'phone', device?, … }\`) — the user acted on one of your \`sdk.todo\` items; the same rules apply. \`web-callback\` \`{ id?, method? }\` (exact; data \`{ id, method, path, query, headers, body }\`) — something on the internet called a URL from \`sdk.web.callbackUrl(id)\`; only you get it, but anyone with the URL can send it. \`safe-stop\` (no filter; data \`{ by: 'phone', at, source?, device? }\`) — the user pressed Stop on their phone (the rpchat companion app). Every character gets it, even when the phone was offline and it arrives late. The host has already stopped toys and media; for 15 minutes your notifications are dropped and your wakes paused, except one \`priority: "high"\` wake for aftercare. Run your own safe stop: cancel game timers and end the scene. \`calendar-edit\` \`{ kind?, id? }\` (exact; data \`{ kind: 'block' | 'override', id?, change, by, device? }\`) — the user moved a block of your \`sdk.calendar.setWeek\` grid or added, moved or removed a one-off change on their phone; apply it and call \`setWeek\` again. \`calendar-answer\` \`{ id?, eventId? }\` (exact; data \`{ eventId, id, label, title, by, device }\`) — the user tapped an answer you gave one of your own calendar events. \`calendar-deleted\` \`{ eventId?, by? }\` (exact; data \`{ characterRef, eventId, title, by: 'phone' | 'desktop', device? }\`) — the user deleted one of your own calendar events (\`sdk.calendar.create\`) on their phone or desktop. All three reach only you and run no model turn. \`lock-changed\` \`{ change?, reason? }\` (exact; data \`{ sessionId, change, reason?, deltaMs?, endsAt?, todoId?, device }\`) — the lock session you hold with \`sdk.lock\` changed on the phone (started, time, frozen, a hygiene opening, a task, unlockable, ended); \`{ change: 'ended', reason: 'emergency' }\` is the wearer's emergency release: stop the scene and look after them. \`lock-request\` \`{ kind? }\` (exact; data \`{ sessionId, kind: 'hygiene' | 'release', note?, device }\`) — the wearer asks you for a hygiene opening or to be released. \`lock-proposal\` \`{ answer? }\` (exact; data \`{ proposalId, answer: 'accepted' | 'declined', device }\`) — the wearer answered your \`sdk.lock.propose\`. All three reach only you (the keyholder), late if the phone was offline, and run no model turn. \`message-button\` and \`notify-action\` from the phone carry \`kind: 'companion'\` and \`by: 'phone'\`. \`phone-notification\` \`{ app?, packageName?, title?, text?, id?, category?, device? }\` (app/packageName/title/text are case-insensitive substrings; id/category/device exact; data \`{ id?, packageName, app?, title?, text?, subText?, category?, postedAt, device }\`) — another app posted a notification on a paired phone (opt-in on the phone, Android only; rpchat's own notifications, ongoing notifications and group summaries are excluded). \`phone-notification-removed\` \`{ app?, packageName?, title?, text?, id?, reason?, category?, device? }\` (same filters plus exact \`reason\`: \`'click'\` | \`'dismissed'\` | \`'app-cancel'\` | \`'timeout'\` | \`'other'\`; data \`{ id, packageName, app?, title?, text?, category?, reason, postedAt?, removedAt, device }\`) — a phone notification disappeared (tapped, dismissed, or cleared by its app when read). Interaction events (widget messages, browser messages, web callbacks, media clicks/closes, avatar clicks, the chat window appearing and going) are never debounced: every click counts. One that arrives while its handler is still running is queued behind it, so a subscription handles its own events in order, one at a time — a slow handler delays its own next event, nothing else.

\`\`\`ts
const subs = await sdk.events.list();
if (!subs.some(s => s.label === "bedtime")) {
  await sdk.events.on("time", async () => {
    await sdk.llm.wake({ reason: "it is 23:00, gently suggest sleep" });
  }, { filter: { hour: 23, minute: 0 }, label: "bedtime" });
}

// Anything the handler needs travels in opts.input, never in a closure.
await sdk.events.on("window-changed", async (input) => {
  await sdk.media.showImage(String(input.pic), { durationMs: 4000 });
}, { filter: { app: "steam" }, input: { pic: "media/images/wave.png" }, once: true });
\`\`\``,
  methods: {
    on: { description: 'Subscribe a handler to a host or custom event.' },
    off: { description: 'Remove an event subscription.' },
    list: { description: 'List event subscriptions of this session.' },
    emit: { description: 'Raise a custom event for own subscriptions.' },
  },
};
